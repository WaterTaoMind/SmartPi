/**
 * Briefer core types — host-agnostic by contract.
 *
 * This directory must never import "obsidian" and must never touch DOM APIs.
 * Everything here is plain TypeScript + node builtins, so the same engine can
 * back other hosts.
 *
 * 2026-12-07 (inline card): the persisted unit is now a per-turn card. The
 * old single-brief state stays readable (history.migrateState) but new writes
 * only use the card list.
 */

/** Bump when the persisted shape / prompt contract changes in a breaking way. */
export const BRIEF_VERSION = 2;

/** Hard caps from the task card. Character counts are Unicode code points. */
export const LIMITS = {
    summaryMax: 160,
    summaryMinSentences: 2,
    summaryMaxSentences: 4,
    diagramMaxNodes: 12,
    diagramNodeTextMax: 20,
    explanationSegmentMax: 60,
    /**
     * SOFT target written into the prompt only ("尽量 ≤100 字"). Never a code
     * cap: the model may legitimately return more, and a hard cut once
     * dropped the user's own edit/composer text (2026-12-07 fix 3).
     */
    suggestionSoftMax: 100,
    /**
     * Exception-safety ceiling. Beyond this the model output is treated as
     * abnormal (regenerate, then fall back) — never silently truncated.
     */
    suggestionStoreMax: 1000,
    /** Two-line chip clamp width; CSS line-clamp finishes the job. */
    suggestionDisplayMax: 80,
    suggestionsTarget: 3,
    suggestionsMin: 2,
    toolOutputTail: 200,
    turnPromptMax: 8000,
    decisionPromptMax: 6000,
    /** Decision context: last N turns' FINAL TEXTS (not summary text). */
    recentFinalTexts: 2,
    /** Per-text cap when serializing recentFinalTexts into the decision prompt. */
    recentFinalTextMax: 1200,
    recentSummaries: 2,
    /** Chat renders at most the newest N cards (state keeps every turn). */
    uiWindow: 50,
    /**
     * Whole-brief deadline (summary + diagram + decision). Past this the
     * engine degrades to the deterministic fallback card and lets the host
     * notify — a slow model must never mean "no notification forever".
     */
    briefReadyTimeoutMs: 60000,
} as const;

export type DiagramType = 'flowchart' | 'sequence' | 'mindmap';

/** One event of THIS turn only (never a full transcript). */
export type BriefEvent =
    | { type: 'user'; text: string }
    | { type: 'assistant'; text: string }
    | { type: 'tool'; name: string; status: 'start' | 'end' | 'error'; outputTail: string }
    | { type: 'error'; message: string };

/**
 * Everything one SmartPi turn contributes. `conversationId` is the host's
 * canonical conversation identity (SmartPi: the durable agent session id);
 * `lastMessageId` is the durable assistant message id used as the card key
 * and DOM anchor.
 */
export interface TurnDelta {
    conversationId: string;
    lastMessageId: string;
    userText: string;
    events: BriefEvent[];
    finalText: string;
    error?: string;
    backend?: string;
    model?: string;
}

/**
 * The ONLY input the Briefer prompts may see (2026-12-07 input contract):
 * what the user said and what the agent finally delivered. Tool calls, tool
 * output, intermediate assistant messages and thinking are trace — they may
 * feed status/logs, never a prompt.
 */
export interface DeliverableTurn {
    /** This turn's user messages (main prompt + steer/follow-up), in order. */
    userTexts: string[];
    /** The final assistant output the user actually saw. */
    finalText: string;
}

/** Process evidence for diagnostics/status only — MUST NOT enter a prompt. */
export interface TurnTrace {
    tools: Array<{ name: string; status: 'start' | 'end' | 'error'; outputTail: string }>;
    errors: string[];
}

