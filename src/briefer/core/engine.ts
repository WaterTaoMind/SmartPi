/**
 * Briefer engine: one turn in → one inline card out.
 *
 * Flow (task card 范围 2 / 验收 8):
 * 1. mark the turn seen, capture the goal + the last 2 summaries
 * 2. summary+diagram call (NO --cid) — the card paints as soon as this lands
 *    (首屏目标 ≤5s)
 * 3. decision call (with the conversation's continuous --cid) — STRICTLY
 *    AFTER the summary, then the SAME card is updated in place
 *    (完整卡目标 ≤15s; stagger avoids same-provider queueing)
 *
 * Cards are UI-only: the engine touches the Briefer store and the llm CLI,
 * never the agent session. Failures degrade to a complete fallback card —
 * the chat must never show a blank card.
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
import { emptyState, nextTurnIndex, recentSummaries, upsertCard } from './history';
import { countSentences, extractJsonObject } from './text';
import { fallbackDecisionBrief, fallbackTurnBrief, normalizeDecisionBrief, normalizeTurnBrief } from './schema';
import { buildDecisionPrompt, buildDecisionSystemPrompt, buildTurnPrompt, buildTurnSystemPrompt, promptTag, splitTurn } from './prompt';
import { isMissingConversationError, LlmRunner, LlmCallResult } from './llm';

export type BrieferPhase = 'pending' | 'summary' | 'decision' | 'done' | 'error';

export interface BrieferEngineOptions {
    store: BrieferStore;
    runner: LlmRunner;
    config: BrieferConfig;
    settings?: BrieferSettings;
    now?: () => number;
    onUpdate?: (state: BrieferConversationState, phase: BrieferPhase) => void;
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
    /** Per-conversation serialization of read-modify-write cycles. */
    private chains = new Map<string, Promise<unknown>>();

    constructor(options: BrieferEngineOptions) {
        this.store = options.store;
        this.runner = options.runner;
        this.config = { ...DEFAULT_BRIEFER_CONFIG, ...options.config };
        this.settings = normalizeBrieferSettings(options.settings || DEFAULT_BRIEFER_SETTINGS);
        this.now = options.now || (() => Date.now());
        this.onUpdate = options.onUpdate;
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
        if (existing && existing.conversationId === conversationId) return existing;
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
     * final state; the summary card is persisted BEFORE the decision call so
     * the UI can paint it early.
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
                // History FOR PROMPTS excludes this turn's own card.
                const previous = recentSummaries(state.cards, delta.lastMessageId);
                state.updatedAt = now;
                await this.store.write(conversationId, state);
                this.notify(state, 'pending');
                return { state, previous };
            });
            const { state: snapshot, previous } = prepared;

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

            // 1) First paint: insert a deterministic card IMMEDIATELY (the free
            // models can take 20s+; an empty/blank card is worse than an
            // honest provisional summary). The model summary replaces it.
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

            // 2) Summary + diagram — DELIVERABLE ONLY (finalText).
            let brief: TurnBrief;
            try {
                brief = await this.generateTurn(delta, snapshot, previous, deadline);
            } catch {
                brief = fallbackTurnBrief(delta, this.now());
            }
            const summaryAt = this.now();
            await this.writeCard(conversationId, {
                summary: brief.summary,
                diagram: brief.diagram,
                explanation: null,
                suggestions: [],
                decisionPending: true,
                provisional: false,
                fallback: !!brief.fallback,
                summaryAt,
                diagramAt: summaryAt,
                decisionAt: null,
                summaryModel: brief.model,
            }, 'summary', { messageId: delta.lastMessageId });

            // 2) Decision — only after the summary landed (stagger). Past the
            // whole-brief deadline it degrades immediately instead of starting
            // another (possibly slow) call.
            let decision: DecisionBrief;
            let cid: string | null = snapshot.brieferCid;
            try {
                if (this.now() >= deadline) {
                    decision = fallbackDecisionBrief(delta, this.now());
                } else {
                    const result = await this.generateDecision(delta, snapshot, previous, brief, deadline);
                    decision = result.brief;
                    cid = result.cid;
                }
            } catch {
                decision = fallbackDecisionBrief(delta, this.now());
            }
            const final = await this.writeCard(conversationId, {
                explanation: decision.explanation,
                suggestions: decision.suggestions,
                decisionPending: false,
                provisional: false,
                fallback: !!(brief.fallback || decision.fallback),
                decisionAt: this.now(),
                decisionModel: decision.model,
                brieferCid: cid,
            }, 'done', { messageId: delta.lastMessageId });
            return final;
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
            fallback?: boolean;
            summaryAt?: number | null;
            decisionAt?: number | null;
            summaryModel?: string;
            decisionModel?: string;
            brieferCid?: string | null;
        },
        phase: BrieferPhase,
        base?: { messageId: string; userText?: string },
    ): Promise<BrieferConversationState> {
        return this.enqueue(conversationId, async () => {
            const state = await this.loadOrCreate(conversationId);
            const messageId = base?.messageId;
            if (!messageId) return state;
            const { brieferCid, ...cardPatch } = patch;
            const existing = state.cards.find((c) => c.messageId === messageId);
            const card: BrieferTurnCard = existing
                ? { ...existing, ...(cardPatch as Partial<BrieferTurnCard>) }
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
            if (patch.brieferCid !== undefined) state.brieferCid = patch.brieferCid;
            state.settings = { ...this.settings };
            state.updatedAt = this.now();
            await this.store.write(conversationId, state);
            this.notify(state, phase);
            return state;
        });
    }

    private async generateTurn(
        delta: TurnDelta,
        _state: BrieferConversationState,
        _previous: string[],
        deadline: number,
    ): Promise<TurnBrief> {
        const { deliverable } = splitTurn(delta);
        const system = buildTurnSystemPrompt();
        // STRICT: summary/diagram see the final deliverable nothing else.
        const prompt = buildTurnPrompt({ deliverable });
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
                return brief;
            } catch {
                // try the next model (primary → fallback)
            }
        }
        return fallbackTurnBrief(delta, this.now());
    }

    private async generateDecision(
        delta: TurnDelta,
        state: BrieferConversationState,
        previous: string[],
        brief: TurnBrief,
        deadline: number,
    ): Promise<{ brief: DecisionBrief; cid: string | null }> {
        const { deliverable } = splitTurn(delta);
        const tag = promptTag(delta);
        const system = buildDecisionSystemPrompt();
        const prompt = buildDecisionPrompt({
            goal: state.goal,
            recentSummaries: previous.slice(-LIMITS.recentSummaries),
            lastChosen: state.lastChosen,
            deliverable,
            currentSummary: brief.summary,
            tag,
        });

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
            if (continued) return { brief: continued.value, cid: continued.conversationId };
        }
        // Seed a fresh decision conversation (also the cid-recovery path).
        const seeded = await tryWith(null);
        if (seeded) return { brief: seeded.value, cid: seeded.conversationId };
        return { brief: fallbackDecisionBrief(delta, this.now()), cid: null };
    }
}