import { ItemView, WorkspaceLeaf, Notice, MarkdownView, App, TFile, TAbstractFile } from 'obsidian';
import { LLMPlugin } from '../core/LLMPlugin';
import { formatToolElapsed, toolLabel } from './toolPresentation';
import { ArtifactChange, ARTIFACT_STORE_CAP, extractPairedClaims, extractProductManifests, extractTouchedPaths, extractWriteConfirmations, filterRunArtifacts, RunArtifactResult } from './runArtifacts';
import { AgentBackend, LLMRequest, RequestState, QueueState, StallWarningInfo, SessionEntry } from '../core/types';
import { LLMService } from '../services/LLMService';
import { ChatHistory } from './components/ChatHistory';
import { InputArea } from './components/InputArea';
import { ConversationPanel, RenameConversationModal, DeleteConversationModal } from './ConversationPanel';
import { ConversationPickerModal } from './ConversationPickerModal';
import { CommandPickerModal } from './CommandPickerModal';
import { ModelPickerModal, ThinkingLevelPickerModal, noticeModelSwitched } from './ModelPickerModal';
import { AgentModelInfo, AgentThinkingLevel } from '../core/types';
import { SessionIndex } from '../sessions/SessionIndex';
import { friendlyAgentError } from '../utils/agentErrors';
import { hasClipboardMention, hasNoteMention, NoteSource, resolveMentions } from '../core/noteContext';
import {
    defaultImageDisplay, defaultImagePrompt, extractImagesFromContent, ImageAttachment, stripImageHints,
    toDataUrl, toRpcImages,
} from '../core/imageInput';
import { DECISION_ESCALATE_MS, decideNotify, NotifyContext, NotifyKind, shouldEscalateDecision } from './notificationPolicy';
import { TaskSnapshot } from './taskBoard';
import { TurnCapture } from '../briefer/smartpi/capture';
import type { BrieferPanelSink } from '../briefer/smartpi/BrieferBridge';
import {
    applyChipClick,
    BrieferCardRenderModel,
    BrieferConversationState,
    buildVisibleCardModels,
    computeBriefReadyState,
    findCard,
    LIMITS,
} from '../briefer/core';
import { CompletionGate } from '../briefer/smartpi/notifyGate';
import { extractLastAssistantTextSince } from '../core/durableReply';
import * as fs from 'fs';

/**
 * Electron `Notification` objects are garbage-collected unless the host holds
 * a reference — a collected notification never fires its 'click' handler
 * (this is why the old one-liner "worked until it didn't"). Module-level so
 * the set survives per-view churn; entries leave on click/close.
 */
const liveNotifications = new Set<any>();

/** Decision cards re-ping at most once every 30s of checks (cheap tick). */
const DECISION_WATCH_INTERVAL_MS = 30_000;

/**
 * SmartPi chat surface — Pi-only.
 * Streams the Pi agent's reply into a message card and offers copy/insert/append.
 *
 * Run-based interaction (Pi queues steer/follow-up in one agent run):
 * - idle send starts a run card; while the run is active the input stays
 *   enabled — Enter sends a steer (correction), Alt+Enter a follow-up.
 * - tool trace, dialogs and notify all render into the active run card.
 * - the run card finalizes at the single 'agent_settled' point.
 *
 * Conversations: the panel shows every session jsonl of the active backend
 * as a "对话" (auto-titled by first user message). Switching rebinds the
 * agent via switch_session RPC and replays the conversation's recent turns
 * read-only from disk.
 */
export class LLMView extends ItemView implements BrieferPanelSink {
    private plugin: LLMPlugin;
    private llmService: LLMService;
    /** Panel id from the plugin registry ('p1', 'p2', ...) — 日志/状态行归因. */
    public panelId = '';
    /** This panel owns restart restoration (语义 4 — only ever one such). */
    private panelRestored = false;
    private chatHistory: ChatHistory;
    private inputArea: InputArea;
    private conversationPanel: ConversationPanel;
    /** Non-scrolling strip above the input; repainted via refreshSessionArtifactsBar. */
    private sessionArtifactsBarEl: HTMLElement;
    private requestState: RequestState = {
        isLoading: false,
        error: null,
        lastRequest: null
    };
    private currentAbortController?: AbortController;
    private runCardEl: HTMLElement | null = null;
    /** Monotonic run id: late deltas/stall ticks from an old run never touch the new card. */
    private runSeq = 0;
    private activeRunId = 0;
    /**
     * Pre-send latch: the image capability gate can await a cold agent for
     * seconds/minutes BEFORE startNewRun() clears the composer. Without this,
     * a second Enter during that window sends the same message twice.
     */
    private sending = false;
    /** Conversation name captured at run start — notification attribution. */
    private activeRunLabel = '';
    /** Conversation name shown in the tab header (see refreshTabTitle). */
    private displayName = '';
    /**
     * Read-only preview of ANOTHER panel's conversation (replaySessionOnly):
     * the tab must not claim this panel's own (empty) session while showing
     * that history. Cleared by the next refreshTabTitle (user speaks, switches,
     * resets) — at which point the title follows the panel's real binding again.
     */
    private previewedLabel: string | null = null;
    /** Interval that flips the run card off "正在连接 agent…" once it is up. */
    private connectingPoll?: number;
    /** Guards startNewSession against re-entry (＋ is no longer modal-gated). */
    private newSessionInFlight = false;
    /**
     * Briefer capture for the in-flight run (null when idle). This is the
     * per-turn delta source — never a transcript read (see capture.ts).
     */
    private briefCapture: TurnCapture | null = null;
    /** Durability id of the run that owns the capture (session JSONL id). */
    private briefDurableMessageId: string | null = null;
    /** Latest Briefer state shown by this panel (UI-only, never in session). */
    private brieferState: BrieferConversationState | null = null;
    /**
     * Which card is open. `undefined` = default (newest); `null` = the user
     * collapsed everything; a string = that specific card.
     */
    private brieferExpandedMessageId: string | null | undefined = undefined;
    /** True from run start until this run's card lands: all chips read-only. */
    private brieferRunActive = false;
    private brieferKnownMessageIds = new Set<string>();
    /**
     * Completion notification deferred until the Briefer is ready
     * (2026-12-07 fix 2). `messageId` stays null until the durable assistant
     * id is resolved in the run's `finally`; the safety timer guarantees a
     * notification even if no Briefer state ever arrives.
     */
    private pendingCompletion: {
        messageId: string | null;
        /** Conversation the run belonged to (the panel may switch away). */
        conversationId: string | null;
        settleAt: number;
        title: string;
        body: string;
    } | null = null;
    private completionGate = new CompletionGate();
    private completionSafetyTimer: number | null = null;

    // ------------------------------------------------------------------
    // Run bookkeeping for the task board (status bar + Modal, 2026-11-03).
    // Everything here is IN-MEMORY: getTaskSnapshot() is called once per
    // second by the status bar, so it must never issue RPC or read disk.
    // ------------------------------------------------------------------
    /** Wall clock of the in-flight run (null when idle). */
    private runStartedAt: number | null = null;
    /** Last tool label rendered for this run — the Modal's 当前工具. */
    private currentToolLabel: string | null = null;
    /** When the current tool started (null = nothing in flight). */
    private toolStartedAt: number | null = null;
    /**
     * 10s ticker that keeps the concise status line alive during long tools.
     * Why it exists (2026-11-03 session audit): a 2–7 min md2svg step printed
     * one static line, the panel looked dead, and the user re-sent the same
     * prompt up to three times. Elapsed seconds are the cheapest liveness
     * proof — no RPC, no extra notifications.
     */
    private toolTicker?: number;
    /** StallWatcher has escalated the line; the ticker must not overwrite it. */
    private stallActive = false;
    /** When the current decision card opened (null = nothing pending). */
    private pendingDialogSince: number | null = null;
    /** steering + followUp lengths from the last queue callback. */
    private queuedCount = 0;
    /** When the last run landed (success, failure or abort). */
    private lastFinishedAt: number | null = null;
    /** Files this run's naming evidence admitted (see startRunArtifactCollector). */
    private runArtifactCount = 0;
    /**
     * Conversation name cache. conversationLabel() scans session heads on
     * disk, so the 1s snapshot path reads this instead (refreshed at run
     * start and whenever the tab title is refreshed).
     */
    private cachedLabel = '';
    /** One-shot latch: the 5-minute decision reminder fires at most once. */
    private decisionEscalated = false;
    /**
     * Resolvers that settle a waiting dialog with `{cancelled:true}` when the
     * panel closes. Without them the run awaits a card nobody can reach and
     * hangs forever (task card 代决记录 5).
     */
    private pendingDialogCancels = new Set<(response: unknown) => void>();

    constructor(leaf: WorkspaceLeaf, plugin: LLMPlugin) {
        super(leaf);
        this.plugin = plugin;
        // Multi-panel: this view gets its OWN service (and later its own agent
        // process). The plugin registry is the single owner of which panel is
        // restored vs fresh — see LLMPlugin.registerPanel.
        const panel = plugin.registerPanel(this);
        this.llmService = panel.service;
        this.panelId = panel.id;
        this.panelRestored = panel.restored;
    }

    /**
     * What to render when the run produced no text. The two cases are NOT the
     * same: a prompt handled without a run (extension command) is quiet by
     * design, while a run that answered nothing is a failure the user must be
     * able to act on (2026-09-12: both used to read `_(no response)_`, which
     * made a silent failure look like a normal no-op).
     */
    private emptyOutputText(response: { emptyReason?: 'no-run' | 'no-text' }): string {
        if (response.emptyReason === 'no-run') return '（本轮未启动 agent 任务，无输出）';
        return '⚠️ 本轮没有返回文本（模型空回复）。可以点 ↻ 重新生成，或换个说法再发一次。';
    }

    /** Short attribution tag for status lines / notices, e.g. `[p2]`. */
    private statusTag(): string {
        return `[${this.panelId}]`;
    }

    getViewType(): string {
        return 'llm-view';
    }

    /**
     * Tab label. Obsidian renders every tab header from this string, and the
     * old constant 'SmartPi' made a multi-panel stack look like N identical
     * robot icons (user report 2026-09-11). The conversation name is the useful
     * discriminator; `refreshTabTitle()` pushes it in as soon as it is known.
     */
    getDisplayText(): string {
        return this.displayName ? `SmartPi · ${this.displayName}` : 'SmartPi';
    }

    /**
     * Re-read the conversation name into the tab header. `layout-change` is the
     * cheap nudge that makes Obsidian re-render headers (setViewState would do
     * it too, but it recreates the view and would kill this panel's process).
     */
    private refreshTabTitle(): void {
        // Any real title refresh means the panel is back on its OWN binding.
        this.previewedLabel = null;
        const label = this.conversationLabel();
        // Cache for the in-memory task snapshot (this is the one place the
        // label is recomputed from disk — see getTaskSnapshot).
        this.cachedLabel = label;
        this.applyTabTitle(label);
    }

    /** Single writer of the tab header (cosmetic, never recreates the view). */
    private applyTabTitle(label: string): void {
        if (label === this.displayName) return;
        this.displayName = label;
        try { this.app.workspace.trigger('layout-change'); } catch { /* cosmetic */ }
    }

    /**
     * Tab icon: the ONE SmartPi mark, every panel (user decision 2026-09-12).
     * Alternating icons were tried for narrow-sidebar legibility and rejected:
     * users identify a plugin by its icon, and "which panel is which" is
     * carried by the tooltip title (SmartPi · 会话名) instead.
     */
    getIcon(): string {
        return 'bot';
    }

    async onClose() {
        // Inline Briefer: stop receiving updates for this panel.
        this.plugin.brieferBridge.unregisterPanel(this);
        // Drop the panel's document-level Escape listener when the view goes away.
        this.conversationPanel?.hide();
        this.inputArea?.destroy(); // body-level slash popup
        // A decision card cannot be answered from a closed tab. Settle every
        // waiting dialog as {cancelled:true} BEFORE invalidating the run, or
        // the agent awaits a card nobody can reach (task card 代决记录 5).
        this.cancelPendingDialogs();
        // Freeze this panel's last known state for the task board. Taken
        // BEFORE invalidateRun() on purpose: after it isCurrent() is false and
        // a detached run's tool events no longer update the bookkeeping — the
        // row shows "last known state" while `busy` is overlaid live from
        // service.isBusy() (getTaskBoardRows). Deliberately frozen, not revived.
        this.plugin.cacheClosedPanelSnapshot({
            ...this.getTaskSnapshot(),
            detached: true,
            sessionId: this.llmService.getActiveSessionId(),
            sessionFile: this.llmService.getActiveSessionFile(),
        });
        this.invalidateRun();
        // 语义 3: never kill an in-flight run from here — the registry hands
        // the panel's process to PiAgentService.setIdle, which reclaims it the
        // moment the run lands (idle → immediately). The run's promise keeps
        // executing in this detached view, so completion still notifies —
        // with the conversation name (conversationLabel).
        this.plugin.closePanel(this.panelId);
    }

