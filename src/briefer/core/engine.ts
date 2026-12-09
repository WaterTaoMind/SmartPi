/**
 * Briefer engine: one turn in → one inline card out.
 *
 * Prompt2 flow (2026-12-09):
 * 1. mark the turn seen, capture the goal + the last 2 FINAL TEXTS
 * 2. paint a deterministic provisional card immediately (never a blank card)
 * 3. run the two INDEPENDENT jobs in parallel:
 *    - summary: one call, NO --cid, input = finalText only
 *    - decision: one continuous --cid conversation per chat, input =
 *      userModel + finalText + lastChosen + recentFinalTexts
 *    Each half writes its own card patch; neither waits for the other and
 *    neither reads the other's output. Failures degrade independently.
 *
 * Cards are UI-only: the engine touches the Briefer store and the llm CLI,
 * never the agent session.
 */
import {
    BrieferConfig,
    BrieferConversationState,
    BrieferSettings,
    BrieferStore,
    BrieferTurnCard,
    DecisionBrief,
    DEFAULT_BRIEFER_CONFIG,
    LIMITS,
    TurnBrief,
    TurnDelta,
} from './types';
import { DEFAULT_BRIEFER_SETTINGS, modelPool, normalizeBrieferSettings } from './settings';
import { emptyState, nextTurnIndex, upsertCard } from './history';
import { countSentences, extractJsonObject } from './text';
import { fallbackDecisionBrief, fallbackTurnBrief, normalizeDecisionBrief, normalizeTurnBrief } from './schema';
import { promptTag, renderDecisionPrompt, renderSummaryPrompt, splitTurn } from './prompt';
import { loadPromptTemplate, PROMPT_SYSTEM, resolvePromptsDir } from './promptLibrary';
import { isMissingConversationError, LlmRunner, LlmCallResult } from './llm';

export type BrieferPhase = 'pending' | 'summary' | 'decision' | 'done' | 'error';

export interface BrieferEngineOptions {
    store: BrieferStore;
    runner: LlmRunner;
    config: BrieferConfig;
    settings?: BrieferSettings;
    now?: () => number;
    onUpdate?: (state: BrieferConversationState, phase: BrieferPhase) => void;
    /** Prompt directory override; defaults to the bundled/core prompts dir. */
    promptsDir?: string;
    /**
     * Plugin root (`Plugin.manifest.dir`). The prompt library resolves
     * `<pluginDir>/prompts` / `<pluginDir>/src/briefer/core/prompts` before
     * falling back to `__dirname` (which is `electron.asar/renderer` inside
     * Obsidian and never contains the shipped prompt files).
     */
    pluginDir?: string;
}

interface ModelResult<T> {
    value: T;
    model: string;
    conversationId: string | null;
}

function firstGoal(delta: TurnDelta): string {
    return (delta.userText || '').trim().slice(0, 500);
}

export class BrieferEngine {
    private store: BrieferStore;
    private runner: LlmRunner;
    private config: BrieferConfig;
    private settings: BrieferSettings;
    private now: () => number;
    private onUpdate?: (state: BrieferConversationState, phase: BrieferPhase) => void;
    private promptsDir: string;
    /** Log a broken prompt file once per message, not once per turn. */
    private warnedPromptErrors = new Set<string>();
    /** Per-conversation serialization of read-modify-write cycles. */
    private chains = new Map<string, Promise<unknown>>();

    constructor(options: BrieferEngineOptions) {
        this.store = options.store;
        this.runner = options.runner;
        this.config = { ...DEFAULT_BRIEFER_CONFIG, ...options.config };
        this.settings = normalizeBrieferSettings(options.settings || DEFAULT_BRIEFER_SETTINGS);
        this.now = options.now || (() => Date.now());
        this.onUpdate = options.onUpdate;
        this.promptsDir = options.promptsDir || options.config.promptsDir || resolvePromptsDir(options.pluginDir);
        this.applyModelPools();
    }

    /** Settings page writes take effect on the NEXT turn (no respawn). */
    setSettings(settings: BrieferSettings): void {
        this.settings = normalizeBrieferSettings(settings);
        this.applyModelPools();
    }