/** Readiness of one card's three model halves, used to gate notifications. */
export interface BriefReadyState {
    summaryReady: boolean;
    diagramReady: boolean;
    decisionReady: boolean;
    /** The pipeline finished (success or deterministic fallback). */
    terminal: boolean;
    summaryReadyAt: number | null;
    diagramReadyAt: number | null;
    decisionReadyAt: number | null;
    /** max(summary, diagram, decision) when all three are ready, else null. */
    readyAt: number | null;
}

export interface TurnDiagram {
    type: DiagramType;
    /** Raw Mermaid without fences. */
    code: string;
    /** True → render as text + raw code instead of passing to Mermaid. */
    degraded: boolean;
}

export interface TurnBrief {
    summary: string;
    diagram: TurnDiagram;
    /** True when produced by the deterministic fallback, not the model. */
    fallback: boolean;
    generatedAt: number;
    model?: string;
}

export interface DecisionExplanation {
    /** 当前位置 */
    position: string;
    /** 关键权衡 */
    tradeoff: string;
    /** 排序逻辑 */
    ranking: string;
}

/**
 * All suggestions are replies TO THE AGENT (task card 已定决策 14). The type
 * literal is deliberately single-valued so a future host cannot smuggle in
 * "open file"/"wait" actions without changing this contract.
 */
export interface DecisionSuggestion {
    id: string;
    /** Full model text — never hard-truncated at 40/100 chars. */
    text: string;
    kind: 'reply';
}

export interface DecisionBrief {
    explanation: DecisionExplanation;
    /** 2–3 items; index 0 is the primary recommendation. */
    suggestions: DecisionSuggestion[];
    fallback: boolean;
    generatedAt: number;
    model?: string;
    /**
     * Model output violated a hard sanity bound (e.g. a suggestion far past
     * `suggestionStoreMax`). The engine treats it as unusable, tries the next
     * model, and finally falls back — it is never silently truncated.
     */
    invalid?: boolean;
}

/**
 * One inline card = one SmartPi turn. `messageId` is the durable assistant
 * message id (session JSONL `message.id`) used both as the card key and the
 * ChatHistory DOM anchor. Cards are UI-only and never enter the session.
 */
export interface BrieferTurnCard {
    turnIndex: number;
    conversationId: string;
    messageId: string;
    summary: string;
    diagram: TurnDiagram | null;
    explanation: DecisionExplanation | null;
    /** Empty until the decision call lands; summary card renders first. */
    suggestions: DecisionSuggestion[];
    /** True while the decision half of this turn is still generating. */
    decisionPending: boolean;
    /**
     * True until the model summary replaces the deterministic first paint.
     * Cards are inserted immediately at settle so the UI never waits on the
     * (possibly slow) free model for its first screen.
     */
    provisional?: boolean;
    fallback: boolean;
    createdAt: number;
    /** When the summary half landed (first-screen timing evidence). */
    summaryAt: number | null;
    /** Diagram lands with the summary call; separate stamp for readyAt. */
    diagramAt?: number | null;
    /** When the decision half landed (complete-card timing evidence). */
    decisionAt: number | null;
    summaryModel?: string;
    decisionModel?: string;
}

/** Per-conversation persisted state (one JSON file per conversation). */
export interface BrieferConversationState {
    conversationId: string;
    /**
     * Durable agent session id this state belongs to. Equal to
     * conversationId in SmartPi; explicit so a future host can key cards by
     * something else and still prove cid ownership.
     */
    agentSessionId: string;
    briefVersion: number;
    /** User's original goal for this conversation (first meaningful turn). */
    goal: string;
    /** llm CLI conversation id for the decision chain (null = not seeded). */
    brieferCid: string | null;
    /** EVERY turn, oldest first. The UI windows this to the newest 50. */
    cards: BrieferTurnCard[];
    /** Newest turn seen (durable assistant message id). */
    lastMessageId: string | null;
    /** Text of the suggestion the user clicked last (decision context). */
    lastChosen: string | null;
    /**
     * Last N turns' FINAL TEXTS (oldest first), the decision prompt's
     * cross-turn context. Deliberately NOT summary text: decision and summary
     * are independent jobs (Prompt2 已定决策 1).
     */
    recentFinalTexts: string[];
    /** SHA-256 prefix of the effective summary.md used for this conversation. */
    promptVersionSummary: string | null;
    /** SHA-256 prefix of the effective decision.md used for this conversation. */
    promptVersionDecision: string | null;
    /** Whether the summary prompt came from a file or the built-in fallback. */
    promptSourceSummary: 'file' | 'builtin' | null;
    /** Whether the decision prompt came from a file or the built-in fallback. */
    promptSourceDecision: 'file' | 'builtin' | null;
    /** Absolute file the summary prompt was read from (null when builtin). */
    promptFilePathSummary: string | null;
    /** Absolute file the decision prompt was read from (null when builtin). */
    promptFilePathDecision: string | null;
    /** Resolved prompt directory used for this conversation (diagnostics). */
    promptsDir: string | null;
    /** Settings snapshot used for this conversation's generations. */
    settings: BrieferSettings;
    updatedAt: number;
}