    /**
     * Lazy one-shot load of agent commands for the inline "/" suggestion
     * popup. Silent by design: while loading/failed there is simply no
     * popup, and sending is unaffected (a failed load is not retried for
     * this view's lifetime — retrying on every keystroke would hammer a
     * broken daemon).
     */
    private slashCommandsState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
    private async ensureSlashCommands(): Promise<void> {
        if (this.slashCommandsState !== 'idle') return;
        this.slashCommandsState = 'loading';
        try {
            const commands = await this.llmService.getAgentCommands();
            this.slashCommandsState = 'ready';
            this.inputArea.setCommands(commands);
        } catch {
            this.slashCommandsState = 'failed';
        }
    }

    /** Invalidate the active run card so late events never touch a rebound view. */
    private invalidateRun(): void {
        this.activeRunId = 0;
        this.runCardEl = null;
        this.stopConnectingPoll();
        this.stopToolTicker();
        this.stallActive = false;
    }

    /** Stop the long-tool elapsed ticker (idempotent). */
    private stopToolTicker(): void {
        if (this.toolTicker !== undefined) {
            window.clearInterval(this.toolTicker);
            this.toolTicker = undefined;
        }
        this.toolStartedAt = null;
    }

    /**
     * Keep a running tool's status line honest: `⚙ <label> · 已 1 分 05 秒 ·
     * 仍在运行`, repainted every 10s. Concise mode only (verbose mode already
     * appends a per-call line; rewriting it would fight the trace).
     */
    private startToolTicker(cardEl: HTMLElement, runId: number, label: string): void {
        this.stopToolTicker();
        this.toolStartedAt = Date.now();
        this.toolTicker = window.setInterval(() => {
            if (this.activeRunId !== runId || this.toolStartedAt === null) return;
            if (this.stallActive || !cardEl.isConnected) return;
            this.chatHistory.updateRunStatus(
                cardEl,
                `${this.statusTag()} ⚙ ${label} · 已 ${formatToolElapsed(Date.now() - this.toolStartedAt)} · 仍在运行`);
        }, 10_000);
    }

    /** Stop the cold-start status poll, if one is running. */
    private stopConnectingPoll(): void {
        if (this.connectingPoll !== undefined) {
            window.clearInterval(this.connectingPoll);
            this.connectingPoll = undefined;
        }
    }

    /**
     * In-memory snapshot for the task board (plugin.getTaskBoardRows).
     *
     * Contract (task card 验收 4-④): NO RPC, NO disk. The status bar repaints
     * once a second for every panel, so every field must already live on this
     * instance — in particular the conversation label comes from the run-start
     * / tab-title caches, never from conversationLabel() (which scans session
     * heads on disk).
     */
    public getTaskSnapshot(): TaskSnapshot {
        const cfg = this.plugin.settings.piModeConfig;
        return {
            panelId: this.panelId,
            conversationLabel: this.previewedLabel || this.activeRunLabel || this.cachedLabel || '新对话',
            backend: this.backend(),
            model: cfg.model,
            busy: this.llmService.isBusy(),
            runStartedAt: this.runStartedAt,
            currentTool: this.currentToolLabel,
            queued: this.queuedCount,
            awaitingDecision: this.pendingDialogSince !== null,
            decisionSince: this.pendingDialogSince,
            artifactCount: this.runArtifactCount,
            lastFinishedAt: this.lastFinishedAt,
            detached: false,
        };
    }

    /**
     * Fill the composer from outside this view (Briefer chips, probe command).
     *
     * Fill only — never submit, never steer, never start a run: the human
     * edits and presses Enter themselves (Briefer MVP 已定决策 4). Public so
     * the Briefer ItemView / a non-LLMView command can reach the active panel
     * through `plugin.activePanelView()`.
     */
    public fillPrompt(text: string): void {
        // The Briefer often sits in a DIFFERENT sidebar tab than the chat;
        // focusing a textarea in a hidden leaf is a no-op (probe-fill-prompt
        // measured this). Reveal first so "click a chip → edit the reply"
        // actually lands the caret in the visible composer. Still fill-only:
        // no submit, no steer.
        try { this.app.workspace.revealLeaf(this.leaf); } catch { /* detached panel */ }
        this.inputArea.setPromptValue(text);
        this.inputArea.focus();
    }

    /** Composer text (Briefer's replace semantics read it, never append). */
    public getPromptValue(): string {
        return this.inputArea.getPromptValue();
    }

    /** Conversation this panel is currently bound to (Briefer keying). */
    public getActiveConversationId(): string | null {
        return this.llmService.getActiveSessionId();
    }

    // ------------------------------------------------------------------
    // Inline Briefer (BrieferPanelSink + card rendering)
    // ------------------------------------------------------------------

    getBrieferConversationId(): string | null {
        return this.getActiveConversationId();
    }

    /** New turn started: every existing card goes read-only immediately. */
    brieferRunStarted(): void {
        this.brieferRunActive = true;
        this.renderBrieferCards();
    }

    /** Engine persisted a new/updated card for THIS panel's conversation. */
    brieferStateChanged(state: BrieferConversationState): void {
        this.brieferState = state;
        const newest = state.cards.length > 0 ? state.cards[state.cards.length - 1] : null;
        if (newest && !this.brieferKnownMessageIds.has(newest.messageId)) {
            this.brieferKnownMessageIds.add(newest.messageId);
            // New card → expand it; older cards collapse (single-expanded rule).
            this.brieferExpandedMessageId = newest.messageId;
            // A card for the finished run arrived: chips are live again even
            // when the durable id could not be read (degraded fallback).
            this.brieferRunActive = false;
        }
        if (this.briefDurableMessageId && newest?.messageId === this.briefDurableMessageId) {
            this.brieferRunActive = false;
        }
        this.renderBrieferCards();
        // Policy B: this may be the moment summary + diagram + decision are
        // all ready — release the deferred completion notification.
        this.evaluatePendingCompletion();
    }

    /** Settings page / disable toggle: repaint existing cards read-only. */
    public refreshBrieferCards(): void {
        this.renderBrieferCards();
    }

    /** Load UI-only state after a replay/switch. Never touches the session. */
    private async loadBrieferForConversation(): Promise<void> {
        const conversationId = this.getActiveConversationId();
        this.brieferState = conversationId
            ? await this.plugin.brieferBridge.getState(conversationId)
            : null;
        this.brieferKnownMessageIds = new Set(
            (this.brieferState?.cards || []).map((card) => card.messageId),
        );
        this.brieferExpandedMessageId = undefined;
        this.brieferRunActive = false;
        this.renderBrieferCards();
    }

    /** Paint the newest 50 cards; every ordering rule lives in core/history. */
    private renderBrieferCards(): void {
        const state = this.brieferState;
        const conversationId = this.getActiveConversationId();
        if (!state || !conversationId || state.conversationId !== conversationId) {
            this.chatHistory.syncBrieferCards([]);
            return;
        }
        const settings = this.plugin.settings.briefer;
        const forceReadOnly = this.brieferRunActive || !settings.enabled;
        const models = buildVisibleCardModels(state.cards, {
            expandedMessageId: this.brieferExpandedMessageId,
            allowNone: true,
            disableChips: forceReadOnly,
            forceReadOnly,
        });
        // Part of the render signature: toggling the setting re-renders the
        // diagram (guarded → real <svg> or the reverse) on existing cards.
        for (const model of models) {
            model.mermaidTrust = this.plugin.settings.brieferMermaidTrust !== false;
        }
        this.chatHistory.syncBrieferCards(models);
    }

