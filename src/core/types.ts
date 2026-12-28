// Shared settings and messages for the Pi and Prime backends.

import { DEFAULT_BRIEFER_SETTINGS } from '../briefer/core/settings';
import type { BrieferSettings } from '../briefer/core/types';

export type AgentBackend = 'pi' | 'prime';

export interface PiModeConfig {
    enabled: boolean;                      // Enable/disable the Pi agent
    agentBackend: AgentBackend;            // Agent CLI to spawn: 'pi' (default) or 'prime' (experimental)
    piPath: string;                        // Path to pi binary (default "pi", auto-resolved)
    provider: string;                      // LLM provider for Pi (e.g., "omniroute")
    model: string;                         // Model ID for Pi (provider-specific format)
    sessionDir: string;                    // Session storage dir (default "<vault>/.pi-sessions")
    extensionsDir: string;                 // Explicit extension override (-e); empty = rely on vault project-scope discovery (.pi/extensions/)
    autoApproveProjectTrust: boolean;      // Auto-approve project trust for .pi/ resources
    maxSessionAgeHours: number;            // Max hours to keep a Pi session alive (default 24)
    attachCurrentNote: boolean;            // Explicitly attach open note (+selection) as context (default false)
    /** Seconds a tool may run with zero events before the stall warning fires
     *  (default 300, 0 = never). Advisory only — SmartPi never auto-aborts. */
    stallWarnSeconds: number;
}

/** UI metadata for one conversation, keyed by session id (SessionStore). */
export interface ConversationMeta {
    /** Custom title; overrides the auto-derived first-user-message title. */
    title?: string;
    pinned?: boolean;
    /**
     * Markdown files this conversation produced (vault-relative paths, oldest
     * write first, capped). Captured from vault events at run end — the live
     * list is transient, so this store copy is all a replayed conversation has.
     * Same contract as title/pinned: regenerable UI metadata, never gates access.
     */
    artifacts?: string[];
}

/**
 * Conversation-list state persisted in data.json next to piModeConfig.
 * Pure UI metadata — regenerable from the jsonl files themselves (titles fall
 * back to the first user message), so it never gates access to a session.
 */
export interface ConversationsData {
    meta: Record<string, ConversationMeta>;
    /** Last conversation the user was in, per backend (restart resume). */
    lastActive: Partial<Record<AgentBackend, string>>;
}

/** How much of the agent's process the chat shows while a run is active. */
export type ChatDisplayMode = 'concise' | 'verbose';

/** UI preferences (global — deliberately not per-backend). */
export interface UiPrefs {
    /**
     * concise (default): one muted status line while running, final result
     * only — the note-tool framing. verbose: streamed text + tool trace.
     * Decision-point interaction cards show in BOTH modes.
     */
    chatDisplayMode: ChatDisplayMode;
    /**
     * Relative chat font scale (0.85 - 1.50, default 1). Base sizes follow
     * Obsidian's own font settings; this only nudges the chat relative to
     * them. Injected as --llm-font-scale on the view root.
     */
    chatFontScale: number;
}

export interface LLMPluginSettings {
    piModeConfig: PiModeConfig;
    conversations: ConversationsData;
    uiPrefs: UiPrefs;
    /** Inline Briefer (UI-only per-turn cards) — four user-facing fields. */
    briefer: BrieferSettings;
    /**
     * Pre-authorize Obsidian's Mermaid rendering for THIS vault (Briefer
     * diagrams). Materialized as app.saveLocalStorage('mermaid-vault-trust');
     * vault-scoped by Obsidian, never global. Only changed on explicit opt-in.
     */
    brieferMermaidTrust: boolean;
}

export const DEFAULT_SETTINGS: LLMPluginSettings = {
    piModeConfig: {
        enabled: true,
        agentBackend: 'pi',
        piPath: 'pi',
        provider: 'zai',
        model: 'glm-5.3-flash',
        sessionDir: '',
        extensionsDir: '',
        autoApproveProjectTrust: false,
        maxSessionAgeHours: 24,
        attachCurrentNote: false,
        stallWarnSeconds: 300
    },
    conversations: {
        meta: {},
        lastActive: {}
    },
    uiPrefs: {
        chatDisplayMode: 'concise',
        chatFontScale: 1
    },
    // A second model may receive user text and deliverables. Require opt-in.
    briefer: { ...DEFAULT_BRIEFER_SETTINGS, enabled: false },
    brieferMermaidTrust: false
};

/**
 * One conversation (= one session jsonl) as shown in the conversation list.
 * `sessionId` is the canonical id from the jsonl header line — NOT the prime
 * filename (prime filenames are their own UUIDs that differ from the header).
 */
export interface SessionEntry {
    sessionId: string;
    /** Absolute path of the session jsonl. */
    file: string;
    fileName: string;
    mtimeMs: number;
    size: number;
    /** Auto-derived title: first user message, whitespace-collapsed, truncated. */
    autoTitle: string;
    /** False for spawn-artifact stubs (no user message in the scanned head). */
    hasUserMessage: boolean;
    /** Effective display title (custom store title overrides autoTitle). */
    title: string;
    pinned: boolean;
}

export interface ChatMessage {
    id: string;
    type: 'user' | 'assistant';
    content: string;
    timestamp: Date;
    images?: string[];
    // Optional validation metadata rendered by ChatHistory (unused by Pi, kept
    // so the shared ChatHistory component compiles unchanged).
    validationApplied?: boolean;
    validationResult?: {
        hadErrors?: boolean;
        codeBlocks?: Array<{
            code_type: string;
            was_fixed: boolean;
        }>;
        validationTime?: number;
    };
}