    getSettings(): BrieferSettings {
        return { ...this.settings };
    }

    /** Exposed for the llm test: exact pool order (primary → fallback). */
    getModelPools(): { turn: string[]; decision: string[] } {
        return {
            turn: this.config.turnModels.slice(),
            decision: this.config.decisionModels.slice(),
        };
    }

    /** Exposed for diagnostics/reuse: where the editable prompt files live. */
    getPromptsDir(): string {
        return this.promptsDir;
    }

    private applyModelPools(): void {
        this.config.turnModels = modelPool(this.settings.summaryModel, this.settings.fallbackModel);
        this.config.decisionModels = modelPool(this.settings.decisionModel, this.settings.fallbackModel);
    }

    /** Serialize state mutations so parallel calls cannot clobber each other. */
    private enqueue<T>(conversationId: string, task: () => Promise<T>): Promise<T> {
        const previous = this.chains.get(conversationId) || Promise.resolve();
        const next = previous.then(task, task);
        this.chains.set(conversationId, next.then(() => undefined, () => undefined));
        return next;
    }

    private notify(state: BrieferConversationState, phase: BrieferPhase): void {
        if (!this.onUpdate) return;
        try {
            this.onUpdate(state, phase);
        } catch {
            // UI callbacks must never break generation.
        }
    }

    private async loadOrCreate(conversationId: string): Promise<BrieferConversationState> {
        const existing = await this.store.read(conversationId);
        if (existing && existing.conversationId === conversationId) {
            if (!Array.isArray(existing.recentFinalTexts)) existing.recentFinalTexts = [];
            return existing;
        }
        return emptyState(conversationId, this.now(), this.settings);
    }

    async getState(conversationId: string): Promise<BrieferConversationState | null> {
        if (!conversationId) return null;
        return this.store.read(conversationId);
    }

    /** Persist the user's clicked chip — decision context for the next turn. */
    async recordChoice(conversationId: string, text: string): Promise<void> {
        if (!conversationId || !text) return;
        await this.enqueue(conversationId, async () => {
            const state = await this.loadOrCreate(conversationId);
            state.lastChosen = text;
            state.updatedAt = this.now();
            await this.store.write(conversationId, state);
            this.notify(state, 'done');
        });
    }