    /**
     * Last-resort final text for a run whose RPC events produced none: the
     * last assistant message written to the session JSONL at/after the run
     * started. Retries briefly because the file write can trail settle.
     */
    private async readDurableAssistantTextSince(sinceMs: number): Promise<string | null> {
        const file = this.llmService.getActiveSessionFile();
        if (!file) return null;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                const text = extractLastAssistantTextSince(fs.readFileSync(file, 'utf-8'), sinceMs);
                if (text) return text;
            } catch {
                // retry below
            }
            await new Promise((resolve) => window.setTimeout(resolve, 150));
        }
        return null;
    }

    /**
     * Read the durable assistant message id from the session JSONL (the RPC
     * stream carries none). Retries briefly: the file write can trail the
     * settle event by a few ms. Returns null on any failure — the caller
     * degrades to the run-local id and never loses the card.
     */
    private async resolveDurableAssistantMessageId(): Promise<string | null> {
        const file = this.llmService.getActiveSessionFile();
        if (!file) return null;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                const raw = fs.readFileSync(file, 'utf-8');
                const lines = raw.split('\n');
                for (let i = lines.length - 1; i >= 0; i--) {
                    if (!lines[i]) continue;
                    let entry: any;
                    try { entry = JSON.parse(lines[i]); } catch { continue; }
                    if (entry?.type !== 'message' || entry.message?.role !== 'assistant' || !entry.id) continue;
                    const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
                    const hasText = blocks.some((b: any) => b?.type === 'text' && b.text);
                    if (hasText) return String(entry.id);
                }
            } catch {
                // retry below
            }
            await new Promise((resolve) => window.setTimeout(resolve, 300));
        }
        return null;
    }

    /** Chip click: REPLACE composer text, never submit/steer (验收 4). */
    private handleBrieferChipClick(model: BrieferCardRenderModel, index: number): void {
        if (!this.plugin.settings.briefer.enabled) return;
        const choice = applyChipClick(model, index, this.getPromptValue());
        if (!choice.applied) return;
        this.fillPrompt(choice.nextInput);
        const chip = model.suggestions[index];
        const conversationId = this.getActiveConversationId();
        if (conversationId && chip) {
            // Decision context gets the COMPLETE text (never the 2-line clamp).
            void this.plugin.brieferBridge.recordChoice(conversationId, chip.fullText);
        }
    }

    /**
     * Public rebind used by LLMPlugin.revealPanelById() when a notification's
     * panel was already closed: the replacement panel adopts the SAME
     * conversation (switch_session + read-only replay). No run is started —
     * 可见不可接管: the detached run landed (or is landing) on its own, its
     * result is in the jsonl, and this panel is a viewer until the user speaks.
     */
    public async adoptSession(sessionId: string, sessionFile: string): Promise<void> {
        if (this.llmService.isBusy()) return;
        try {
            await this.llmService.switchToSession(sessionId, sessionFile);
            await this.plugin.sessionStore.setLastActive(this.backend(), sessionId);
            this.invalidateRun();
            this.chatHistory.clear();
            this.replaySessionFile(sessionFile);
            this.refreshSessionArtifactsBar(sessionId);
            this.refreshTabTitle();
        } catch (e) {
            new Notice('恢复对话失败：' + friendlyAgentError(e, this.backend(), this.modelLabel()));
        }
    }

    /**
     * Read-only open of another conversation (可见不可接管): used when the
     * originating panel is closed but its run is STILL live — switching this
     * panel's agent onto that session would put two workers on one jsonl.
     * No switch_session, no run: replay what is on disk and stop there.
     */
    public replaySessionOnly(sessionId: string, sessionFile: string): void {
        this.invalidateRun();
        this.chatHistory.clear();
        this.replaySessionFile(sessionFile);
        this.refreshSessionArtifactsBar(sessionId);
        // Read-only: this panel is NOT bound to that session, so the title
        // must say 只读 instead of claiming this panel's own empty conversation.
        const label = this.labelForSession(sessionId);
        this.previewedLabel = label;
        this.cachedLabel = label;
        this.applyTabTitle(`只读 · ${label}`);
        new Notice(`该会话仍在后台运行：这里只读预览「${label}」，完成后可从「对话」列表继续。`);
    }

    async onOpen() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.addClass('llm-chat-view');
        this.applyChatFontScale();
        this.createChatInterface(containerEl);
        // Restore the ACTIVE conversation (switch_session history, seeded
        // last-active, or newest file as before) - never just "newest on
        // disk", which is wrong once the user can switch conversations.
        // 语义 1 (multi-panel): a NON-restored panel has no bound session and
        // must start BLANK — replaying "newest on disk" would copy whatever
        // conversation another panel is actively running.
        const cfg = this.plugin.settings.piModeConfig;
        const file = this.llmService.getActiveSessionFile()
            ?? (this.panelRestored && this.plugin.mayAdoptNewestSession()
                ? SessionIndex.latestFile(cfg, this.vaultPath())
                : null);
        this.replaySessionFile(file);
        // Reopening the app must not amnesiate the output list either — but
        // the bar lives OUTSIDE the scroller, so it is painted after the
        // replay and never fights the replay's scroll-to-bottom.
        this.refreshSessionArtifactsBar(this.activeSessionIdForHighlight());
        this.refreshTabTitle();
    }

    /** Inject the persisted chat font scale as a CSS variable on the view. */
    public applyChatFontScale(): void {
        const scale = this.plugin.settings.uiPrefs.chatFontScale ?? 1;
        this.containerEl.style.setProperty('--llm-font-scale', String(scale));
    }

    private createChatInterface(container: HTMLElement) {
        const chatContainer = container.createDiv({ cls: 'llm-chat-container' });

        // Non-scrolling wrapper anchors the jump-to-latest button.
        const historyWrap = chatContainer.createDiv({ cls: 'llm-chat-history-wrap' });
        const historyContainer = historyWrap.createDiv();
        this.chatHistory = new ChatHistory(historyContainer, this);
        this.chatHistory.onExampleClick = (prompt) => {
            this.inputArea.setPromptValue(prompt);
            this.inputArea.focus();
        };
        this.chatHistory.onRetry = (prompt) => { void this.retryRun(prompt); };
        // Inline Briefer (replaces final-summary in SmartPi): chip = fill-only;
        // header click = single-expanded-card toggle.
        this.chatHistory.onBrieferChipClick = (model, index) => this.handleBrieferChipClick(model, index);
        this.chatHistory.onBrieferToggle = (messageId) => {
            this.brieferExpandedMessageId = this.brieferExpandedMessageId === messageId
                ? null                 // clicking the open card collapses it
                : messageId;
            this.renderBrieferCards();
        };
        this.plugin.brieferBridge.registerPanel(this);

        // Session-level output list: a NON-scrolling strip above the input so
        // it stays reachable wherever the history is scrolled (the old
        // top-of-history mount required a manual scroll-up). Hidden while the
        // conversation has no persisted output.
        this.sessionArtifactsBarEl = chatContainer.createDiv({ cls: 'llm-session-artifacts-bar' });

        const inputContainer = chatContainer.createDiv();
        this.inputArea = new InputArea(inputContainer, this.app);
        // Inline "/" suggestions need get_commands, which lazily SPAWNS the
        // agent — so it must not run at panel open. InputArea fires this the
        // first time the user actually types "/".
        this.inputArea.onNeedSlashCommands = () => { void this.ensureSlashCommands(); };

        // Conversation list sheet (overlays the chat area)
        this.conversationPanel = new ConversationPanel(chatContainer, {
            getEntries: () => this.buildConversationEntries(),
            isActive: (entry) => entry.sessionId === this.activeSessionIdForHighlight(),
            isBusy: () => this.llmService.isBusy(),
            onOpen: (entry) => this.openConversation(entry),
            onNew: () => this.startNewSession(),
            onRename: (entry) => this.renameConversation(entry),
            onTogglePin: (entry) => this.togglePinConversation(entry),
            onArchive: (entry) => this.archiveConversation(entry),
            onDelete: (entry) => this.deleteConversation(entry),
        });

        // Pending steer/follow-up queue → hint above the input. The same
        // callback feeds the task board's 队列 N (in-memory, no RPC).
        this.llmService.setQueueHandler((q: QueueState) => {
            this.queuedCount = q.steering.length + q.followUp.length;
            this.inputArea.setQueueHint(q.steering.length, q.followUp.length);
        });

        // Tool stall warning: escalate the run-card status line, and on the
        // first tick of each stuck tool fire an Obsidian Notice + OS
        // notification (the same showOsNotification channel the completion
        // alert uses, so the user's notification settings apply uniformly).
        // Refresh ticks only update the elapsed-minutes line. Never aborts —
        // the stop button stays the human's decision.
        // A run that starts after the no-run verdict has no card to render into
        // (2026-09-12: the reply existed in the session but the panel showed
        // `_(no response)_`). The reply is not lost — say where it is.
        this.llmService.setLateRunHandler(() => {
            new Notice(`${this.statusTag()} 上一轮的回复来晚了，没有显示在卡片里；内容已写入会话记录，切走再切回即可看到。`, 12000);
        });

        this.llmService.setStallHandler((info: StallWarningInfo) => {
            // The stall text owns the status line until the tool ends / the
            // model speaks again — otherwise the 10s ticker would overwrite
            // the only warning the user gets.
            if (this.runCardEl && this.runCardEl.isConnected) this.stallActive = true;
            // The CARD update needs a live card (a stale tick from a
            // superseded run must not paint a rebound card) — but the ALERTS
            // must not: a panel closed mid-run still owns a running agent, and
            // completion/dialog alerts already fire detached. Gating the stall
            // alert on the card made it the one notification that silently
            // evaporated when the tab was closed (code review 2026-09-11).
            if (this.runCardEl && this.runCardEl.isConnected) {
                this.chatHistory.updateRunStatus(this.runCardEl, this.stallText(info));
            }
            if (info.first) {
                // 语义 3/验收④: stall alerts carry panel + conversation name
                // so concurrent runs are distinguishable from across the room.
                // One channel, chosen by policy: Notice when the human is in
                // Obsidian, OS notification when away — the old code fired BOTH
                // (double alert for the same stuck tool).
                this.notifyUser('stall', 'SmartPi 工具疑似卡死', this.stallText(info));
            }
        });

        // Extension UI bridge (view-level, survives runs): widgets render as
        // key-managed cards in the chat, setStatus as the persistent status
        // strip, set_editor_text pre-fills the prompt input. This is the RPC
        // host contract — any pi extension works in Obsidian unmodified.
        this.llmService.setWidgetHandler((key, lines) => {
            // final-summary is REPLACED by the inline Briefer in SmartPi
            // (probe-final-summary-suppression.md). The extension still runs
            // in the agent process — this only stops the duplicate card.
            if (key === 'final-summary') return;
            this.chatHistory.upsertExtWidget(key, lines);
        });
        this.llmService.setStatusHandler((key, text) => {
            // 状态行带面板标识（[pN]）：并发时扩展 setStatus 要能一眼归因。
            this.inputArea.setExtStatus(key, text === null ? null : `${this.statusTag()} ${text}`);
        });
        this.llmService.setEditorTextHandler((text) => {
            this.inputArea.setPromptValue(text);
            this.inputArea.focus();
        });

        this.setupEventHandlers();
    }

    private setupEventHandlers() {
        this.inputArea.onSendMessage = async () => {
            await this.sendMessage();
        };

        // Alt+Enter quick-path: send as 排队 (follow-up) regardless of mode
        this.inputArea.onSendAsQueue = async () => {
            await this.sendMessage(true);
        };

        this.inputArea.onCancelRequest = () => {
            this.cancelCurrentRequest();
        };

        this.inputArea.onNewSession = () => {
            this.startNewSession();
        };

        this.inputArea.onToggleHistory = () => {
            this.conversationPanel.toggle();
        };

        this.inputArea.onToggleVerbosity = () => {
            this.toggleDisplayMode();
        };
        this.inputArea.setVerbosity(this.displayMode() === 'verbose');

        // Copy / insert / prepend / append action buttons dispatched by ChatHistory
        this.chatHistory.container.addEventListener('llm-action', (event: CustomEvent) => {
            const { action, content } = event.detail;
            this.handleChatAction(action, content);
        });
    }

    private displayMode(): 'concise' | 'verbose' {
        return this.plugin.settings.uiPrefs.chatDisplayMode || 'concise';
    }

    /**
     * Toggle concise/verbose. Applies to the NEXT run (the current card keeps
     * whatever it was rendering); decision-point interaction cards show in
     * both modes.
     */
    private toggleDisplayMode(): void {
        const prefs = this.plugin.settings.uiPrefs;
        prefs.chatDisplayMode = prefs.chatDisplayMode === 'verbose' ? 'concise' : 'verbose';
        void this.plugin.saveSettings();
        this.inputArea.setVerbosity(prefs.chatDisplayMode === 'verbose');
        new Notice(prefs.chatDisplayMode === 'verbose'
            ? '👁 详细模式：显示每步工具与流式输出'
            : '😌 简洁模式：只显示最终结果');
    }

/**
 * Re-render the tail of a conversation from its session jsonl, so opening
 * the panel (or switching conversations) never lands on a lying "blank =
 * new chat" state. Purely presentational (read-only replay): the agent's own
 * context is untouched, the conversation continues regardless.
 *
 * Scope: the last `maxRounds` USER rounds plus everything after them — enough
 * to recognize where you were without parsing a 5MB transcript. Tool-call
 * turns render as compact tool lines above the assistant text. An incomplete
 * last round (user message with no reply yet) is shown as-is. Best-effort:
 * any parse/IO failure just leaves the panel empty.
 */
private replaySessionFile(file: string | null, maxRounds = 20): void {
    if (!file) { this.chatHistory.showEmptyState(); void this.loadBrieferForConversation(); return; }
    try {
        const raw = fs.readFileSync(file, 'utf-8');
        type Turn = { role: 'user' | 'assistant'; text: string; tools: string[]; images: string[]; ts: number; id?: string };
        const turns: Turn[] = [];
        for (const line of raw.split('\n')) {
            if (!line) continue;
            let e: any;
            try { e = JSON.parse(line); } catch { continue; }
            if (e?.type !== 'message' || !e.message?.role) continue;
            const m = e.message;
            const blocks: any[] = Array.isArray(m.content) ? m.content : [];
            const text = blocks
                .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
                .map((b: any) => b.text)
                .join('\n')
                .trim();
            const tools = blocks
                .filter((b: any) => b?.type === 'toolCall')
                .map((b: any) => String(b.name || 'tool'));
            // Pasted screenshots land in the user message as [text?, image] —
            // replay them as thumbnails (pure extraction, malformed blocks skip).
            const images = extractImagesFromContent(blocks);
            if (m.role === 'user') {
                // tool-result-only user entries carry neither prose nor images
                if (!text && images.length === 0) continue;
                turns.push({ role: 'user', text, tools: [], images, ts: m.timestamp ?? 0 });
            } else if (m.role === 'assistant') {
                if (!text && tools.length === 0) continue;
                turns.push({
                    role: 'assistant',
                    text,
                    tools,
                    images: [],
                    ts: m.timestamp ?? 0,
                    id: typeof e.id === 'string' ? e.id : undefined,
                });
            }
        }

        // Keep the last maxRounds user rounds (assistant turns in between ride along).
        let userCount = 0, cut = 0;
        for (let i = turns.length - 1; i >= 0; i--) {
            if (turns[i].role === 'user') {
                userCount++;
                if (userCount >= maxRounds) { cut = i; break; }
            }
        }
        const kept = turns.slice(cut);
        if (kept.length === 0) { this.chatHistory.showEmptyState(); return; }

        this.chatHistory.addRestoredDivider(file);
        const showTools = this.displayMode() === 'verbose';
        for (const t of kept) {
            if (t.role === 'user') {
                // The jsonl stores the canned agent prompt for image-only sends,
                // and pi appends resize/conversion hints to it. Strip both
                // before deciding whether this was an image-only message —
                // otherwise every retina screenshot replays a technical hint.
                const replayText = stripImageHints(t.text);
                const imageOnly = t.images.length > 0
                    && (!replayText || replayText === defaultImagePrompt(''));
                this.chatHistory.addMessage({
                    id: `replay-user-${t.ts}`,
                    type: 'user',
                    // Image-only messages used to disappear here; now they say
                    // what they were instead of being skipped.
                    content: imageOnly
                        ? defaultImageDisplay('', t.images.length)
                        : (replayText || defaultImageDisplay('', t.images.length)),
                    timestamp: new Date(t.ts || Date.now()),
                    images: t.images.length > 0 ? t.images : undefined,
                });
            } else {
                this.chatHistory.addMessageSilent({
                    id: `replay-asst-${t.ts}`,
                    type: 'assistant',
                    content: t.text || `（${t.tools.length} 次工具调用）`,
                    timestamp: new Date(t.ts || Date.now()),
                });
                this.chatHistory.addReplayedAssistantTurn(
                    t.text,
                    showTools ? t.tools : [],
                    new Date(t.ts || Date.now()),
                    t.id,
                );
            }
        }
        // UI-only cards ride on top of the replayed assistant anchors.
        void this.loadBrieferForConversation();
    } catch {
        // degrade silently: empty panel is the pre-feature behavior
        this.chatHistory.showEmptyState();
        void this.loadBrieferForConversation();
    }
}