/** Four user-facing settings (task card 已定决策 11). No advanced knobs. */
export interface BrieferSettings {
    enabled: boolean;
    summaryModel: string;
    decisionModel: string;
    fallbackModel: string;
}

export interface BrieferConfig {
    /** Absolute path to the `llm` CLI (final-summary install). */
    llmPath: string;
    /** LLM_USER_PATH for the CLI (keys + logs.db). */
    userPath: string;
    /** Explicit logs database path for cid discovery. */
    dbPath: string;
    /** Model pool per job; first entry tried first. */
    turnModels: string[];
    decisionModels: string[];
    turnTimeoutMs: number;
    decisionTimeoutMs: number;
    /** Optional prompts directory override (tests / alternate hosts). */
    promptsDir?: string;
}

export const DEFAULT_BRIEFER_CONFIG: BrieferConfig = {
    llmPath: '',
    userPath: '',
    dbPath: '',
    // Prompt2 (2026-12-09): both jobs default to gemini-3-8-flash, with
    // agnes-2.5-flash as the single fallback. The engine derives the actual
    // pools from BrieferSettings, so this is only the CLI-level default.
    turnModels: ['gemini-3-8-flash', 'agnes-2.5-flash'],
    decisionModels: ['gemini-3-8-flash', 'agnes-2.5-flash'],
    turnTimeoutMs: 20000,
    decisionTimeoutMs: 25000,
};

/**
 * Minimal host adapter contract (Prompt2 范围 6). A host other than SmartPi
 * (e.g. an OpenCode plugin) only implements:
 *   - captureTurn(): produce the deliverable (finalText), userModel pieces and
 *     conversation identity; the core never reads the host's UI.
 *   - render(state): paint the cards the core persists.
 * The core engine owns summary/decision calls, cid chaining, prompt loading,
 * schema validation and fallbacks.
 */
export interface BrieferAdapterCapture {
    /** Host conversation key (SmartPi: durable agent session id). */
    conversationId: string;
    /** Durable id of the assistant message that receives the card. */
    messageId: string;
    /** Session goal (first meaningful user request). */
    goal: string;
    /** This turn's user message(s), in order. */
    userTexts: string[];
    /** The agent's final deliverable for this turn. */
    finalText: string;
    /** Suggestion the user clicked last, if any. */
    lastChosen: string | null;
    /** Last N final texts, oldest first (host may pass []). */
    recentFinalTexts: string[];
}

export interface BrieferAdapter {
    captureTurn(): Promise<BrieferAdapterCapture | null>;
    render(state: BrieferConversationState): void;
}

/** Storage contract. Implementations must make `write` atomic. */
export interface BrieferStore {
    read(conversationId: string): Promise<BrieferConversationState | null>;
    write(conversationId: string, state: BrieferConversationState): Promise<void>;
    /** Append one line to `<conversationId>.jsonl` (event流水). */
    appendEvent(conversationId: string, event: Record<string, unknown>): Promise<void>;
    listConversationIds(): Promise<string[]>;
}