    /**
     * Entry point per SmartPi turn. `delta.lastMessageId` is the durable
     * assistant message id (the DOM anchor and card key). Resolves with the
     * final state; the provisional card is persisted BEFORE either model
     * call so the UI can paint immediately.
     */
    async handleTurn(delta: TurnDelta): Promise<BrieferConversationState> {
        const conversationId = delta.conversationId;
        const now = this.now();
        // Whole-brief deadline (LIMITS.briefReadyTimeoutMs). A slow/dead model
        // must degrade to the fallback card rather than defer the host's
        // notification forever.
        const deadline = now + LIMITS.briefReadyTimeoutMs;
        if (!conversationId || !delta.lastMessageId) {
            const state = emptyState(conversationId || 'unknown', now, this.settings);
            this.notify(state, 'error');
            return state;
        }
        try {
            const prepared = await this.enqueue(conversationId, async () => {
                const state = await this.loadOrCreate(conversationId);
                if (!state.goal) state.goal = firstGoal(delta);
                state.agentSessionId = state.agentSessionId || conversationId;
                state.settings = { ...this.settings };
                state.lastMessageId = delta.lastMessageId;
                // Context for THIS turn's decision = previous turns only.
                const previousFinalTexts = (state.recentFinalTexts || [])
                    .slice(-LIMITS.recentFinalTexts);
                state.updatedAt = now;
                await this.store.write(conversationId, state);
                this.notify(state, 'pending');
                return { state, previousFinalTexts };
            });
            const { state: snapshot, previousFinalTexts } = prepared;

            try {
                await this.store.appendEvent(conversationId, {
                    type: 'turn',
                    at: new Date(now).toISOString(),
                    lastMessageId: delta.lastMessageId,
                    userText: delta.userText,
                    // Diagnostics copy only — never read back into a prompt.
                    events: delta.events,
                    finalText: delta.finalText,
                    error: delta.error || null,
                });
            } catch {
                // The event stream is diagnostics only — never gate on it.
            }

            // 1) First paint: deterministic card IMMEDIATELY. The model
            // summary replaces the summary half; decision lands separately.
            const provisional = fallbackTurnBrief(delta, this.now());
            await this.writeCard(conversationId, {
                summary: provisional.summary,
                diagram: provisional.diagram,
                explanation: null,
                suggestions: [],
                decisionPending: true,
                provisional: true,
                fallback: false,
                summaryAt: null,
                diagramAt: null,
                decisionAt: null,
            }, 'summary', { messageId: delta.lastMessageId });

            // 2) Two independent jobs, started together. Each one owns its
            // failure path and writes its own half of the card.
            const summaryJob = (async (): Promise<TurnBrief> => {
                const result = await this.generateTurn(delta, deadline);
                const summaryAt = this.now();
                await this.writeCard(conversationId, {
                    summary: result.brief.summary,
                    diagram: result.brief.diagram,
                    decisionPending: true,
                    provisional: false,
                    fallback: !!result.brief.fallback,
                    summaryAt,
                    diagramAt: summaryAt,
                    summaryModel: result.brief.model,
                    promptVersionSummary: result.promptVersion,
                    promptSourceSummary: result.promptSource,
                    promptFilePathSummary: result.promptFilePath,
                }, 'summary', { messageId: delta.lastMessageId });
                return result.brief;
            })();

            const decisionJob = (async (): Promise<DecisionBrief> => {
                const result = await this.generateDecision(delta, snapshot, previousFinalTexts, deadline);
                await this.writeCard(conversationId, {
                    explanation: result.brief.explanation,
                    suggestions: result.brief.suggestions,
                    decisionPending: false,
                    fallback: !!result.brief.fallback,
                    decisionAt: this.now(),
                    decisionModel: result.brief.model,
                    brieferCid: result.cid,
                    promptVersionDecision: result.promptVersion,
                    promptSourceDecision: result.promptSource,
                    promptFilePathDecision: result.promptFilePath,
                }, 'done', { messageId: delta.lastMessageId });
                return result.brief;
            })();

            await Promise.all([summaryJob, decisionJob]);

            // 3) Remember this turn's final text for the NEXT decision.
            await this.enqueue(conversationId, async () => {
                const state = await this.loadOrCreate(conversationId);
                const finalText = (delta.finalText || '').trim();
                if (finalText) {
                    state.recentFinalTexts = [...(state.recentFinalTexts || []), finalText]
                        .slice(-LIMITS.recentFinalTexts);
                }
                state.updatedAt = this.now();
                await this.store.write(conversationId, state);
            });

            return (await this.getState(conversationId)) || snapshot;
        } catch (error) {
            // Never silent: a swallowed store failure once left the Briefer
            // stuck on "正在生成" forever.
            console.error('SmartPi briefer: turn pipeline failed', error);
            try {
                const state = await this.loadOrCreate(conversationId);
                const card: BrieferTurnCard = {
                    turnIndex: nextTurnIndex(state.cards),
                    conversationId,
                    messageId: delta.lastMessageId,
                    summary: fallbackTurnBrief(delta, now).summary,
                    diagram: fallbackTurnBrief(delta, now).diagram,
                    explanation: fallbackDecisionBrief(delta, now).explanation,
                    suggestions: fallbackDecisionBrief(delta, now).suggestions,
                    decisionPending: false,
                    fallback: true,
                    createdAt: now,
                    summaryAt: now,
                    diagramAt: now,
                    decisionAt: now,
                };
                state.cards = upsertCard(state.cards, card);
                state.lastMessageId = delta.lastMessageId;
                state.updatedAt = this.now();
                await this.store.write(conversationId, state);
                this.notify(state, 'error');
                return state;
            } catch {
                return emptyState(conversationId, now, this.settings);
            }
        }
    }