// ---------------------------------------------------------------------------
// Conversations (session list / switching / rename / pin / delete)
// ---------------------------------------------------------------------------

private vaultPath(): string {
    const adapter: any = this.app.vault.adapter;
    return adapter?.basePath ?? '';
}

private backend(): AgentBackend {
    return this.plugin.settings.piModeConfig.agentBackend || 'pi';
}

/** `provider/model` as configured - named by model-unavailable errors so the
 *  user knows WHICH knobs to turn (command palette 「切换模型…」 or the
 *  provider's credentials) instead of reading a bare 401/429. */
private modelLabel(): string {
    const cfg = this.plugin.settings.piModeConfig;
    return `${cfg.provider}/${cfg.model}`;
}

private buildConversationEntries(): SessionEntry[] {
    return SessionIndex.listSessions(
        this.plugin.settings.piModeConfig,
        this.vaultPath(),
        this.plugin.sessionStore.conversationMeta()
    );
}

/**
 * Session id used for highlighting: this panel's live agent binding, else
 * (restored panel only) the persisted last-active. The fallback is gated on
 * panelRestored because lastActive is a GLOBAL pointer — an unbound second
 * panel must not highlight (or act as) the first panel's conversation.
 */
private activeSessionIdForHighlight(): string | null {
    return this.llmService.getActiveSessionId()
        ?? (this.panelRestored ? this.plugin.sessionStore.getLastActive(this.backend()) : null);
}

/**
 * Human-distinguishable conversation name for notifications (语义 3): custom
 * title → auto title (first user message) → short session id → 「新对话」.
 */
private conversationLabel(): string {
    return this.labelForSession(this.llmService.getActiveSessionId());
}

/** Label for any session id (same precedence as conversationLabel). */
private labelForSession(id: string | null): string {
    if (!id) return '新对话';
    const custom = this.plugin.sessionStore.getMeta(id).title?.trim();
    if (custom) return custom;
    const entry = this.buildConversationEntries().find((e) => e.sessionId === id);
    if (entry && entry.hasUserMessage && entry.title && entry.title !== '未命名对话') {
        return entry.title;
    }
    // Short id fallback — strip the plugin-side 'obsidian-' prefix so two
    // fresh panels never share a visible prefix.
    const short = id.replace(/^obsidian-/, '').slice(-8);
    return short || id.slice(0, 8);
}

/**
 * Attribution prefix for run-scoped alerts: `[p2]「会话名」`. Built from the
 * label captured when the run started (activeRunLabel), so per-minute stall
 * refresh ticks never re-scan session heads.
 */
private runAttribution(): string {
    return `${this.statusTag()}「${this.activeRunLabel}」`;
}

/**
 * Stall warning text with attribution (语义 ④: stall 通知含会话名).
 */
private stallText(info: StallWarningInfo): string {
    return `${this.runAttribution()} ${info.message}`;
}

/**
 * Persisted artifact paths for a conversation, minus the ones no longer in
 * the vault — a deleted output simply drops its row (never a dead link).
 */
private existingSessionArtifacts(sessionId: string | null): string[] {
    if (!sessionId) return [];
    return (this.plugin.sessionStore.getMeta(sessionId).artifacts ?? [])
        .filter((p) => this.app.vault.getAbstractFileByPath(p) !== null);
}

/**
 * Repaint the session output bar for `sessionId` (null = hidden). Paths that
 * left the vault are dropped by existingSessionArtifacts, so a deleted output
 * never leaves a dead row. The bar lives OUTSIDE the chat scroller — nothing
 * else repaints it — so every session change calls this explicitly.
 */
private refreshSessionArtifactsBar(sessionId: string | null): void {
    this.chatHistory.renderSessionArtifactsBar(
        this.sessionArtifactsBarEl,
        this.existingSessionArtifacts(sessionId),
        (p) => this.openNoteInWorkspace(p));
}

/** Command entry: Obsidian quick-switcher grammar over conversation titles. */
public openConversationPicker(): void {
    const entries = this.buildConversationEntries();
    if (entries.length === 0) {
        new Notice('还没有历史对话');
        return;
    }
    new ConversationPickerModal(this.app, entries, (entry) => this.openConversation(entry)).open();
}

/**
 * Command entry: fuzzy picker over the agent's own commands (get_commands
 * RPC - extension commands, prompt templates, skill commands). Choosing
 * one pre-fills "/<name> " in the input so the user can add arguments (or
 * just hit Enter): pi dispatches slash prompts itself, so no extra
 * protocol is needed on our side.
 */
public async openCommandPicker(): Promise<void> {
    // Prime daemon cold start can take minutes on first spawn - tell the
    // user why the palette action seems unresponsive instead of silence.
    const connecting = new Notice('正在连接 agent…', 0);
    let commands: import('../core/types').AgentCommand[];
    try {
        commands = await this.llmService.getAgentCommands();
    } finally {
        connecting.hide();
    }
    if (commands.length === 0) {
        new Notice('Agent 命令不可用（agent 未启动或无已注册命令）');
        return;
    }
    new CommandPickerModal(this.app, commands, (cmd) => {
        this.inputArea.setPromptValue(`/${cmd.name} `);
        this.inputArea.focus();
    }).open();
}

/**
 * Model switcher over the agent's live catalog (set_model RPC - no
 * respawn, effective on the next turn). Reasoning models get a thinking-tier
 * follow-up; non-reasoning ones skip it. Busy-guarded: mid-run switches
 * would make the run's provider state ambiguous.
 *
 * Persistence differs by backend: pi re-reads provider/model from its spawn
 * args, so the choice survives a respawn; prime ignores those flags and its
 * daemon reverts to its own model on respawn (the switch is live-only). The
 * choice is persisted either way — for pi it is the mechanism, for prime it
 * keeps the picker's "current" marker honest about what the user asked for.
 */
public async openModelPicker(): Promise<void> {
    if (this.llmService.isBusy()) {
        new Notice('Agent 正在处理，完成后再切换模型');
        return;
    }
    // Both backends share ~/.pi/agent/models.json (prime via symlink,
    // verified 2026-08-19: get_available_models/set_model/set_thinking_level
    // all succeed under prime) — no backend-specific gating needed.
    const connecting = new Notice('正在连接 agent…', 0);
    let models: AgentModelInfo[];
    try {
        models = await this.llmService.getAvailableModels();
    } catch (e) {
        connecting.hide();
        // Reaching here means spawn/RPC failed, not that the catalog is
        // empty — say which, with the actionable guidance.
        new Notice(`SmartPi ${this.statusTag()} 获取模型列表失败：` + friendlyAgentError(e, this.backend(), this.modelLabel()));
        return;
    }
    connecting.hide();
    if (models.length === 0) {
        new Notice('模型目录为空（agent 已启动但未注册任何 provider，请检查 models.json）');
        return;
    }
    const cfg = this.plugin.settings.piModeConfig;
    new ModelPickerModal(this.app, models, cfg.provider, cfg.model, async (m) => {
        try {
            await this.llmService.setAgentModel(m.provider, m.id);
            cfg.provider = m.provider;
            cfg.model = m.id;
            await this.plugin.saveSettings();
            noticeModelSwitched(m);
            if (this.backend() === 'prime') {
                new Notice('注意：prime 的模型切换只对当前进程有效，重启 agent 后会回到 daemon 自己的模型');
            }
            this.offerThinkingLevel(m);
        } catch (e) {
            new Notice('切换模型失败：' + friendlyAgentError(e, this.backend(), this.modelLabel()));
        }
    }).open();
}

/** After switching to a reasoning model, offer its thinking tiers. */
private offerThinkingLevel(m: AgentModelInfo): void {
    if (!m.reasoning) return;
    this.llmService.getThinkingLevels().then((levels) => {
        const choices = levels.filter((l) => l !== 'off');
        if (choices.length === 0) return;
        new ThinkingLevelPickerModal(this.app, levels, async (level) => {
            try {
                await this.llmService.setAgentThinkingLevel(level);
                new Notice(`思考强度已设为 ${level}`);
            } catch (e) {
                new Notice('设置思考强度失败：' + friendlyAgentError(e, this.backend(), this.modelLabel()));
            }
        }).open();
    }).catch(() => { /* tiers unavailable - skip silently */ });
}

/**
 * Continue another conversation: rebind the agent (switch_session RPC on a
 * live idle process, flags for the next spawn otherwise), point the UI at
 * it and replay its tail. Blocked while a run is in flight — a run belongs
 * to the conversation it started in.
 */
private async openConversation(entry: SessionEntry): Promise<void> {
    if (this.llmService.isBusy()) {
        new Notice('Agent 正在处理当前对话，完成后再切换');
        return;
    }
    if (entry.sessionId === this.activeSessionIdForHighlight()) {
        this.conversationPanel.hide();
        return;
    }
    try {
        await this.llmService.switchToSession(entry.sessionId, entry.file);
        await this.plugin.sessionStore.setLastActive(this.backend(), entry.sessionId);
        this.invalidateRun();
        this.chatHistory.clear();
        // The bar is NOT inside the scroller, so clear() above cannot have
        // removed it: this explicit repaint is the only thing that keeps the
        // previous conversation's list from lingering. The id is the same
        // canonical jsonl id the capture side writes with
        // (SessionEntry.sessionId ≡ activeSessionIdForHighlight — the list
        // highlight compares them).
        this.replaySessionFile(entry.file);
        this.refreshSessionArtifactsBar(entry.sessionId);
        this.refreshTabTitle();
        this.conversationPanel.hide();
        new Notice(`已切换对话：${entry.title}`);
    } catch (e) {
        new Notice('切换对话失败：' + friendlyAgentError(e, this.backend(), this.modelLabel()));
    }
}

private renameConversation(entry: SessionEntry): void {
    new RenameConversationModal(this.app, entry.title, async (title) => {
        await this.plugin.sessionStore.setTitle(entry.sessionId, title);
        this.conversationPanel.refresh();
    }).open();
}

private async togglePinConversation(entry: SessionEntry): Promise<void> {
    await this.plugin.sessionStore.togglePin(entry.sessionId);
    this.conversationPanel.refresh();
}