/**
 * One inline image on the RPC wire (pi/prime `images` field). Exactly the
 * three keys the protocol accepts — UI-only metadata (name/size) must never
 * reach the agent (see src/core/imageInput.ts toRpcImages).
 */
export interface RpcImage {
    type: 'image';
    /** base64 WITHOUT the `data:<mime>;base64,` prefix. */
    data: string;
    mimeType: string;
}

export interface LLMRequest {
    prompt: string;
    signal?: AbortSignal;
    /** Inline images attached to THIS message (prompt/steer/follow_up). */
    images?: RpcImage[];
    /**
     * How to deliver this message when the agent is already running:
     * - 'steer': queue for delivery after the current tool batch, before the next LLM call
     *           (interrupts the agent's remaining tool plan).
     * - 'followUp': queue for delivery when the agent finishes all work.
     */
    streamingBehavior?: 'steer' | 'followUp';
    onStreamChunk?: (chunk: string) => void;
    /**
     * Tool lifecycle, fed straight from the agent's RPC payload
     * (tool_execution_start / tool_execution_end). `args` is the RAW tool
     * argument object (shape varies by tool and backend — e.g. prime's
     * ipython carries Python source); the UI layer is solely responsible
     * for turning it into user-facing text (see toolPresentation.ts).
     */
    onToolStart?: (toolName: string, toolCallId: string, args: unknown) => void;
    onToolEnd?: (toolName: string, isError: boolean, result?: string, toolCallId?: string) => void;
    onDialogRequest?: (request: ExtensionUIDialogRequest) => Promise<ExtensionUIDialogResponse>;
    /** Pi extension fire-and-forget notify (ctx.ui.notify) → surface as OS notification / Notice. */
    onNotify?: (request: ExtensionUIDialogRequest) => void;
    onSettled?: () => void;
}

/**
 * A command exposed by the agent over get_commands RPC (pi's RpcSlashCommand):
 * extension-registered commands, prompt templates and skill commands alike.
 * Invocable by sending "/<name> <args>" as a normal prompt - pi dispatches
 * extension commands itself and expands templates/skills into a run.
 */
export interface AgentCommand {
    /** Command name WITHOUT the leading slash. */
    name: string;
    description?: string;
    /** What kind of command this is. */
    source: 'extension' | 'prompt' | 'skill';
}

/** One model in the agent's live catalog (get_available_models RPC). */
export interface AgentModelInfo {
    provider: string;
    id: string;
    /** Human-readable display name, when the agent reports one. */
    name?: string;
    contextWindow?: number;
    /** True when the model supports thinking/effort tiers. */
    reasoning?: boolean;
    /**
     * Modalities the model accepts (pi's `input`, e.g. ['text','image']).
     * The ONLY reliable capability source: prime's get_state model omits it.
     */
    input?: string[];
}

/** Image-capability verdict for the model the agent is CURRENTLY running. */
export interface ImageSupportInfo {
    verdict: 'allow' | 'block' | 'unknown';
    /** Live model identity from get_state (fallback: configured model). */
    provider: string;
    id: string;
}

/**
 * Thinking/effort tiers the CURRENT model accepts (get_available_thinking_levels).
 * Mirrors pi's EXTENDED_THINKING_LEVELS verbatim — do NOT trim this list: oc
 * free tier exposes up to xhigh, built-in deepseek exposes max. Filtering here
 * was a bug (2026-08-18): max/xhigh were dropped, so deepseek showed no max.
 */
export type AgentThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Mirror of Pi's pending steer/follow-up queues (driven by queue_update events). */
export interface QueueState {
    steering: string[];
    followUp: string[];
}

/**
 * One tool-stall tick delivered to the view's stall handler (StallWatcher).
 * first=true is the single per-stuck-tool warning (Notice + OS notification);
 * later ticks only refresh the elapsed-minutes status line.
 */
export interface StallWarningInfo {
    toolName: string;
    elapsedMs: number;
    first: boolean;
    /** Messages held behind the stuck tool (get_state sessionActions.queuedCount, mirrored-queue fallback, null when unknown). */
    queuedCount: number | null;
    /** Ready-to-render Chinese warning text (includes the tool name). */
    message: string;
}

export interface ExtensionUIDialogRequest {
    id: string;
    method: 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'setStatus' | 'setWidget' | 'setTitle' | 'set_editor_text';
    title?: string;
    message?: string;
    options?: string[];
    placeholder?: string;
    prefill?: string;
    text?: string;
    notifyType?: 'info' | 'warning' | 'error';
    statusKey?: string;
    statusText?: string;
    widgetKey?: string;
    widgetLines?: string[];
}

export interface ExtensionUIDialogResponse {
    value?: string;
    confirmed?: boolean;
    cancelled?: boolean;
}

export interface LLMResponse {
    result: string;
    conversationId?: string;
    error?: string;
    /**
     * Why `result` is empty. Two very different situations used to render as
     * the same `_(no response)_` placeholder (2026-09-12):
     * - 'no-run': the prompt was handled without starting an agent run
     *   (extension command). Empty is CORRECT — the command's effect was its
     *   output; the UI stays quiet.
     * - 'no-text': a run happened but produced no text (the documented
     *   occasional empty model reply). That is a FAILURE and must say so.
     */
    emptyReason?: 'no-run' | 'no-text';
}

export interface RequestState {
    isLoading: boolean;
    error: string | null;
    lastRequest: Date | null;
}