    /**
     * Merge one half of the card into state. The summary write creates the
     * card; the decision write updates it. Both persist atomically and notify.
     */
    private async writeCard(
        conversationId: string,
        patch: Partial<BrieferTurnCard> & {
            summary?: string;
            diagram?: any;
            explanation?: any;
            suggestions?: any[];
            decisionPending?: boolean;
            provisional?: boolean;
            fallback?: boolean;
            summaryAt?: number | null;
            diagramAt?: number | null;
            decisionAt?: number | null;
            summaryModel?: string;
            decisionModel?: string;
            brieferCid?: string | null;
            promptVersionSummary?: string;
            promptVersionDecision?: string;
            promptSourceSummary?: 'file' | 'builtin';
            promptSourceDecision?: 'file' | 'builtin';
            promptFilePathSummary?: string | null;
            promptFilePathDecision?: string | null;
        },
        phase: BrieferPhase,
        base?: { messageId: string; userText?: string },
    ): Promise<BrieferConversationState> {
        return this.enqueue(conversationId, async () => {
            const state = await this.loadOrCreate(conversationId);
            const messageId = base?.messageId;
            if (!messageId) return state;
            const {
                brieferCid,
                promptVersionSummary,
                promptVersionDecision,
                promptSourceSummary,
                promptSourceDecision,
                promptFilePathSummary,
                promptFilePathDecision,
                fallback,
                provisional,
                ...cardPatch
            } = patch;
            const existing = state.cards.find((c) => c.messageId === messageId);
            const card: BrieferTurnCard = existing
                ? {
                    ...existing,
                    ...(cardPatch as Partial<BrieferTurnCard>),
                    // A later successful half must never clear an earlier
                    // failure flag; likewise the decision half must not clear
                    // the provisional-summary flag before the summary lands.
                    fallback: !!(existing.fallback || fallback),
                    provisional: provisional === undefined ? existing.provisional : !!provisional,
                }
                : {
                    turnIndex: nextTurnIndex(state.cards),
                    conversationId,
                    messageId,
                    summary: patch.summary || '',
                    diagram: patch.diagram || null,
                    explanation: patch.explanation || null,
                    suggestions: patch.suggestions || [],
                    decisionPending: patch.decisionPending !== false,
                    provisional: !!patch.provisional,
                    fallback: !!patch.fallback,
                    createdAt: this.now(),
                    summaryAt: patch.summaryAt ?? null,
                    diagramAt: patch.diagramAt ?? null,
                    decisionAt: patch.decisionAt ?? null,
                    summaryModel: patch.summaryModel,
                    decisionModel: patch.decisionModel,
                };
            state.cards = upsertCard(state.cards, card);
            state.lastMessageId = messageId;
            if (brieferCid !== undefined) state.brieferCid = brieferCid;
            if (promptVersionSummary !== undefined) state.promptVersionSummary = promptVersionSummary;
            if (promptVersionDecision !== undefined) state.promptVersionDecision = promptVersionDecision;
            if (promptSourceSummary !== undefined) state.promptSourceSummary = promptSourceSummary;
            if (promptSourceDecision !== undefined) state.promptSourceDecision = promptSourceDecision;
            if (promptFilePathSummary !== undefined) state.promptFilePathSummary = promptFilePathSummary;
            if (promptFilePathDecision !== undefined) state.promptFilePathDecision = promptFilePathDecision;
            state.promptsDir = this.promptsDir;
            state.settings = { ...this.settings };
            state.updatedAt = this.now();
            await this.store.write(conversationId, state);
            this.notify(state, phase);
            return state;
        });
    }

    /** Log a broken/missing prompt file once; the loader already fell back. */
    private warnPromptOnce(kind: 'summary' | 'decision', error: string | null): void {
        if (!error || this.warnedPromptErrors.has(error)) return;
        this.warnedPromptErrors.add(error);
        console.warn(`SmartPi briefer: ${kind} prompt fell back to built-in template — ${error}`);
    }