private deleteConversation(entry: SessionEntry): void {
    const isActive = entry.sessionId === this.activeSessionIdForHighlight();
    if (isActive && this.llmService.isBusy()) {
        new Notice('Agent 正在处理这个对话，完成后再删除');
        return;
    }
    new DeleteConversationModal(this.app, entry, isActive, async () => {
        try {
            SessionIndex.moveToTrash(entry.file);
            await this.plugin.sessionStore.removeMeta(entry.sessionId);
            if (isActive) {
                await this.llmService.forgetActiveSession();
                await this.plugin.sessionStore.setLastActive(this.backend(), null);
                this.invalidateRun();
                this.chatHistory.clear();
                this.refreshSessionArtifactsBar(null);
            }
            this.conversationPanel.refresh();
            new Notice('已删除对话（文件移入 .trash，可手动恢复）');
        } catch (e) {
            new Notice('删除失败：' + (e instanceof Error ? e.message : String(e)));
        }
    }).open();
}

    private async sendMessage(quickQueue = false) {
        // One pre-send at a time: the gate/mention reads are async and the
        // composer is not cleared until startNewRun() runs. A duplicate
        // Enter during a prime cold start used to send the same message twice.
        if (this.sending) return;
        this.sending = true;
        try {
            const prompt = this.inputArea.getPromptValue().trim();
            const images = this.inputArea.getImages();
            // Image-only messages are legitimate (the whole point of paste): the
            // agent gets a canned "look at the screenshot" prompt, the bubble a
            // 📷 marker. Neither text nor image → nothing to send.
            if (!prompt && images.length === 0) return;
            if (images.length > 0 && !(await this.imagesAllowedByModel(images))) {
                // Blocked: the text AND the thumbnails stay in the input so the
                // user can switch models and send again (no run was created).
                return;
            }
            const agentPrompt = prompt || defaultImagePrompt(prompt);

            // @note → reference card (identity + metadata + summary), @note:full →
            // explicit full body, @clipboard → full clipboard. Read sources only
            // when the prompt actually mentions them; expansion is pure logic in
            // src/core/noteContext.ts (offline-tested).
            let note: NoteSource | null = null;
            let clipboard: string | null = null;
            if (hasNoteMention(agentPrompt)) {
                note = await this.readActiveNoteSource();
                if (!note) {
                    new Notice('No active markdown note for @note');
                    return;
                }
            }
            if (hasClipboardMention(agentPrompt)) {
                clipboard = await this.readClipboard();
                if (clipboard === null) return; // readClipboard already reported why
            }
            const { agentText, displayText } = resolveMentions(agentPrompt, { note, clipboard });
            // Image-only message: the canned agent prompt must not leak into the
            // bubble — it says 📷 截图 instead (displayText there IS the canned
            // prompt, since resolveMentions ran on agentPrompt).
            const bubbleText = prompt ? displayText : defaultImageDisplay('', images.length);

            // startNewRun/enqueueMessage clear the composer synchronously before
            // their first await, so the latch can be released as soon as they
            // are invoked. Not awaiting keeps the composer usable for a
            // steer/follow-up while the run streams (the pre-existing contract).
            if (this.llmService.isBusy()) {
                // Agent running: deliver per the picker (⚡插话 / 📌排队)
                const behavior = quickQueue ? 'followUp' : this.inputArea.getMode();
                void this.enqueueMessage(agentText, bubbleText, behavior, images);
            } else {
                void this.startNewRun(agentText, bubbleText, images);
            }
        } finally {
            this.sending = false;
        }
    }

    /**
     * Model capability gate for images (user decision 2026-11-21: never hand
     * a picture to a model that will silently drop it).
     *
     * Only `get_available_models().input` is consulted — prime's get_state
     * model omits `input`, so gating on it would reject every image there.
     * 'unknown' (catalog miss / query failure) lets the send through; the
     * backend is the final judge and a refusal is translated in agentErrors.
     * Logs carry model ids only — never base64 or data URLs.
     */
    private async imagesAllowedByModel(images: ImageAttachment[]): Promise<boolean> {
        if (images.length === 0) return true;
        let support: { verdict: 'allow' | 'block' | 'unknown'; provider: string; id: string };
        try {
            // Live identity + catalog input. Using the configured model here
            // would be wrong under prime: its daemon can revert to a different
            // model on respawn while our settings still name the old one.
            support = await this.llmService.getLiveModelImageSupport();
        } catch (e) {
            console.warn('SmartPi image gate: capability lookup failed; sending anyway', e);
            return true;
        }
        if (support.verdict === 'block') {
            new Notice(
                `当前模型 ${support.provider}/${support.id} 不支持图片输入，图片没有发出。` +
                '请用命令面板的「切换模型…」换一个支持图片的模型（列表里标「图片」的），再发送。'
            );
            return false;
        }
        if (support.verdict === 'unknown') {
            console.warn(`SmartPi image gate: model catalog has no input info for ${support.provider}/${support.id}; sending anyway (backend is the final judge)`);
        }
        return true;
    }

    /**
     * Queue a message into the running agent - ⚡插话 (steer: delivered after
     * the current tool batch, corrects course) or 📌排队 (follow-up: delivered
     * when the agent finishes). Renders a marked user bubble only; the agent's
     * streamed reply and tool trace keep flowing into the run's original card
     * via the first prompt's callbacks (PiAgentService keeps the run's
     * callbacks tied to the first request, so a queued message never
     * overwrites them).
     */
    private async enqueueMessage(prompt: string, displayText: string, behavior: 'steer' | 'followUp',
        images: ImageAttachment[] = []) {
        // pi's steer/follow_up refuse slash extension commands (they cannot
        // be queued - protocol); catch that BEFORE painting a queued bubble
        // so the user is not told "已排队" for a message that gets dropped.
        if (prompt.startsWith('/')) {
            new Notice('扩展命令不能排队，请在 agent 空闲时发送');
            return;
        }
        const marker = behavior === 'followUp' ? '📌 排队' : '⚡ 插话';
        this.chatHistory.addMessage({
            id: `user-${Date.now()}`,
            type: 'user',
            // Bubble shows what the USER typed (📄 title / 📋 clipboard),
            // the agent still receives the expanded text.
            content: `${marker}：${displayText}`,
            timestamp: new Date(),
            images: images.length > 0 ? images.map((img) => toDataUrl(img)) : undefined,
        });
        this.inputArea.setPromptValue('');
        // Queued-message images are consumed by this send (the attachments
        // are now on the wire, and the bubble keeps its own data URLs).
        if (images.length > 0) this.inputArea.clearImages();
        // Wording follows the RPC contract (prime docs/rpc.md:55): a steer is
        // delivered after the CURRENT TOOL BATCH finishes — it rewrites the
        // plan, it does NOT interrupt a running tool (the 2026-09-02 incident:
        // "将打断当前动作" promised a stop that never comes during a stuck tool).
        new Notice(behavior === 'followUp'
            ? '📌 已排队，Pi 完成当前任务后会执行'
            : '⚡ 已插话，将在当前工具批次结束后送达');

        // The queued message belongs to the same turn's brief delta.
        this.briefCapture?.addUserMessage(prompt);
        this.llmService.sendRequest({
            prompt,
            streamingBehavior: behavior,
            images: images.length > 0 ? toRpcImages(images) : undefined,
            // Stream/tool callbacks are intentionally omitted: the run's
            // callbacks belong to the first prompt and stay attached to it.
            // Dialog/notify still forwarded in case the queued message is the
            // one that triggers a decision point mid-run.
            onDialogRequest: async (req) => this.handleDialogRequest(req),
            onNotify: (req) => this.handleNotify(req),
        }).catch((e) => {
            // A queued message CAN fail on its own (process death, queue
            // refusal) - surface it instead of silently dropping the text
            // the user already saw painted as queued.
            new Notice('排队消息发送失败：' + friendlyAgentError(e, this.backend(), this.modelLabel()));
        });
    }

    /** Shared retry path: refuses mid-run, then re-sends with the original
     *  attachment set (images are memory-only — a retry without them would
     *  send the canned "look at the screenshot" prompt with no picture). */
    private async retryRun(prompt: string, displayText?: string, images?: ImageAttachment[]): Promise<void> {
        if (this.llmService.isBusy()) {
            new Notice('Agent 正在处理，完成后再重试');
            return;
        }
        // Same gate as a fresh send: switching to a text-only model and then
        // pressing ↻ on an image run must not bypass the "never silently drop
        // the picture" rule.
        if (images && images.length > 0 && !(await this.imagesAllowedByModel(images))) return;
        await this.startNewRun(prompt, displayText, images);
    }

    private async startNewRun(prompt: string, displayText: string = prompt,
        images: ImageAttachment[] = []) {
        let streamingEl: HTMLElement | null = null;
        // Deliverable C: vault listeners for the live output list, torn down
        // in `finally` so collection never outlives the run (增量、非轮询).
        let stopArtifactCollector: { dispose: () => void; finalFiles: () => string[]; displayFiles: () => RunArtifactResult } | null = null;
        // Cross-talk fence (multi-panel): the paths THIS run's own tools named
        // (write/edit path, bash command, ipython source). Published by
        // reference so sibling panels can fence them out of their own windows,
        // and grown by onToolStart below.
        const ownedPaths = new Set<string>();
        // Own this run: late callbacks from a superseded run (clear/switch/new
        // session raced a stream event) compare against activeRunId and drop.
        const runId = ++this.runSeq;
        this.activeRunId = runId;
        // Briefer: one capture per run. The run-local id keys the capture until
        // the durable assistant message id is read from the session JSONL at
        // settle (RPC carries no message id; replay anchors use the JSONL id).
        const brieferEnabled = this.plugin.settings.briefer.enabled;
        const briefMessageId = `m${runId}-${Date.now()}`;
        const briefConversationId = this.llmService.getActiveSessionId();
        const briefCapture = brieferEnabled
            ? new TurnCapture({
                conversationId: briefConversationId,
                messageId: briefMessageId,
                userText: prompt,
                backend: this.backend(),
                model: this.modelLabel(),
            })
            : null;
        this.briefCapture = briefCapture;
        this.briefDurableMessageId = null;
        if (briefCapture && briefConversationId) {
            this.brieferRunActive = true;
            this.plugin.brieferBridge.beginTurn(briefConversationId);
            this.renderBrieferCards();
        }
        let briefFinalText = '';
        let briefError: string | null = null;
        // Snapshot the conversation name for this run's alerts (completion /
        // stall / decision point) — 语义 3: notifications from parallel panels
        // must be tellable apart, even after this panel's tab is closed.
        this.activeRunLabel = this.conversationLabel();
        this.cachedLabel = this.activeRunLabel;
        // Task-board bookkeeping: a new run owns a fresh live slate. (The
        // previous run's lastFinishedAt stays until this one lands, but
        // buildTaskRows never reads it while busy.)
        this.runStartedAt = Date.now();
        this.currentToolLabel = null;
        this.runArtifactCount = 0;
        const isCurrent = () => this.activeRunId === runId && !!streamingEl?.isConnected;
        try {
            this.currentAbortController = new AbortController();
            this.setLoading(true);

            // User message (display only — the agent receives `prompt`)
            this.chatHistory.addMessage({
                id: `user-${Date.now()}`,
                type: 'user',
                content: displayText,
                timestamp: new Date(),
                images: images.length > 0 ? images.map((img) => toDataUrl(img)) : undefined,
            });
            // Clear the input immediately so the user sees the send took effect
            // and can type a follow-up (steer/followUp) while the run streams.
            // The gate already ran, so these images are on their way out; the
            // bubble holds its own copy for display/replay.
            this.inputArea.setPromptValue('');
            if (images.length > 0) this.inputArea.clearImages();

            // Streaming assistant card (chat style: no mode badge)
            streamingEl = this.chatHistory.addProgressMessage('', 'chat', briefMessageId);
            this.runCardEl = streamingEl;
            stopArtifactCollector = this.startRunArtifactCollector(streamingEl, isCurrent, ownedPaths);
            let accumulated = '';
            // Concise mode: process output collapses to ONE status line
            // (tool progress / "generating"), only the final result renders.
            // The full trace keeps flowing into dataset.rawContent-free path
            // in verbose. Interaction cards are NOT affected - decision
            // points stay visible in both modes.
            const concise = this.displayMode() === 'concise';
            let streamedOnce = false;
            let toolCount = 0;
            // Verbose trace: the start line computed the label from args; the
            // end line only carries toolCallId, so pair via this map (the
            // reason tool_execution_end needed toolCallId threaded through).
            const toolLabels = new Map<string, string>();
            // Raw args per tool-call id: onToolEnd pairs them with the result to
            // reconstruct full paths from "dir in args + basenames in result"
            // (the shape that carries SUBAGENT products — 2026-09-14).
            const toolArgsById = new Map<string, unknown>();
            if (concise) {
                // Immediate liveness cue: the card never renders as an empty
                // shell while waiting for the first token or tool call.
                // "正在连接 agent…" covers the cold-start window (spawn +
                // daemon rehydration) before the run's first event lands.
                // The label is a live state, not a snapshot: prime's cold
                // start can take minutes, and a frozen "正在连接 agent…" for
                // the whole run is the very opacity this is meant to fix.
                const up = this.llmService.isAgentUp();
                this.chatHistory.updateRunStatus(streamingEl, `${this.statusTag()} ${up ? '正在思考…' : '正在连接 agent…'}`);
                if (!up) {
                    this.connectingPoll = window.setInterval(() => {
                        if (runId !== this.activeRunId) { this.stopConnectingPoll(); return; }
                        if (!this.llmService.isAgentUp()) return;
                        this.stopConnectingPoll();
                        // Only if no run event has taken over the line yet.
                        if (!streamedOnce && toolCount === 0 && streamingEl?.isConnected) {
                            this.chatHistory.updateRunStatus(streamingEl, `${this.statusTag()} 正在思考…`);
                        }
                    }, 500);
                }
            }

            const request: LLMRequest = {
                prompt,
                images: images.length > 0 ? toRpcImages(images) : undefined,
                signal: this.currentAbortController.signal,
                onStreamChunk: (chunk: string) => {
                    if (!isCurrent()) return;
                    accumulated += chunk;
                    this.stopConnectingPoll();
                    // The model is talking again: the tool line (and any stall
                    // escalation) is no longer the freshest signal.
                    this.stopToolTicker();
                    this.stallActive = false;
                    if (concise) {
                        if (!streamedOnce) {
                            streamedOnce = true;
                            this.chatHistory.updateRunStatus(streamingEl!, `${this.statusTag()} ✍ 正在生成回复…`);
                        }
                    } else {
                        this.chatHistory.appendToProgressMessage(streamingEl!, chunk);
                    }
                },
                onToolStart: (toolName: string, toolCallId: string, args: unknown) => {
                    if (briefCapture && this.briefCapture === briefCapture) briefCapture.onToolStart(toolName, toolCallId);
                    if (!isCurrent()) return;
                    this.stopConnectingPoll();
                    // args arrive raw from the RPC payload; ALL display
                    // shaping happens in toolPresentation.ts.
                    const label = toolLabel(toolName, args);
                    this.currentToolLabel = label;
                    // Ownership bookkeeping (display shaping stays in
                    // toolPresentation): remember every path this run mentions.
                    for (const p of extractTouchedPaths(toolName, args, this.vaultPath())) ownedPaths.add(p);
                    if (toolCallId) toolArgsById.set(toolCallId, args);
                    if (concise) {
                        toolCount++;
                        this.startToolTicker(streamingEl!, runId, label);
                        this.chatHistory.updateRunStatus(streamingEl!, `${this.statusTag()} ⚙ ${label} · 第 ${toolCount} 步…`);
                    } else {
                        if (toolCallId) toolLabels.set(toolCallId, label);
                        this.chatHistory.appendToolCall(streamingEl!, label, false);
                    }
                },
                onToolEnd: (toolName: string, isError: boolean, result?: string, toolCallId?: string) => {
                    if (briefCapture && this.briefCapture === briefCapture) {
                        briefCapture.onToolEnd(toolName, isError, result, toolCallId);
                    }
                    // A superseded run must not stop the newer run's ticker.
                    if (this.activeRunId === runId) {
                        this.stopToolTicker();
                        this.stallActive = false;
                    }
                    // Naming evidence #2/#3 (both from MY OWN tool results, so
                    // they are evidence about my run, not about the vault):
                    // write confirmations ("written <path> 6791") and product
                    // manifests ("<path> 24893 bytes", "file: <path>",
                    // "SOURCE-VERIFY <path> …"). The manifests are what carry
                    // SUBAGENT products — their tallies arrive via the parent's
                    // aggregation output, never via the children's own traffic
                    // (2026-09-14 incident: the fence was blind to exactly this).
                    for (const p of extractWriteConfirmations(result, this.vaultPath())) ownedPaths.add(p);
                    for (const p of extractProductManifests(result, this.vaultPath())) ownedPaths.add(p);
                    // Evidence #4: THIS call's args named a directory and its own
                    // result listed bare basenames → the pair reconstructs the
                    // full paths (the fan-out / ls -l shape).
                    const callArgs = toolCallId ? toolArgsById.get(toolCallId) : undefined;
                    if (callArgs !== undefined) {
                        for (const p of extractPairedClaims(callArgs, result, this.vaultPath())) ownedPaths.add(p);
                        if (toolCallId) toolArgsById.delete(toolCallId);
                    }
                    if (!isCurrent()) return;
                    if (!concise) {
                        const label = (toolCallId && toolLabels.get(toolCallId)) || toolLabel(toolName, undefined);
                        if (toolCallId) toolLabels.delete(toolCallId);
                        this.chatHistory.appendToolCall(streamingEl!, label, isError, result);
                    }
                },
                onDialogRequest: async (req) => this.handleDialogRequest(req),
                onNotify: (req) => this.handleNotify(req),
                // Completion notification is NOT fired from onSettled: the
                // settle event arrives while the run card is still being
                // finalized (and final-summary's widget is set by then), so a
                // notify here claims "finished" while the UI still shows
                // "working". Both backends notify after finalizeRunCard below
                // (2026-08-18: moved out of the extension for the same reason —
                // extension hooks run BEFORE agent_settled reaches the client).
            };

            const response = await this.llmService.sendRequest(request);
            if (response.error) {
                throw new Error(response.error);
            }

            // Concise: the agent's own final text is the result (accumulated
            // would also carry prime's intermediate internal-run texts).
            // Verbose: keep continuity with what streamed.
            let finalText = concise
                ? (response.result || accumulated)
                : (accumulated || response.result);
            // Briefer gets the REAL agent text only — never the UI placeholder
            // ("本轮未启动 agent 任务" is not an assistant message).
            briefFinalText = response.result || accumulated;
            // Durable-source last resort: Prime's per-internal-run agent_end can
            // leave the event-derived result empty while the reply was already
            // persisted to the session JSONL (P4: the jsonl is the source of
            // truth). Adopt only an assistant message written by THIS run, so
            // an older turn's reply is never recycled into an empty one.
            if (!finalText) {
                const durable = await this.readDurableAssistantTextSince(this.runStartedAt);
                if (durable) {
                    finalText = durable;
                    briefFinalText = briefFinalText || durable;
                }
            }
            if (!finalText) finalText = this.emptyOutputText(response);

            // Finalize the streaming card: markdown via Obsidian's renderer,
            // tool-trace lines preserved above the final text, action buttons.
            await this.chatHistory.finalizeRunCard(streamingEl, finalText);
            this.chatHistory.addActionButtonsToMessage(streamingEl, finalText);
            // Writing-flow recoverability: one-click resend of the same prompt.
            this.chatHistory.addRetryButton(streamingEl, prompt, '↻ 重新生成',
                images.length > 0
                    ? () => this.retryRun(prompt, displayText, images)
                    : undefined);

            // Completion notification, AFTER the UI is truly done: the run card
            // is finalized and any extension widget (final-summary's card) has
            // been set. Notifying earlier (onSettled / extension hook) claimed
            // "finished" while the UI still showed "working" (2026-08-18).
            // 语义 3/④: the name makes parallel panels tellable apart — and
            // fires even when this panel's tab was closed mid-run (run code
            // keeps executing detached; only the process gets reaped at idle).
            // Fresh label here (not activeRunLabel): for the FIRST run of a
            // conversation the auto title only exists now.
            this.cachedLabel = this.conversationLabel();
            // Policy-routed (2026-12-07 fix 2): when a Briefer is being
            // generated for this run, DEFER the completion ping until summary
            // + diagram + decision are all ready. `none` (human on the panel)
            // never notifies at all. Runs with no Briefer work (disabled /
            // empty output) keep the old immediate path — there is nothing to
            // wait for.
            const completionTitle = 'SmartPi';
            const completionBody = `${this.statusTag()}「${this.cachedLabel}」 Agent finished — ready for review`;
            if (briefCapture && briefFinalText) {
                this.deferCompletionNotification(Date.now(), completionTitle, completionBody);
            } else {
                this.notifyUser('completion', completionTitle, completionBody);
            }

            // Run completed in this conversation → persist it as the one the
            // user is in (restart resume + list highlighting).
            const activeId = this.llmService.getActiveSessionId();
            if (activeId) {
                await this.plugin.sessionStore.setLastActive(this.backend(), activeId);
            }
        } catch (error) {
            // Finalize the streaming card so it doesn't stay in the
            // spinning "running" state after a failure or cancel.
            // Skip card mutation for a superseded run (clear/switch since):
            // the element is detached or rebound, painting on it is a ghost.
            const cardLive = !!streamingEl?.isConnected && this.activeRunId === runId;
            if (streamingEl && cardLive) {
                streamingEl.removeClass('llm-progress-message');
                const textEl = streamingEl.querySelector('.llm-progress-text');
                if (textEl) {
                    // The transient liveness line dies with the run. Leaving it
                    // up showed "正在思考…" beside a retry button and NO error
                    // at all — a 401/429 in concise mode read as a hang
                    // (2026-09-11: three provider failures, zero text).
                    textEl.querySelector('.llm-run-status-line')?.remove();
                    const failure = `⚠️ ${error.name === 'AbortError'
                        ? 'Request cancelled'
                        : 'Request failed: ' + friendlyAgentError(error, this.backend(), this.modelLabel())}`;
                    if (textEl.textContent) {
                        textEl.createDiv({ text: failure });
                    } else {
                        textEl.setText(failure);
                    }
                }
                streamingEl.addClass('llm-progress-complete');
                // Non-cancel failures are one-click recoverable (long writing
                // outputs must not require retyping). Cancel needs no retry.
                if (error.name !== 'AbortError') {
                    this.chatHistory.addRetryButton(streamingEl, prompt, '↻ 重试',
                        images.length > 0
                            ? () => this.retryRun(prompt, displayText, images)
                            : undefined);
                }
            }
            briefError = error.name === 'AbortError'
                ? 'Request cancelled'
                : friendlyAgentError(error, this.backend(), this.modelLabel());
            if (error.name === 'AbortError') {
                this.inputArea.showCancelled();
                new Notice('Request cancelled');
            } else {
                console.error(`SmartPi ${this.statusTag()} request failed:`, error);
                // failure = blocking kind: never silent. Notice while the
                // human is in Obsidian, OS notification when they looked away.
                this.notifyUser('failure', `SmartPi ${this.statusTag()} request failed`,
                    friendlyAgentError(error, this.backend(), this.modelLabel()));
            }
        } finally {
            // Stop collecting the moment this run is done/cancelled/superseded;
            // the artifact block already painted on the card stays there
            // (finalizeRunCard preserves it — closing evidence).
            if (stopArtifactCollector) {
                const artifacts = stopArtifactCollector.finalFiles();
                this.runArtifactCount = artifacts.length;
                // The live list was painted by the last vault event, which may
                // predate the sibling run's claims (multi-panel fence lands on
                // the NEXT pass). Repaint once with the final list so the card
                // shows exactly what gets persisted.
                if (streamingEl?.isConnected) {
                    const shown = stopArtifactCollector.displayFiles();
                    this.chatHistory.updateRunArtifacts(streamingEl, shown.files, shown.overflow,
                        (p) => this.openNoteInWorkspace(p));
                }
                stopArtifactCollector.dispose();
                stopArtifactCollector = null;
                // Persist for replay. This `finally` is the ONLY teardown of
                // the collector and every exit lands here — success, failure
                // and AbortError cancellation alike — so no extra hook is
                // needed for the cancel path. The id is
                // activeSessionIdForHighlight(): the live agent's canonical
                // session id (fallback: persisted last-active).
                const sessionId = this.activeSessionIdForHighlight();
                if (sessionId) {
                    // Awaited (not fire-and-forget): the session bar is
                    // repainted right after and must already include THIS
                    // run's output — a racing write would leave a stale count
                    // until the next reopen. Failure is swallowed into a log
                    // line on purpose: this is a `finally` block, so a throw
                    // here would mask the run's own error AND skip the
                    // teardown below it.
                    try {
                        await this.plugin.sessionStore.addSessionArtifacts(sessionId, artifacts);
                    } catch (e) {
                        console.error('SmartPi: failed to persist session artifacts', e);
                    }
                    this.refreshSessionArtifactsBar(sessionId);
                }
            }
            // Briefer: close the capture exactly once (this finally is the
            // single teardown for success/failure/cancel). Fire-and-forget —
            // a failed brief must never delay or mask the run's own teardown.
            if (this.briefCapture === briefCapture) this.briefCapture = null;
            if (briefCapture) {
                const activeConversationId = this.llmService.getActiveSessionId();
                // Durable id first (session JSONL): it is the anchor replay
                // uses. If it never appears, the run-local id still renders
                // the card (bottom-anchored fallback), it just won't restore.
                const durableId = await this.resolveDurableAssistantMessageId();
                if (durableId) {
                    this.briefDurableMessageId = durableId;
                    if (streamingEl) streamingEl.dataset.messageId = durableId;
                }
                const briefDelta = briefCapture.finish(
                    briefFinalText,
                    briefError,
                    activeConversationId,
                    durableId,
                );
                if (briefDelta) {
                    void this.plugin.brieferBridge.handleTurn(briefDelta);
                    // Deferred completion ping (fix 2): now it has a durable
                    // message id to match the card against. Every later
                    // Briefer state update re-evaluates the gate.
                    this.attachPendingCompletion(briefDelta.lastMessageId);
                } else if (this.pendingCompletion) {
                    // No card will appear → nothing to wait for.
                    this.flushPendingCompletionImmediately();
                }
            } else {
                // Briefer disabled: no new card; existing ones stay read-only.
                this.brieferRunActive = false;
                this.renderBrieferCards();
                if (this.pendingCompletion) this.flushPendingCompletionImmediately();
            }
            this.stopConnectingPoll();
            this.currentAbortController = undefined;
            this.setLoading(false);
            // Task-board收口: this `finally` is the ONE teardown shared by
            // success, failure and AbortError — so the finish stamp is written
            // exactly once here (the three paths cannot disagree). Live-only
            // fields are cleared under run ownership: a superseded run must
            // never wipe the newer run's clock/tool.
            this.lastFinishedAt = Date.now();
            // Only the owning run drops the reference: a newer run (or an
            // invalidated view after clear/switch) must keep its own card.
            this.stopToolTicker();
            this.stallActive = false;
            if (this.activeRunId === runId) {
                this.activeRunId = 0;
                this.runCardEl = null;
                this.runStartedAt = null;
                this.currentToolLabel = null;
                this.pendingDialogSince = null;
                this.decisionEscalated = false;
            }
            // 语义 3 tail: if this panel's tab was closed while the run was in
            // flight, the run just landed (resolve OR reject — this finally is
            // the single teardown) so the registry entry can go with it. The
            // process itself was already disposed by PiAgentService.setIdle.
            this.plugin.reapDetachedPanel(this.panelId);
            // The first user message is what names a fresh conversation, so
            // this is where a brand-new panel's tab label becomes meaningful.
            this.refreshTabTitle();
        }
    }

    /**
     * Deliverable C: real-time output collection for THIS run's card.
     * Obsidian-native vault create/modify events (P2: native first) are
     * attached only for the run's lifetime — no polling loops, no vault
     * scans. Every .md touch becomes an {path, mtimeMs} sample;
     * filterRunArtifacts (pure, tested offline) decides what counts as
     * this run's output. Returns { dispose, finalFiles }; startNewRun calls
     * both in `finally`, so a cancelled/superseded run stops collecting
     * instantly AND its final list still reaches SessionStore.
     */
    private startRunArtifactCollector(
        streamingEl: HTMLElement,
        isCurrent: () => boolean,
        ownedPaths: Set<string>,
    ): { dispose: () => void; finalFiles: () => string[]; displayFiles: () => RunArtifactResult } {
        const runStartMs = Date.now();
        // Vault events are GLOBAL: with two runs live, my window also contains
        // the other panel's writes, so the window rule alone made both cards
        // (and both persisted conversation records) claim the same file
        // (2026-09-11 user report). While another run is live, require the path
        // to be one THIS run's tools named; a lone run keeps the old rule, so
        // nothing is lost when tool args are opaque.
        // The ONE rule (design decision 2026-09-14): a file is this run's
        // output only if this run named it. No windows, no cross-panel fence —
        // vault events carry no owner, and every inference beyond naming has
        // produced either misses or fabricated paths.
        const collect = (cap?: number) => filterRunArtifacts({
            changes,
            runStartMs,
            ...(cap !== undefined ? { cap } : {}),
            ...(ownedPaths.size > 0 ? { claimedPaths: [...ownedPaths] } : {}),
        });
        const changes: ArtifactChange[] = [];
        // `created` must survive into the change record: shared roots (the
        // vault root) only accept files this run created, so a create and a
        // modify are NOT interchangeable there.
        const handler = (file: TAbstractFile, created: boolean): void => {
            // Folder events fire too; only markdown files can be artifacts.
            if (!(file instanceof TFile)) return;
            if (!file.path.toLowerCase().endsWith('.md')) return;
            // No provenance probe here any more (2026-09-13): the vault root is
            // admitted by NAMING (ArtifactRoot.claimedOnly), which does not
            // depend on the pipeline stamping `conversation_id` — it often does
            // not (`daily-digest-*.md`, and any note whose CID lookup failed).
            changes.push({ path: file.path, mtimeMs: file.stat.mtime, created }); // Obsidian reports mtime in ms
            if (!isCurrent()) return;
            const { files, overflow } = collect();
            // Reuse the existing opener — no bespoke workspace logic here.
            this.chatHistory.updateRunArtifacts(streamingEl, files, overflow,
                (p) => this.openNoteInWorkspace(p));
        };
        const refs = [
            this.app.vault.on('create', (f: TAbstractFile) => handler(f, true)),
            this.app.vault.on('modify', (f: TAbstractFile) => handler(f, false)),
        ];
        return {
            dispose: () => {
                for (const ref of refs) this.app.vault.offref(ref);
            },
            // Same filterRunArtifacts rules as the live card — only the cap
            // widens to the store's (the card's display cap stays a display
            // detail), so what gets persisted is exactly what the rules allow.
            finalFiles: () => collect(ARTIFACT_STORE_CAP).files,
            // The card's own final shape (display cap + "+N"): repainted at
            // teardown so the card and the persisted list can never disagree.
            displayFiles: () => collect(),
        };
    }

private async handleDialogRequest(req: any): Promise<any> {
        // 语义 ④: decision-point alerts name the conversation too — with two
        // panels running, "needs you" without a name is a coin flip.
        this.notifyUser('decision', 'SmartPi needs you',
            `${this.runAttribution()} ${req.method}: ${req.title || 'decision required'}`);
        const since = Date.now();
        this.pendingDialogSince = since;
        this.decisionEscalated = false;
        const watch = this.startDecisionWatch(since);
        const { promise } = this.chatHistory.addInteractionCard(req);

        // Panel closed while the card is up → the promise must settle or the
        // run awaits forever. The cancel resolves with the protocol shape the
        // service already understands ({cancelled:true}); it is only ever
        // triggered from onClose, never by a timer — this policy does not
        // answer (or cancel) for the user on its own.
        let cancel = (_response: unknown): void => { /* replaced below */ };
        const cancelled = new Promise<any>((resolve) => {
            cancel = () => resolve({ cancelled: true });
        });
        this.pendingDialogCancels.add(cancel);
        try {
            return await Promise.race([promise, cancelled]);
        } finally {
            window.clearInterval(watch);
            this.pendingDialogCancels.delete(cancel);
            this.pendingDialogSince = null;
            this.decisionEscalated = false;
        }
    }

    /**
     * 30s tick that re-pings an unanswered decision card ONCE after
     * DECISION_ESCALATE_MS, and only when the human is demonstrably not on
     * this panel (shouldEscalateDecision). Never auto-answers, never cancels.
     */
    private startDecisionWatch(since: number): number {
        return window.setInterval(() => {
            if (!shouldEscalateDecision({
                pendingMs: Date.now() - since,
                ...this.notifyContext(),
                alreadyEscalated: this.decisionEscalated,
            })) return;
            this.decisionEscalated = true;
            this.notifyUser('decision', 'SmartPi 还在等你',
                `${this.runAttribution()} 决策卡已等待超过 ${Math.round(DECISION_ESCALATE_MS / 60000)} 分钟`);
        }, DECISION_WATCH_INTERVAL_MS);
    }

    /** Settle every waiting dialog as cancelled — only the panel-closed path. */
    private cancelPendingDialogs(): void {
        const cancels = [...this.pendingDialogCancels];
        this.pendingDialogCancels.clear();
        for (const cancel of cancels) cancel({ cancelled: true });
    }

    private handleNotify(req: any): void {
        // open_note: mobile payload → open the note in the workspace instead of notifying.
        const openPayload = this.parseOpenNotePayload(req.message);
        if (openPayload) {
            this.openNoteInWorkspace(openPayload.path);
            return;
        }
        // Pi extension fire-and-forget notify (ctx.ui.notify). Not one of the
        // four typed kinds — the extension decides what it is, the host only
        // delivers it with the legacy focus rule (Notice when in Obsidian).
        const title = req.title || 'SmartPi';
        const body = req.message || '';
        if (document.hasFocus()) {
            new Notice(`${title}: ${body}`);
            return;
        }
        this.sendOsNotification(title, body);
    }

    private handleChatAction(action: string, content: string) {
        switch (action) {
            case 'insert':
                this.insertAtCursor(content);
                break;
            case 'prepend':
                this.prependToCurrentNote(content);
                break;
            case 'append':
                this.appendToCurrentNote(content);
                break;
        }
    }

    /**
     * Insert at the cursor of the ACTIVE note. The chat dock usually holds
     * focus when these buttons are clicked, so "most recent leaf" cannot be
     * trusted (it would be the chat itself) — resolve the note first, then
     * any existing editor for it, opening one only if needed.
     */
    public async insertAtCursor(text: string): Promise<boolean> {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
            new Notice('No active note found.');
            return false;
        }

        let view: MarkdownView | null = null;
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            if (leaf.view instanceof MarkdownView && leaf.view.file === file) {
                view = leaf.view;
                break;
            }
        }
        if (!view) {
            const leaf = this.app.workspace.getLeaf(false);
            await leaf.openFile(file);
            if (leaf.view instanceof MarkdownView) {
                view = leaf.view;
            }
        }
        if (!view) {
            new Notice('Failed to open a markdown view.');
            return false;
        }

        const editor = view.editor;
        editor.replaceRange(text, editor.getCursor());
        new Notice('已插入到光标位置');
        return true;
    }

    public async prependToCurrentNote(text: string): Promise<boolean> {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile) {
            const currentContent = await this.app.vault.read(activeFile);
            await this.app.vault.modify(activeFile, text + '\n\n' + currentContent);
            new Notice('已插入到笔记顶部');
            return true;
        }
        new Notice('No active note to prepend to');
        return false;
    }

    public async appendToCurrentNote(text: string): Promise<boolean> {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile) {
            await this.app.vault.append(activeFile, '\n\n' + text);
            new Notice('已插入到笔记结尾');
            return true;
        }
        new Notice('No active note to append to');
        return false;
    }

    private setLoading(loading: boolean) {
        this.requestState.isLoading = loading;
        this.inputArea.setLoading(loading);
    }

    /**
     * The three facts the notification policy needs about THIS panel.
     * - `panelVisible` is a real DOM check: a visible sidebar tab is not
     *   necessarily the active leaf, so activeLeaf must not stand in for it.
     * - `docHasFocus` answers "is the human in Obsidian at all".
     */
    private notifyContext(): NotifyContext {
        return {
            docHasFocus: document.hasFocus(),
            panelVisible: this.containerEl.getClientRects().length > 0,
            panelActive: this.app.workspace.activeLeaf === this.leaf,
        };
    }

    /**
     * Typed, panel-scoped notification (2026-11-03 policy, see
     * notificationPolicy.ts). `none` is silent on purpose; `notice` keeps the
     * alert inside Obsidian; `os` summons the human. All four call sites
     * (completion / decision / stall / failure) go through here so the
     * "how loud" decision has exactly one owner.
     */
    private notifyUser(kind: NotifyKind, title: string, body: string): void {
        this.emitNotification(decideNotify(kind, this.notifyContext()), title, body);
    }

    /** One place that actually paints a channel already chosen by policy. */
    private emitNotification(channel: 'none' | 'notice' | 'os', title: string, body: string): void {
        if (channel === 'none') return;
        if (channel === 'notice') {
            new Notice(`${title}: ${body}`);
            return;
        }
        this.sendOsNotification(title, body);
    }

    // ------------------------------------------------------------------
    // Completion notification gated on Briefer readiness (fix 2, policy B)
    // ------------------------------------------------------------------

    /**
     * Called from the run's success path instead of notifying immediately.
     * The durable message id is resolved in `finally`, so it is attached there.
     */
    private deferCompletionNotification(settleAt: number, title: string, body: string): void {
        this.pendingCompletion = {
            messageId: null,
            conversationId: this.getActiveConversationId(),
            settleAt,
            title,
            body,
        };
        if (this.completionSafetyTimer !== null) window.clearTimeout(this.completionSafetyTimer);
        // The gate itself also times out; this timer just guarantees someone
        // evaluates at that moment even when no Briefer state ever arrives
        // (e.g. the panel was closed while the generator was still running).
        this.completionSafetyTimer = window.setTimeout(() => {
            this.completionSafetyTimer = null;
            this.evaluatePendingCompletion();
        }, LIMITS.briefReadyTimeoutMs + 50);
    }

    /** Attach the durable id once it is known (run `finally`). */
    private attachPendingCompletion(messageId: string | null): void {
        if (!this.pendingCompletion) return;
        if (messageId) {
            this.pendingCompletion.messageId = messageId;
            // The state may already be in hand (fast/fake runner).
            this.evaluatePendingCompletion();
        } else {
            this.flushPendingCompletionImmediately();
        }
    }

    /**
     * Re-evaluate the deferred completion notification against the freshest
     * focus context and card readiness. Called on every Briefer state update
     * and by the safety timer.
     */
    private evaluatePendingCompletion(): void {
        const pending = this.pendingCompletion;
        if (!pending || !pending.messageId) return;
        const conversationId = pending.conversationId;
        // Only trust the in-memory state when it is still the run's own
        // conversation; after a switch, progress comes from the timeout.
        const card = this.brieferState
            && this.brieferState.conversationId === conversationId
            ? findCard(this.brieferState.cards, pending.messageId)
            : null;
        const ready = computeBriefReadyState(card);
        const result = this.completionGate.evaluate({
            messageId: pending.messageId,
            settleAt: pending.settleAt,
            ready,
            ctx: this.notifyContext(),
            now: Date.now(),
        });
        if (result.action === 'wait' || result.action === 'already-notified') return;

        this.pendingCompletion = null;
        if (this.completionSafetyTimer !== null) {
            window.clearTimeout(this.completionSafetyTimer);
            this.completionSafetyTimer = null;
        }
        if (result.action === 'notify') {
            this.emitNotification(result.channel, pending.title, pending.body);
        }
        this.recordBriefTiming(conversationId, pending.messageId, pending.settleAt, ready, result);
    }

    /** No Briefer work in flight → original immediate notification path. */
    private flushPendingCompletionImmediately(): void {
        const pending = this.pendingCompletion;
        if (!pending) return;
        const channel = decideNotify('completion', this.notifyContext());
        this.emitNotification(channel, pending.title, pending.body);
        this.pendingCompletion = null;
        if (this.completionSafetyTimer !== null) {
            window.clearTimeout(this.completionSafetyTimer);
            this.completionSafetyTimer = null;
        }
    }

    /**
     * Diagnostic timeline (`<vault>/.smartpi/briefer/<cid>.jsonl`, type
     * `timing`) — the e2e timings.md is built from it. UI-only, never enters
     * the agent session.
     */
    private recordBriefTiming(
        conversationId: string | null,
        messageId: string,
        settleAt: number,
        ready: ReturnType<typeof computeBriefReadyState>,
        result: { action: string; channel: string; notificationAt: number | null; reason: string },
    ): void {
        if (!conversationId) return;
        const record = {
            type: 'timing',
            at: new Date().toISOString(),
            messageId,
            focusState: this.notifyContext(),
            settleAt,
            summaryAt: ready.summaryReadyAt,
            diagramAt: ready.diagramReadyAt,
            decisionAt: ready.decisionReadyAt,
            readyAt: ready.readyAt,
            notificationAt: result.notificationAt,
            action: result.action,
            channel: result.channel,
            reason: result.reason,
        };
        try {
            void this.plugin.brieferBridge.recordTiming(conversationId, record);
        } catch (error) {
            console.error('SmartPi briefer: timing record failed', error);
        }
        console.info('[SmartPi briefer] completion timing', JSON.stringify(record));
    }

    /**
     * OS-level notification that lands back on the panel that RAISED it.
     *
     * Uses window.require("electron").remote.Notification — Obsidian runs
     * nodeIntegration:true + contextIsolation:false for plugins and polyfills
     * `electron.remote` itself (verified working on 1.12/1.13).
     *
     * Click → revealPanelById(target): the old single activation entry focused
     * whichever panel happened to be active at click time (the 2026-11-03 bug
     * this card fixes). The target carries the panel id plus the session it was
     * bound to at notify time, so a closed panel can be reopened onto the same
     * conversation. Falls back to an in-app Notice when electron is missing.
     */
    private sendOsNotification(title: string, body: string): void {
        const target = {
            panelId: this.panelId,
            sessionId: this.llmService.getActiveSessionId(),
            sessionFile: this.llmService.getActiveSessionFile(),
        };
        try {
            const w: any = window;
            const Notification = w.require?.('electron')?.remote?.Notification;
            if (Notification) {
                const n = new Notification({ title, body, timeoutType: 'default' });
                // Keep a live reference: a GC'd Electron notification never
                // fires its click handler.
                liveNotifications.add(n);
                n.on('click', () => {
                    liveNotifications.delete(n);
                    void this.plugin.revealPanelById(target);
                });
                n.on('close', () => { liveNotifications.delete(n); });
                n.show();
                return;
            }
        } catch {
            // fall through to Notice
        }
        new Notice(`${title}: ${body}`);
    }

    private cancelCurrentRequest() {
        if (this.currentAbortController) {
            this.currentAbortController.abort();
        }
    }

    /**
     * Human-triggered session reset ("纯被动工具": state changes are always
     * explicit user actions, never automatic). Opens directly with NO
     * confirmation: the conversation list (and the jsonl on disk) keeps every
     * old conversation one click away, and per-conversation "存档为笔记" in
     * the panel preserves transcripts that matter — matching the mainstream
     * ChatGPT-style "new conversation" behavior (2026-08-19 user feedback).
     */
    public async startNewSession(): Promise<void> {
        if (this.llmService.isBusy()) {
            new Notice('Agent is running — stop it before starting a new session.');
            return;
        }
        // isBusy() only covers runs. Without the confirmation modal the ＋ acts
        // instantly and can block for minutes on a prime cold start, so a
        // second click would run a concurrent reset whose ensureProcess kills
        // the spawn the first one is still awaiting.
        if (this.newSessionInFlight) {
            new Notice('正在开始新对话…');
            return;
        }
        this.newSessionInFlight = true;
        this.inputArea.setNewSessionEnabled(false);
        const connecting = new Notice('正在连接 agent…', 0);
        try {
            await this.llmService.resetConversation();
            // A brand-new conversation: clear the persisted pointer (its
            // id is only learned after the first prompt).
            await this.plugin.sessionStore.setLastActive(this.backend(), null);
            this.invalidateRun();
            this.chatHistory.clear();
            this.chatHistory.showEmptyState();
            this.refreshSessionArtifactsBar(null);
            this.refreshTabTitle();
            this.conversationPanel.refresh();
            new Notice('🧹 新对话已开始（旧对话保留在对话列表）');
        } catch (e) {
            new Notice(`SmartPi ${this.statusTag()} 新对话启动失败：` + friendlyAgentError(e, this.backend(), this.modelLabel()));
        } finally {
            connecting.hide();
            this.newSessionInFlight = false;
            this.inputArea.setNewSessionEnabled(true);
        }
    }

    /**
     * Archive a conversation from the panel into the vault as a markdown
     * note (full transcript, not just the replayed tail). Best-effort:
     * failures degrade to a Notice.
     */
    private async archiveConversation(entry: SessionEntry): Promise<void> {
        try {
            const md = sessionToMarkdown(entry.file, entry.title);
            if (!md) {
                new Notice('该对话没有可存档的内容');
                return;
            }
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const safeTitle = (entry.title || 'chat').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
            const path = `.pi-sessions/archives/${safeTitle}-${stamp}.md`;
            await this.app.vault.create(path, md).catch(async () => {
                // Folder missing → create then retry once
                await this.app.vault.createFolder('.pi-sessions/archives').catch(() => {});
                await this.app.vault.create(path, md);
            });
            new Notice(`已存档为笔记：${path}`);
        } catch (e) {
            new Notice('存档失败：' + (e instanceof Error ? e.message : String(e)));
        }
    }

    /**
     * Parse an open_note notification payload sent by the Pi extension
     * (format: "open_note:" + JSON.stringify({ path })).
     */
    private parseOpenNotePayload(message?: string): { path: string } | null {
        if (!message || !message.startsWith('open_note:')) return null;
        try {
            return JSON.parse(message.slice('open_note:'.length));
        } catch {
            return null;
        }
    }

    /**
     * Open a vault-relative note path in the workspace. Falls back to a
     * Notice when the note doesn't exist.
     */
    private openNoteInWorkspace(notePath: string): void {
        const file = this.app.vault.getAbstractFileByPath(notePath);
        if (!file) {
            new Notice(`Note not found: ${notePath}`);
            return;
        }
        this.app.workspace.openLinkText(notePath, '');
    }

    /**
     * Source for `@note` / `@note:full`.
     *
     * Prefers the ACTIVE MarkdownView's editor buffer over `vault.read` when
     * the view is showing the active file — unsaved edits are then visible.
     * Frontmatter comes from the metadata cache (the same source Obsidian's
     * properties pane uses). Returns null for non-markdown / no active file;
     * the caller decides how to tell the user.
     */
    private async readActiveNoteSource(): Promise<NoteSource | null> {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile || activeFile.extension !== 'md') return null;
        try {
            const view = this.app.workspace.getActiveViewOfType(MarkdownView);
            const content = view && view.file === activeFile
                ? view.editor.getValue()
                : await this.app.vault.read(activeFile);
            const frontmatter = this.app.metadataCache.getFileCache(activeFile)?.frontmatter ?? {};
            return {
                path: activeFile.path,
                basename: activeFile.basename,
                content,
                frontmatter,
                mtime: activeFile.stat?.mtime,
            };
        } catch (error) {
            console.error('Failed to read active note:', error);
            return null;
        }
    }

    private async readClipboard(): Promise<string | null> {
        try {
            const text = await navigator.clipboard.readText();
            if (!text) {
                throw new Error('Clipboard is empty');
            }
            return text;
        } catch (error) {
            console.error('Failed to read clipboard:', error);
            new Notice('Failed to read clipboard. Please check clipboard permissions.');
            return null;
        }
    }
}