    private async generateTurn(
        delta: TurnDelta,
        deadline: number,
    ): Promise<{ brief: TurnBrief; promptVersion: string; promptSource: 'file' | 'builtin'; promptFilePath: string | null }> {
        const template = loadPromptTemplate('summary', this.promptsDir);
        this.warnPromptOnce('summary', template.error);
        const { deliverable } = splitTurn(delta);
        // STRICT: summary sees the final deliverable and nothing else.
        const prompt = renderSummaryPrompt(template.text, deliverable);
        const system = PROMPT_SYSTEM.summary;
        for (const model of this.config.turnModels) {
            const remaining = deadline - this.now();
            if (remaining <= 0) break;
            try {
                const result: LlmCallResult = await this.runner.complete({
                    model,
                    system,
                    prompt,
                    cid: null,
                    log: false,
                    timeoutMs: Math.min(this.config.turnTimeoutMs, remaining),
                });
                const raw = extractJsonObject(result.text);
                if (!raw) continue;
                const brief = normalizeTurnBrief(raw, delta, this.now(), model);
                if (brief.fallback && countSentences(brief.summary) === 0) continue;
                return {
                    brief,
                    promptVersion: template.version,
                    promptSource: template.source,
                    promptFilePath: template.filePath,
                };
            } catch {
                // try the next model (primary → fallback)
            }
        }
        return {
            brief: fallbackTurnBrief(delta, this.now()),
            promptVersion: template.version,
            promptSource: template.source,
            promptFilePath: template.filePath,
        };
    }

    private async generateDecision(
        delta: TurnDelta,
        state: BrieferConversationState,
        previousFinalTexts: string[],
        deadline: number,
    ): Promise<{ brief: DecisionBrief; cid: string | null; promptVersion: string; promptSource: 'file' | 'builtin'; promptFilePath: string | null }> {
        const template = loadPromptTemplate('decision', this.promptsDir);
        this.warnPromptOnce('decision', template.error);
        const { deliverable } = splitTurn(delta);
        const tag = promptTag(delta);
        // INDEPENDENT: no summary text, no currentSummary. The decision job
        // reads the deliverable itself.
        const prompt = renderDecisionPrompt(template.text, {
            goal: state.goal,
            deliverable,
            lastChosen: state.lastChosen,
            recentFinalTexts: previousFinalTexts,
        });
        const system = PROMPT_SYSTEM.decision;

        const tryWith = async (cid: string | null): Promise<ModelResult<DecisionBrief> | null> => {
            for (const model of this.config.decisionModels) {
                const remaining = deadline - this.now();
                if (remaining <= 0) break;
                try {
                    const result = await this.runner.complete({
                        model,
                        system,
                        prompt,
                        cid,
                        log: true,
                        // Only a seed needs the (slow) log lookup; continued
                        // calls already know their cid.
                        discoverCid: !cid,
                        tag,
                        timeoutMs: Math.min(this.config.decisionTimeoutMs, remaining),
                    });
                    const raw = extractJsonObject(result.text);
                    if (!raw) continue;
                    const normalized = normalizeDecisionBrief(raw, delta, this.now(), model);
                    // Abnormal output (> suggestionStoreMax) is never
                    // truncated: try the next model, then degrade.
                    if (normalized.invalid) continue;
                    return {
                        value: normalized,
                        model,
                        conversationId: cid || result.conversationId || null,
                    };
                } catch (error) {
                    // Dead cid → re-seed immediately, with the remaining
                    // models. Never surface this to the user.
                    if (cid && isMissingConversationError(error)) return null;
                }
            }
            return null;
        };

        if (state.brieferCid) {
            const continued = await tryWith(state.brieferCid);
            if (continued) {
                return {
                    brief: continued.value,
                    cid: continued.conversationId,
                    promptVersion: template.version,
                    promptSource: template.source,
                    promptFilePath: template.filePath,
                };
            }
        }
        // Seed a fresh decision conversation (also the cid-recovery path).
        const seeded = await tryWith(null);
        if (seeded) {
            return {
                brief: seeded.value,
                cid: seeded.conversationId,
                promptVersion: template.version,
                promptSource: template.source,
                promptFilePath: template.filePath,
            };
        }
        return {
            brief: fallbackDecisionBrief(delta, this.now()),
            cid: null,
            promptVersion: template.version,
            promptSource: template.source,
            promptFilePath: template.filePath,
        };
    }
}