/** "ipython ×12、read ×2" — counts by name, in first-use order. */
function summarizeToolCalls(names: string[]): string {
    const counts = new Map<string, number>();
    for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
    return [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join('、');
}

/**
 * Render a session jsonl as a markdown transcript note (FULL history, unlike
 * the replayed UI tail). Tool calls collapse to quote lines above the reply.
 * Empty string when the file has no user/assistant turns worth keeping.
 * Best-effort: any parse/IO failure degrades to empty.
 */
function sessionToMarkdown(file: string, title: string): string {
    type Turn = { role: 'user' | 'assistant'; text: string; tools: string[] };
    const turns: Turn[] = [];
    try {
        const raw = fs.readFileSync(file, 'utf-8');
        for (const line of raw.split('\n')) {
            if (!line) continue;
            let e: any;
            try { e = JSON.parse(line); } catch { continue; }
            if (e?.type !== 'message' || !e.message?.role) continue;
            const m = e.message;
            const blocks: any[] = Array.isArray(m.content) ? m.content : [];
            const text = blocks
                .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
                .map((b: any) => b.text)
                .join('\n')
                .trim();
            const tools = blocks
                .filter((b: any) => b?.type === 'toolCall')
                .map((b: any) => String(b.name || 'tool'));
            if (m.role === 'user') {
                // tool-result-only user entries carry no prose — skip them
                if (!text) continue;
                turns.push({ role: 'user', text, tools: [] });
            } else if (m.role === 'assistant') {
                if (!text && tools.length === 0) continue;
                // One logical agent turn spans many assistant messages (each
                // tool call is its own message). Emitting a section per
                // message produced ~160 "## Agent" headings for 33 user turns
                // on a real prime session, most containing only a tool line —
                // so fold a contiguous run into a single section.
                const last = turns[turns.length - 1];
                if (last && last.role === 'assistant') {
                    last.tools.push(...tools);
                    if (text) last.text = last.text ? `${last.text}\n\n${text}` : text;
                } else {
                    turns.push({ role: 'assistant', text, tools });
                }
            }
        }
    } catch {
        return '';
    }
    if (turns.length === 0) return '';

    const lines: string[] = [`# ${title || '对话存档'}`, `> 由 SmartPi 存档于 ${new Date().toLocaleString()}`, ''];
    for (const t of turns) {
        if (t.role === 'user') {
            lines.push('## 用户', '', t.text, '');
        } else {
            lines.push('## Agent', '');
            if (t.tools.length > 0) {
                lines.push(`> 工具调用：${summarizeToolCalls(t.tools)}`, '');
            }
            if (t.text) lines.push(t.text, '');
        }
    }
    return lines.join('\n');
}
