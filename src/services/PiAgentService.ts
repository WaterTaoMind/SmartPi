import { spawn, ChildProcess } from 'child_process';
import * as readline from 'readline';
import { App, MarkdownView } from 'obsidian';
import { LLMRequest, LLMResponse, LLMPluginSettings, PiModeConfig, AgentBackend, ExtensionUIDialogRequest, ExtensionUIDialogResponse, QueueState, AgentCommand, AgentModelInfo, AgentThinkingLevel, ImageSupportInfo, StallWarningInfo } from '../core/types';
import { logger } from '../utils/smartLogger';
import { PathResolver } from '../utils/pathUtils';
import { friendlyAgentError, AGENT_ERROR_PREFIX } from '../utils/agentErrors';
import { StallWatcher, StallWatchInfo } from './StallWatcher';
import { decideImageSend, toRpcImages } from '../core/imageInput';
import { getLoginShellEnv } from '../utils/loginShellEnv';
import { SessionIndex } from '../sessions/SessionIndex';
import * as path from 'path';
import * as fs from 'fs';

/**
 * Pi RPC Event types (subset relevant to our integration)
 *
 * The SDK ships no TS types for RPC frames; the fields below mirror the
 * documented tool-execution payloads (pi-coding-agent docs/rpc.md
 * §tool_execution_start and prime-agent docs/rpc.md — identical shape on
 * both backends): { type, toolCallId, toolName, args }. `args` is the RAW
 * tool argument object from the wire (e.g. { command: "ls -la" } for bash,
 * Python source for prime's ipython) — passed through verbatim, any
 * presentation processing lives in src/ui/toolPresentation.ts.
 */
interface PiRPCEvent {
    type: string;
    toolName?: string;
    toolCallId?: string;
    args?: unknown;
    isError?: boolean;
    result?: unknown;
    [key: string]: any;
}

interface PiRPCResponse {
    id?: string;
    type: 'response';
    command: string;
    success: boolean;
    data?: any;
    error?: string;
}

/**
 * Prime-agent: how long after the last agent_end the plugin waits before
 * declaring the request done (in case a retry/continuation run is about to
 * start). Observed follow-up signals (auto_retry_start, agent_start of a
 * queued action, compaction_start) arrive within ~100ms of agent_end, so 2s
 * is a wide margin without making the UI feel stuck.
 */
const PRIME_SETTLE_GRACE_MS = 2000;

/**
 * Prime-agent: events that mean "another internal run is coming" and thus
 * cancel a pending settle. Deliberately EXCLUDES extension_ui_request,
 * session_action_update, auto_retry_end and turn_end: those can arrive right
 * after the true final agent_end (queue cleanup, extension hooks) and
 * cancelling on them would hang the settle forever.
 */
/**
 * The backend's "a run is already in flight" refusal wording (pi and prime
 * share it). A plain `prompt` is rejected in that state, and the message names
 * the remedy — so seeing it means: this side is idle while the agent is not,
 * and the message should be *queued*, not failed. That divergence is real
 * under prime: a user-facing turn can look finished (we settled) while an
 * autonomous continuation still runs (2026-09-11: the user's second message in
 * a reopened conversation died on this raw RPC error).
 */
const AGENT_BUSY_REFUSAL_RE = /already processing|streamingBehavior/i;

const PRIME_SETTLE_CANCEL_EVENTS = new Set([
    'agent_start',
    'auto_retry_start',
    'turn_start',
    'message_start',
    // NOTE (2026-09-05): 'message_end' deliberately absent — a trailing
    // message_end after the final agent_end would cancel a settle that
    // nothing re-arms. Every genuine continuation also emits agent_start,
    // which still cancels.
    'message_update',
    'tool_execution_start',
    'compaction_start',
    // rlm_child_update = prime's child-agent heartbeat (`rlm()` spawn). A
    // parent waiting on a child emits NOTHING else for the whole wait, so
    // without this the 2s grace expires mid-task: the card finalizes, the
    // artifact collector is disposed, and every later write is lost
    // (2026-09-11 trace, real run: agent_end → ARM at 9.2s, child updates at
    // 10.6/10.8s, SETTLE at 12.0s while the child still had ~25s to run;
    // that run died with plan+briefs only — no draft/cited/final). Cancel
    // (not re-arm) is the right semantics: while a child is alive the run is
    // NOT over, and the parent's next agent_end re-arms the timer. A child
    // that goes silent for good leaves the run open — the StallWatcher owns
    // that case (same trade-off as a long tool_execution_start).
    'rlm_child_update',
]);

/**
 * Strip ANSI escape sequences (SGR colors etc.). Extensions style widget
 * lines with pi's TUI theme (ANSI codes) - rendering instructions in a
 * terminal, garbled literals in an HTML host. The RPC payload carries them
 * verbatim, so the host normalizes them out here (widget + status paths).
 */
function stripAnsi(s: string): string {
    return s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
}

/**
 * PiAgentService - Drives a Pi coding agent subprocess via RPC mode.
 *
 * Design decisions:
 * - RPC over SDK: process isolation (Pi crash doesn't kill Obsidian),
 *   supply-chain (npm shrinkwrap preserved), upgrade decoupling.
 * - Long-lived session: reused across messages until reset or timeout.
 * - Events mapped to existing UI callbacks (onStreamChunk, progress).
 *
 * Run-based lifecycle (verified against real Pi RPC, Aug 2026):
 * - 'prompt' while busy FAILS immediately ("Agent is already processing.
 *   Specify streamingBehavior") — busy sends must be routed to
 *   'steer' / 'follow_up' instead.
 * - 'steer' / 'follow_up' always succeed; during a run they queue
 *   (queue_update events mirror the pending queues).
 * - One run consumes ALL queued messages (steer interrupts the tool
 *   plan at the next safe boundary; followUp drains when the agent
 *   would otherwise stop). A single 'agent_settled' fires when the run
 *   is truly done -> all in-flight sendRequests settle together.
 *   Prime-agent has NO agent_settled: 'agent_end' is per-internal-run
 *   (auto-retries, compaction continuations and queued actions each
 *   start a new agent_start/agent_end pair), so the run settles via a
 *   deferred grace timer that any new-run activity cancels.
 * - 'abort' cancels the current run; queued messages then execute in a
 *   follow-up run (they are NOT dropped), and settled still fires.
 */
export class PiAgentService {
    private process: ChildProcess | null = null;
    private rl: readline.Interface | null = null;
    private settings: LLMPluginSettings;
    private piConfig: PiModeConfig;
    private isReady: boolean = false;
    private requestIdCounter: number = 0;
    private pendingResponses: Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }> = new Map();
    private currentStreamCallback?: (chunk: string) => void;
    private currentToolStartCallback?: (toolName: string, toolCallId: string, args: unknown) => void;
    private currentToolEndCallback?: (toolName: string, isError: boolean, result?: string, toolCallId?: string) => void;
    private currentDialogCallback?: (request: ExtensionUIDialogRequest) => Promise<ExtensionUIDialogResponse>;
    private currentNotifyCallback?: (request: ExtensionUIDialogRequest) => void;
    private currentSettledCallback?: () => void;
    private accumulatedText: string = '';
    private sessionStartTime: number = 0;
    private spawnedProvider: string | null = null;
    private spawnedModel: string | null = null;
    /**
     * Backend the LIVE process was spawned with. Compared against the current
     * config to detect a settings-side switch — the previous check read the
     * config from the very object the caller had just mutated in place, so it
     * always saw "no change" and the running agent silently kept the old
     * backend until some unrelated respawn (found by scripts/dev/backend-probe.mjs,
     * 2026-09-11: a probe run labelled `pi` executed on the live prime process).
     */
    private spawnedBackend: AgentBackend | null = null;
    /**
     * Id of the session the user is actively in. Learned from the newest
     * jsonl's session header on spawn, and updated by resetConversation()
     * after a new_session RPC. Read by resolveSessionId() so that a restart
     * reattaches to THIS conversation instead of whichever jsonl happens to
     * be newest on disk (which would resurrect a stale one after 🧹).
     */
    private currentSessionId: string | null = null;
    /**
     * Jsonl backing currentSessionId (authoritative source: get_state).
     * Used by the UI for restore-on-open and highlight of the active
     * conversation — filename sorting alone is wrong once the user can
     * switch to older conversations.
     */
    private currentSessionFile: string | null = null;
    /** The --session-id passed to the pi subprocess (pi backend only). */
    private sessionIdForSpawn: string | null = null;
    /** True right after a fresh-spawn reset: prime must NOT switch_session back to the old jsonl. */
    private skipSessionResume = false;
    /**
     * Prime: explicit switch target for the NEXT spawn's switch_session (set
     * by switchToSession when no live process exists). Wins over both the
     * skip flag and the pre-spawn latest-file fallback.
     */
    private pendingPrimeSessionFile: string | null = null;

    // --- Backend-aware helpers (pi vs prime-agent) ---

    /** The CLI binary name to spawn. */
    private get agentBinary(): string {
        return this.piConfig.agentBackend === 'prime' ? 'prime-agent' : 'pi';
    }

    /** True when running the Prime Agent backend. */
    private get isPrime(): boolean {
        return this.piConfig.agentBackend === 'prime';
    }

    /** Prime-agent uses agent_end as the final event (no agent_settled). */
    private get settleOnAgentEnd(): boolean {
        return this.isPrime;
    }

    // --- Run state: Pi settles ALL queued messages in one agent run, so every
    // in-flight sendRequest of that run resolves/rejects together at settled.
    private busy = false;
    private runFinalText = '';
    private pendingRequests: Array<{ resolve: (v: LLMResponse) => void; reject: (e: Error) => void; cleanup?: () => void }> = [];
    private queueState: QueueState = { steering: [], followUp: [] };
    private onQueueChange?: (state: QueueState) => void;
    /** Dedupes concurrent ensureProcess() calls (two sendRequests racing on cold start). */
    private ensureProcessPromise: Promise<void> | null = null;

    // --- Extension UI bridge (view-level, survives runs & respawns):
    // widgets/status are persistent UI state owned by extensions, not
    // per-run callbacks - the queue-handler pattern, not the stream callbacks.
    private onWidgetUpdate?: (key: string, lines: string[] | null, placement?: string) => void;
    private onStatusUpdate?: (key: string, text: string | null) => void;
    private onEditorText?: (text: string) => void;

    // --- No-run watchdog: a prompt that pi dispatches as a pure UI command
    // (e.g. "/subagents-watchdog") executes the extension handler WITHOUT
    // starting an agent run - no agent_start ever follows, so the request
    // would hang forever waiting for a settle that cannot come (verified
    // against real pi 0.84.2 RPC). The prompt response arriving is not
    // enough either (it precedes the run). We wait this long for
    // agent_start (or any streamed output); a command whose output goes to
    // setWidget/setStatus then resolves immediately with empty text.
    private noRunWatchdog: ReturnType<typeof setTimeout> | null = null;
    /** First look: how long before we even ask "did a run start?". */
    private static NO_RUN_GRACE_MS = 3000;
    /** While the verdict is still open, how often to look again. */
    private static NO_RUN_RECHECK_MS = 3000;
    /**
     * Minimum total wait before the "no run" verdict may fire.
     *
     * 3s was measured to be far too tight (2026-09-12 user report: the card
     * showed `_(no response)_` while the agent had already queued the URL and
     * answered 16s later). After resuming a session the harness rehydrates the
     * session + ipython kernel BEFORE the first run starts, so the watchdog
     * sees a silent agent and a perfectly healthy run in progress:
     *   prompt → first agent event: 10.8s (that incident) vs 1.3-1.4s on pi.
     * The verdict therefore needs patience, not a tighter signal — there is no
     * response-level flag for "handled without a run" (`/help` starts a run and
     * answers `{success:true}` like any prompt; probed 2026-09-12).
     */
    private static NO_RUN_MIN_TOTAL_MS = 20000;
    /** Absolute cap: never hold a request open longer than this. */
    private static NO_RUN_MAX_TOTAL_MS = 120000;

    // --- Tool stall watcher: a running tool emits NO events (protocol), so
    // silence is indistinguishable from progress — the 2026-09-02 incident had
    // ipython burning 98% CPU for an hour behind a frozen
    // 「⚙ ipython（第 1 个工具）…」 line while user messages queued invisibly.
    // After piModeConfig.stallWarnSeconds of silence, warn through
    // onStallWarn ONCE per stuck tool, then per-refresh ticks for the elapsed
    // line. Advisory only: nothing here can abort or kill anything.
    private stallWatcher: StallWatcher;
    private onStallWarn?: (info: StallWarningInfo) => void;

    // --- Prime deferred settle: agent_end marks ONE internal run (retry /
    // continuation / queued-action runs each emit their own agent_end), so the
    // request settles only after the stream goes quiet. Any new-run activity
    // (see PRIME_SETTLE_CANCEL_EVENTS) cancels the pending settle; the next
    // agent_end re-arms it. Terminal provider errors surface at settle time.
    private primeSettleTimer: ReturnType<typeof setTimeout> | null = null;
    private primeLastRunText = '';
    private primeLastRunError: string | null = null;
    // --- Settle-trace probes (prime only, logging only): anchors for the
    // Δend / Δack / lateBy discriminators. No behavior reads these.
    private lastAgentEndAt = 0;
    private promptAckAt = 0;
    private primeSettleArmedAt = 0;
    /**
     * Live prime child agents (`rlm()` spawn), id → last seen status, fed by
     * `rlm_child_update` snapshots. A live child means the parent is mid-task
     * even though its own turn just ended — the parent stays completely
     * silent while a child works, so agent_end alone must NOT settle.
     * 2026-09-11: heartbeats are sparse (19s gaps observed), which is why the
     * cancel-set entry alone still lost the race (agent_end → SETTLE at 2s
     * while the child had minutes left).
     */
    private primeChildren = new Map<string, string>();
    /** A settle was held back because children were live; fire it when they drain. */
    private primeSettleDeferredForChildren = false;
    /** When the no-run verdict last resolved a request (late-run reporting). */
    private lastWatchdogSettleAt = 0;
    /**
     * Host hook: a run started although the no-run verdict already resolved the
     * request. The reply is NOT lost (it is in the session file), but it has no
     * card — say so instead of logging into the void.
     */
    private onLateRun?: (detail: { sinceWatchdogMs: number }) => void;

    /**
     * Panel identity (multi-panel support). `tag` prefixes every log line this
     * service emits so concurrent panels are attributable at a glance (e.g.
     * "[p2]"); `fresh` means the panel starts its OWN conversation: bind a new
     * session id up-front and never adopt the newest jsonl on disk — that file
     * is another live panel's session, and two agents on one session is what
     * the daemon refuses (`already active in <workerId>`).
     */
    private panelTag: string = '';
    /**
     * Log wrapper = every `logger.*` call site in this file, so a per-instance
     * panel tag costs one chokepoint instead of 56 edits. Delegates verbatim
     * (data argument included).
     */
    private slog = {
        debug: (icon: string, msg: string, data?: any) => logger.debug(icon, this.pt(msg), data),
        info: (icon: string, msg: string, data?: any) => logger.info(icon, this.pt(msg), data),
        warn: (icon: string, msg: string, data?: any) => logger.warn(icon, this.pt(msg), data),
        error: (icon: string, msg: string, data?: any) => logger.error(icon, this.pt(msg), data),
    };
    private pt(msg: string): string {
        return this.panelTag ? `${this.panelTag} ${msg}` : msg;
    }
    /**
     * Panel was closed while this run was in flight (语义 3: 关面板不杀在飞
     * run). Set by markPanelClosed; consumed by setIdle — the run finishes on
     * the live process, and the process is disposed the moment it goes idle.
     */
    private panelClosed = false;
    /** True for panels beyond the restored one (multi-panel 语义 1). */
    private panelFresh = false;
    /**
     * Registry-supplied answer to "may I adopt the newest jsonl on disk?"
     * (sole panel = yes, the legacy first-install behaviour; siblings alive =
     * no). Consulted at spawn time only — see LLMPlugin.mayAdoptNewestSession.
     */
    private mayAdoptNewest: () => boolean = () => true;
    /**
     * A respawn was due (settings/model change, or a stale session discovered
     * while a run was in flight) but the process is BUSY — 语义 ③: never kill
     * a live run. The change is recorded here and applied at the next idle
     * point (setIdle), so "settings never kill a busy process" has exactly one
     * deferral channel no matter which detector fired it.
     */
    private pendingRespawnOnIdle = false;

    constructor(settings: LLMPluginSettings, private app?: App,
        panelOpts: { tag?: string; fresh?: boolean; mayAdoptNewest?: () => boolean } = {}) {
        this.settings = settings;
        this.piConfig = settings.piModeConfig;
        this.panelTag = panelOpts.tag ? `[${panelOpts.tag}]` : '';
        this.panelFresh = !!panelOpts.fresh;
        if (panelOpts.mayAdoptNewest) this.mayAdoptNewest = panelOpts.mayAdoptNewest;
        if (panelOpts.fresh && !this.currentSessionId) {
            // Same fresh-id shape resetConversation/forgetActiveSession use
            // (pi accepts it as --session-id; prime reattaches nothing).
            this.currentSessionId =
                'obsidian-' + (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
            if (this.isPrime) {
                this.skipSessionResume = true;
            }
        }
        this.stallWatcher = new StallWatcher({
            // Read through this.piConfig on every (re)schedule: a settings
            // persist swaps piConfig but must not respawn the process.
            getWarnMs: () => {
                const seconds = this.piConfig.stallWarnSeconds ?? 300;
                return seconds > 0 ? seconds * 1000 : 0;
            },
            onStall: (info) => { this.reportStall(info).catch(() => {}); },
        });
    }

    /**
     * Update settings (called when settings change)
     */
    updateSettings(settings: LLMPluginSettings): void {
        this.settings = settings;
        this.piConfig = settings.piModeConfig;
        if (this.process) {
            // NOTE: compare against what the process was SPAWNED with.
            // `settings.piModeConfig` is the same object the caller mutated,
            // so reading "the old value" out of it proves nothing.
            const backendChanged = this.spawnedBackend !== null
                && this.spawnedBackend !== this.piConfig.agentBackend;
            // A live set_model already moved the process onto the new model;
            // spawnedProvider/spawnedModel are updated by setModelLive so a
            // pure settings-persist (same values) does NOT kill the process.
            const configChanged = this.spawnedProvider !== this.piConfig.provider
                || this.spawnedModel !== this.piConfig.model;
            if (backendChanged || configChanged || this.isSessionStale()) {
                if (this.busy) {
                    // 语义 ③（多面板）：另一个面板 persist 的设置不杀这里的在飞
                    // run —— 变更记在案，进程在下一个 idle 点（setIdle）回收，
                    // 下一次 spawn 自然带新配置。
                    this.pendingRespawnOnIdle = true;
                    this.slog.warn('⏳', 'settings changed mid-run — respawn deferred until the run settles');
                } else {
                    this.shutdown();
                }
            }
        }
    }

    /**
     * The panel owning this service is closing (LLMView.onClose → plugin).
     * Idle → the process is reclaimed right now (多面板：关面板回收其进程).
     * Busy → nothing is killed; the in-flight run finishes and setIdle
     * disposes the process then (语义 3: 关面板不杀在飞 run).
     */
    markPanelClosed(): void {
        this.panelClosed = true;
        if (!this.busy) {
            this.shutdown();
        }
    }

    /**
     * The single chokepoint for "this run is over" — every `busy = false`
     * transition goes through here so panel-close and deferred-respawn land
     * on a live process exactly once, whatever ended the run (settle,
     * provider error, abort, process death, command refusal).
     */
    private setIdle(): void {
        this.busy = false;
        if (this.panelClosed) {
            this.slog.info('🧹', 'panel closed while busy — disposing process at idle');
            this.shutdown();
            return;
        }
        if (this.pendingRespawnOnIdle) {
            this.pendingRespawnOnIdle = false;
            this.slog.info('🔄', 'applying deferred settings respawn — old process disposed');
            this.shutdown();
        }
    }

    /**
     * Switch the live process AND remember the choice as the spawn config,
     * so a later updateSettings/persist with the same values is a no-op
     * instead of a shutdown.
     */
    async setModelLive(provider: string, modelId: string): Promise<void> {
        await this.setModel(provider, modelId);
        this.spawnedProvider = provider;
        this.spawnedModel = modelId;
    }

    /**
     * Check if agent mode is available
     */
    async isAvailable(): Promise<boolean> {
        if (!this.piConfig.enabled) {
            this.slog.warn('⚠️', `${this.isPrime ? 'Prime Agent' : 'Pi'} mode disabled in settings`);
            return false;
        }

        try {
            const binPath = await this.resolvePiPath();
            const exists = fs.existsSync(binPath) || binPath === 'pi' || binPath === 'prime-agent';
            if (!exists) {
                this.slog.warn('⚠️', `Agent binary not found: ${binPath}`);
            }
            return exists;
        } catch (e) {
            this.slog.error('❌', `Agent availability check failed: ${e}`);
            return false;
        }
    }

    private resolvedPiPath: string | null = null;
    private resolvedForBackend: AgentBackend | null = null;

    /**
     * Resolve agent binary path.
     * Configured absolute path wins; otherwise use PathResolver (fix-path +
     * which + login-shell + common dirs) so GUI-launched Obsidian finds it.
     * Cache is invalidated when agentBackend changes.
     */
    private async resolvePiPath(): Promise<string> {
        const backend = this.piConfig.agentBackend || 'pi';
        const configured = this.piConfig.piPath;
        // If user configured an absolute/custom path (not a bare binary name), use it
        if (configured && configured !== 'pi' && configured !== 'prime-agent') {
            return configured;
        }
        if (this.resolvedPiPath && this.resolvedForBackend === backend) {
            return this.resolvedPiPath;
        }
        const binary = this.agentBinary;
        const found = await PathResolver.getInstance().findExecutable(binary);
        this.resolvedPiPath = found || binary;
        this.resolvedForBackend = backend;
        return this.resolvedPiPath;
    }

    /**
     * Map Pi provider name to its API key env var name
     */
    private providerToEnvVar(provider: string): string | null {
        const map: Record<string, string> = {
            'together': 'TOGETHER_API_KEY',
            'groq': 'GROQ_API_KEY',
            'cerebras': 'CEREBRAS_API_KEY',
            'deepseek': 'DEEPSEEK_API_KEY',
            'xai': 'XAI_API_KEY',
            'mistral': 'MISTRAL_API_KEY',
            'anthropic': 'ANTHROPIC_API_KEY',
            'openai': 'OPENAI_API_KEY',
            'google': 'GEMINI_API_KEY',
            'openrouter': 'OPENROUTER_API_KEY',
            'sambanova': 'SAMBANOVA_API_KEY',
            'omniroute': 'OMNIROUTE_API_KEY',
            'fireworks': 'FIREWORKS_API_KEY',
        };
        return map[provider] || null;
    }

    /**
     * Map Pi provider name to llm CLI keys.json field name
     */
    private providerToKeysJsonField(provider: string): string {
        // keys.json uses 'gemini' for Google's provider
        if (provider === 'google') return 'gemini';
        return provider;
    }

    /**
     * Candidate paths for llm CLI keys.json, in priority order
     */
    private keysJsonCandidates(): string[] {
        const home = process.env.HOME || process.env.USERPROFILE || '';
        const candidates: string[] = [];
        if (process.env.LLM_USER_PATH) {
            candidates.push(path.join(process.env.LLM_USER_PATH, 'keys.json'));
        }
        candidates.push(path.join(home, 'Work', 'llm', 'cfg', 'keys.json'));
        candidates.push(path.join(home, '.config', 'llm', 'keys.json'));
        return candidates;
    }

    /**
     * Read an API key for a provider from llm CLI keys.json
     */
    private readKeyFromKeysJson(provider: string): string | null {
        const field = this.providerToKeysJsonField(provider);
        for (const candidate of this.keysJsonCandidates()) {
            try {
                if (!fs.existsSync(candidate)) continue;
                const data = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
                const value = data[field];
                if (typeof value === 'string' && value.length > 0) {
                    this.slog.debug('🔑', `Loaded ${provider} API key from ${candidate}`);
                    return value;
                }
            } catch (e) {
                this.slog.warn('⚠️', `Failed to read keys.json at ${candidate}: ${e}`);
            }
        }
        return null;
    }

    /**
     * Scrape proxy env vars from ~/.zshrc — the fallback for when the login
     * shell cannot be captured (see loginShellEnv.ts, which is the primary
     * mechanism; GUI apps on macOS don't inherit the shell environment).
     *
     * Statement-aware on purpose: a line-anchored match misses the extremely
     * common `export http_proxy=... && export https_proxy=...` form, which is
     * what this user's .zshrc uses — verified 2026-08-20 that the old regex
     * scraped http_proxy and silently dropped https_proxy, so the child was
     * left in a half-configured proxy state. no_proxy matters too: without it
     * the local OmniRoute gateway and other loopback traffic would be pushed
     * through the proxy.
     */
    private scrapeProxyFromZshrc(): Record<string, string> {
        const home = process.env.HOME || process.env.USERPROFILE || '';
        const zshrcPath = path.join(home, '.zshrc');
        const result: Record<string, string> = {};
        const vars = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY'];
        try {
            if (!fs.existsSync(zshrcPath)) return result;
            const content = fs.readFileSync(zshrcPath, 'utf-8');
            // Split into statements so `A && B`, `A; B` and multi-line files
            // are all handled by the same anchored match.
            const statements = content.split(/\n|&&|;/);
            for (const varName of vars) {
                const re = new RegExp(`^\\s*(?:export\\s+)?${varName}=["']?([^"'\\n]+)["']?`);
                for (const stmt of statements) {
                    const match = stmt.match(re);
                    if (!match || !match[1]) continue;
                    const value = match[1].trim();
                    // No shell here to expand references (`NO_PROXY="$no_proxy"`
                    // is a common idiom) — dropping the value lets the
                    // case-mirroring below fill it from its resolved twin,
                    // whereas passing "$no_proxy" through verbatim would make
                    // the child bypass the proxy for a host literally named
                    // "$no_proxy" and proxy everything else.
                    if (value.includes('$')) break;
                    result[varName] = value;
                    break;
                }
            }
            // Shells treat the lower/upper spellings as separate variables and
            // libraries disagree about which they read; a profile that sets one
            // means both.
            for (const [lower, upper] of [['http_proxy', 'HTTP_PROXY'], ['https_proxy', 'HTTPS_PROXY'], ['no_proxy', 'NO_PROXY']]) {
                if (result[lower] && !result[upper]) result[upper] = result[lower];
                if (result[upper] && !result[lower]) result[lower] = result[upper];
            }
        } catch (e) {
            this.slog.warn('⚠️', `Failed to scrape proxy from .zshrc: ${e}`);
        }
        return result;
    }

    /**
     * Build the environment for the agent subprocess.
     *
     * Baseline is the user's interactive login shell, so an agent spawned by
     * the plugin sees the same world as one started from a terminal. This is
     * what keeps the two backends comparable: prime-agent's extensions run in
     * a terminal-launched daemon, pi's run in the child spawned here, and any
     * gap between the two environments shows up as a feature that works on one
     * backend and silently does nothing on the other.
     *
     * process.env fills whatever the shell does not define; explicit fixups
     * (proxy fallback, API key, vault path) are applied on top.
     */
    private async buildSpawnEnv(): Promise<Record<string, string>> {
        const env: Record<string, string> = {};
        // Copy process.env, filtering out undefined values
        for (const [k, v] of Object.entries(process.env)) {
            if (v !== undefined) env[k] = v;
        }

        // 0. Login shell wins where it defines a variable: its PATH and
        //    exported credentials are the ones the user's tooling expects,
        //    and launchd's minimal environment is not.
        const loginEnv = await getLoginShellEnv();
        if (loginEnv) {
            Object.assign(env, loginEnv);
        } else {
            this.slog.warn('⚠️', 'Login shell environment unavailable; falling back to Obsidian process env');
        }

        // 1. Proxy: prefer existing env, fall back to .zshrc scrape
        if (!env.https_proxy && !env.HTTPS_PROXY) {
            const scraped = this.scrapeProxyFromZshrc();
            Object.assign(env, scraped);
            if (scraped.https_proxy || scraped.HTTPS_PROXY) {
                this.slog.debug('🌐', 'Proxy scraped from ~/.zshrc for Pi subprocess');
            }
        }

        // 2. API key: prefer existing env, fall back to llm CLI keys.json
        const envVar = this.providerToEnvVar(this.piConfig.provider);
        if (envVar && !env[envVar]) {
            const key = this.readKeyFromKeysJson(this.piConfig.provider);
            if (key) {
                env[envVar] = key;
            } else {
                this.slog.warn('⚠️', `No API key found for Pi provider "${this.piConfig.provider}" ` +
                    `(looked in env ${envVar} and llm keys.json). ` +
                    `Pi will fail with "No API key found" unless ~/.pi/agent/auth.json has one.`);
            }
        }

        // 3. Vault path for the obsidian-vault extension
        env.OBSIDIAN_VAULT_PATH = this.getVaultPath();

        return env;
    }

    /**
     * Get or create the agent subprocess (mutex: concurrent callers share one spawn).
     */
    private async ensureProcess(): Promise<void> {
        if (this.process && this.isReady && !this.isSessionStale()) {
            return;
        }
        if (this.process && this.busy) {
            // Stale (or not-yet-ready) but a run is in flight on THIS process:
            // 语义 ③ — do not kill it. Serve this request over the live pipe
            // and respawn at the next idle point (setIdle), same deferral
            // channel as updateSettings. Without this, doEnsureProcess's
            // unconditional kill made a 24h-boundary steer (or a "/"
            // get_commands during a long run) SIGTERM its own run.
            this.pendingRespawnOnIdle = true;
            return;
        }
        if (this.ensureProcessPromise) {
            await this.ensureProcessPromise;
            return;
        }
        this.ensureProcessPromise = this.doEnsureProcess();
        try {
            await this.ensureProcessPromise;
        } finally {
            this.ensureProcessPromise = null;
        }
    }

    /**
     * Get or create the agent subprocess
     */
    private async doEnsureProcess(): Promise<void> {

        // Shutdown stale process
        if (this.process) {
            this.shutdown();
        }

        const piPath = await this.resolvePiPath();
        const sessionDir = this.resolveSessionDir();

        // Ensure session directory exists
        if (!fs.existsSync(sessionDir)) {
            fs.mkdirSync(sessionDir, { recursive: true });
        }

        // Prime-agent spawns a NEW empty session file on startup; switch back
        // to the conversation the user is in. Target chain, most authoritative
        // first: explicit pending (seed / switchToSession on a dead process) →
        // THIS service's own currentSessionFile (respawn reattaches to its own
        // conversation) → the pre-spawn newest-session fallback, which is only
        // sound for a panel that had no conversation of its own yet (a
        // multi-panel "fresh" panel must NEVER switch into it — under prime
        // the session dir is global and "newest" is whoever spawned last,
        // possibly another live panel's session; found by code review of the
        // multi-panel card, 2026-09-11).
        const preSpawnSessionFile = this.isPrime
            ? (this.pendingPrimeSessionFile
                ?? this.currentSessionFile
                ?? (this.panelFresh || !this.mayAdoptNewest()
                    ? null
                    : this.resolveLatestSessionFile()))
            : null;

        const args = [
            '--mode', 'rpc',
            '--session-dir', sessionDir,
            '--provider', this.piConfig.provider,
            '--model', this.piConfig.model,
        ];

        // pi resumes via CLI flag; prime-agent has no --session-id (its
        // sessions are daemon-managed; reattach via switch_session RPC below).
        if (!this.isPrime) {
            const sessionId = this.resolveSessionId();
            args.push('--session-id', sessionId);
            this.sessionIdForSpawn = sessionId;
        } else {
            // Prime-agent stops after every assistant turn by default (the
            // run ends with end_turn). --autonomous keeps injecting internal
            // follow-up continuations until limits are reached, matching
            // pi's "finish the whole task" behavior.
            // NOTE: limits MUST be passed explicitly — their defaults are
            // not applied in RPC mode (verified 2026-08-12: without them the
            // agent continues forever, repeating "task already done").
            // After the task is done the agent still stalls a few "already
            // done" rounds (~10-30s each), so keep the leash short: 2
            // continuations ≈ 1-3 follow-up passes, and the free-model
            // occasionally returns an empty reply on idle turns (verified
            // 2026-08-12: run stalls without agent_end) — shorter leash
            // means fewer idle turns to hit that bug.
            args.push(
                '--autonomous',
                '--autonomous-max-continuations', '2',
                '--autonomous-max-turns', '6',
                '--autonomous-timeout-ms', '120000',
            );
        }

        // Explicit extension override (-e) is OPT-IN only: the obsidian-vault
        // extension now lives in the vault's project scope (.pi/extensions/ and
        // .prime/agent/extensions/), auto-discovered when pi runs with the vault
        // as cwd (governance 2026-08-18: global placement polluted every pi run).
        // A configured extensionsDir still wins (explicit user choice); the
        // default empty value relies on project-scope discovery.
        const extDir = this.resolveConfiguredExtensionDir();
        if (extDir) {
            args.push('-e', extDir);
        }

        const spawnEnv = await this.buildSpawnEnv();

        this.slog.info('🚀', `Starting ${this.isPrime ? 'Prime Agent' : 'Pi'} RPC: ${piPath} ${args.join(' ')}`);

        this.process = spawn(piPath, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd: this.getVaultPath(),  // Pi's builtin tools (read/write/bash) operate in the vault
            env: spawnEnv
        });
        // Every listener below closes over THIS process. A killed process
        // emits 'exit' asynchronously — often after its replacement has been
        // spawned — so each handler must check it is still the live one
        // before tearing anything down (see handleProcessDeath's guard).
        const proc = this.process;

        this.sessionStartTime = Date.now();
        this.spawnedProvider = this.piConfig.provider;
        this.spawnedModel = this.piConfig.model;
        this.spawnedBackend = this.piConfig.agentBackend || 'pi';
        this.accumulatedText = '';

        // Set up readline for JSONL parsing
        this.rl = readline.createInterface({
            input: this.process.stdout!,
            terminal: false,
            crlfDelay: Infinity
        });

        this.rl.on('line', (line) => this.handleLine(line));

        // Ring buffer of recent stderr lines: on an abnormal exit the tail is
        // surfaced to the user so they see WHY the process died (missing
        // gateway, bad config, daemon conflict), not just "exited with code".
        // Kept per-process (not on `this`): a respawn would otherwise clear
        // the buffer before the dying process's own 'exit' event arrives.
        let stderrTail = '';
        proc.stderr?.on('data', (data) => {
            const msg = data.toString().trim();
            if (msg) {
                this.slog.warn('⚠️', `Pi stderr: ${msg.substring(0, 200)}`);
                stderrTail = (stderrTail + '\n' + msg).slice(-800);
            }
        });

        proc.on('error', (err) => {
            this.slog.error('❌', `Pi process error: ${err.message}`);
            // spawn ENOENT (binary missing) is the #1 silent failure — say
            // which command was missing and how to fix it instead of leaking
            // the raw errno.
            const friendly = (err as NodeJS.ErrnoException).code === 'ENOENT'
                ? new Error(`${AGENT_ERROR_PREFIX}未找到 ${this.agentBinary} 命令：请确认已安装（pi: npm i -g pi），或在插件设置里指定可执行文件的完整路径`)
                : new Error(`${AGENT_ERROR_PREFIX}${this.agentBinary} 进程启动失败：${err.message}`);
            this.handleProcessDeath(friendly, proc);
        });

        proc.on('exit', (code, signal) => {
            this.slog.info('🔚', `Pi process exited: code=${code} signal=${signal}`);
            const err = (code === 0 && !signal)
                ? new Error(`${this.agentBinary} process exited`)
                : new Error(`${AGENT_ERROR_PREFIX}${this.agentBinary} 进程异常退出（code=${code}${signal ? ` signal=${signal}` : ''}）`
                    + (stderrTail ? `：${stderrTail.slice(-300)}` : '。请查看 Obsidian 控制台日志，或手动运行 `' + this.agentBinary + '` 复现'));
            this.handleProcessDeath(err, proc);
        });

        // Wait for RPC to be ready by sending a get_state probe
        await this.waitForReady();
        // Prime-agent: sessions are daemon-owned and resumed via the
        // switch_session RPC command (its CLI has no --session-id; --resume
        // only works while the daemon does NOT hold the session active).
        // Verified 2026-08-11: switch_session restores full context.
        if (this.isPrime && !this.skipSessionResume && preSpawnSessionFile) {
            try {
                const resp = await this.sendCommand({ type: 'switch_session', sessionPath: preSpawnSessionFile }, 15000);
                if (resp.data && resp.data.cancelled) {
                    this.slog.warn('⚠️', `Prime Agent switch_session cancelled by extension`);
                } else {
                    this.slog.info('🔗', `Prime Agent resumed session: ${preSpawnSessionFile}`);
                }
            } catch (e) {
                this.slog.warn('⚠️', `Prime Agent switch_session failed: ${e}`);
            }
        }
        this.skipSessionResume = false;
        this.pendingPrimeSessionFile = null;
        // Adopt the active session from the agent's own state: get_state
        // reports sessionId + sessionFile, which reflects both the pi
        // --session-id we just passed and the prime switch above (and would
        // catch an extension cancelling the switch). Falls back to the
        // spawn-time id for pi when state is unavailable.
        await this.syncActiveSession();
    }

    /**
     * Sync currentSessionId/currentSessionFile from get_state — the
     * authoritative view of which session the agent is bound to. Called after
     * spawn/switch/reset and at settle so the UI (restore-on-open, active
     * highlight) never has to guess from disk filenames.
     */
    private async syncActiveSession(): Promise<void> {
        try {
            const response = await this.sendCommand({ type: 'get_state' }, 5000);
            const d = response.data || {};
            if (typeof d.sessionId === 'string' && d.sessionId) {
                this.currentSessionId = d.sessionId;
            }
            if (typeof d.sessionFile === 'string' && d.sessionFile) {
                this.currentSessionFile = d.sessionFile;
            }
        } catch (e) {
            this.slog.debug('ℹ️', `get_state sync failed: ${e}`);
        }
        if (!this.isPrime && !this.currentSessionId && this.sessionIdForSpawn) {
            this.currentSessionId = this.sessionIdForSpawn;
        }
    }

    /**
     * Switch the agent to another conversation (its session jsonl).
     * Both backends expose switch_session over RPC, so a live idle process is
     * rebound in place; a busy agent refuses (its run belongs to the current
     * conversation). With no live process the flags simply steer the next
     * spawn (pi: --session-id; prime: pending switch target).
     */
    async switchToSession(sessionId: string, sessionFile: string): Promise<void> {
        if (this.busy) {
            throw new Error('Agent is running — stop it before switching conversations.');
        }
        this.currentSessionId = sessionId;
        this.currentSessionFile = sessionFile;
        this.accumulatedText = '';
        if (this.process && this.isReady) {
            try {
                const resp = await this.sendCommand({ type: 'switch_session', sessionPath: sessionFile }, 15000);
                if (resp.data && resp.data.cancelled) {
                    throw new Error('Session switch cancelled by an extension');
                }
                await this.syncActiveSession();
            } catch (e) {
                // Unknown agent state — force a clean respawn on the target
                // instead of risking a UI/agent session divergence.
                this.shutdown();
                if (this.isPrime) this.pendingPrimeSessionFile = sessionFile;
                throw e;
            }
        } else if (this.isPrime) {
            this.pendingPrimeSessionFile = sessionFile;
            this.skipSessionResume = false;
        }
    }

    /**
     * Reattach to a persisted conversation on plugin load: if the stored
     * session's jsonl still exists, make it the active session so a restart
     * lands back where the user left, not whichever file happens to be newest.
     */
    seedSessionId(sessionId: string): void {
        if (this.busy || this.currentSessionId) return;
        const file = SessionIndex.findFileForSession(this.piConfig, this.getVaultPath(), sessionId);
        if (!file) return;
        this.currentSessionId = sessionId;
        this.currentSessionFile = file;
        // Prime reattaches via post-spawn switch_session — make the seeded
        // conversation that target (otherwise spawn falls back to newest file).
        if (this.isPrime) {
            this.pendingPrimeSessionFile = file;
        }
        this.slog.debug('🔗', `Seeded active session ${sessionId} (${path.basename(file)})`);
    }

    /** Id of the conversation the agent is bound to (null before first spawn). */
    getActiveSessionId(): string | null {
        return this.currentSessionId;
    }

    /** Jsonl of the active conversation, when known (get_state / switch). */
    getActiveSessionFile(): string | null {
        return this.currentSessionFile;
    }

    /**
     * Detach from the active conversation WITHOUT spawning a replacement —
     * used when the active conversation is deleted: the agent is rebound to a
     * fresh id lazily on the next prompt, so no orphan process is started
     * just to throw it away.
     */
    async forgetActiveSession(): Promise<void> {
        if (this.process && this.isReady) {
            try {
                await this.sendCommand({ type: 'new_session' });
                this.currentSessionId = null;
                this.currentSessionFile = null;
                this.accumulatedText = '';
                await this.syncActiveSession();
                return;
            } catch (e) {
                this.slog.warn('⚠️', `new_session RPC failed (${e}); detaching to fresh id`);
                this.shutdown();
            }
        }
        this.currentSessionId =
            'obsidian-' + (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
        this.currentSessionFile = null;
        this.pendingPrimeSessionFile = null;
        if (this.isPrime) {
            this.skipSessionResume = true;
        }
        this.accumulatedText = '';
    }

    /**
     * Read the session id from a jsonl's header line (first line).
     * Returns null on any IO/parse failure.
     */
    private readSessionIdFromFile(jsonlPath: string): string | null {
        try {
            const fd = fs.openSync(jsonlPath, 'r');
            const buf = Buffer.alloc(4096);
            const n = fs.readSync(fd, buf, 0, 4096, 0);
            fs.closeSync(fd);
            const firstLine = buf.subarray(0, n).toString('utf-8').split('\n')[0];
            const header = JSON.parse(firstLine);
            return header?.type === 'session' && typeof header.id === 'string' ? header.id : null;
        } catch {
            return null;
        }
    }

    /**
     * Keep currentSessionId in sync with the newest jsonl's header. This is
     * how we learn the UUID Pi generated for a `new_session` (that file only
     * appears after the next prompt, with a Pi-chosen id we never see over
     * RPC). Only runs while NO session is active: once the user has a
     * conversation (switch/seed/adopt), disk-newest must never clobber it —
     * the authoritative source for those is get_state (syncActiveSession).
     */
    private adoptSessionIdFromDisk(): void {
        if (this.currentSessionId) return;
        try {
            const dir = this.resolveSessionDir();
            // Multi-panel guard: adoption exists to learn the id of a session
            // THIS process lazily created after new_session. In a shared
            // session dir "newest file" may belong to another live panel, so
            // only files touched after our spawn are adoptable.
            const cutoff = this.process ? this.sessionStartTime : 0;
            const latest = fs.readdirSync(dir)
                .filter(f => f.endsWith('.jsonl'))
                .filter(f => !cutoff
                    || (fs.statSync(path.join(dir, f)).mtimeMs) >= cutoff)
                .sort()
                .pop();
            if (!latest) return;
            const file = path.join(dir, latest);
            const id = this.readSessionIdFromFile(file);
            if (id) {
                this.slog.debug('🔗', `Adopted session id ${id} from ${latest}`);
                this.currentSessionId = id;
                this.currentSessionFile = file;
            }
        } catch {
            // best-effort
        }
    }

    /**
     * Wait for Pi RPC to be ready
     */
    private async waitForReady(): Promise<void> {
        // Prime-agent daemon cold start (after machine reboot / daemon crash)
        // can take minutes to rehydrate; pi starts in seconds.
        const maxWait = this.isPrime ? 300000 : 10000;
        const start = Date.now();

        while (Date.now() - start < maxWait) {
            try {
                const response = await this.sendCommand({ type: 'get_state' }, 2000);
                if (response.success) {
                    this.isReady = true;
                    this.slog.info('✅', `${this.isPrime ? 'Prime Agent' : 'Pi'} RPC ready`);
                    return;
                }
            } catch {
                // Not ready yet
            }
            await new Promise(r => setTimeout(r, 200));
        }

        throw new Error(
            `${AGENT_ERROR_PREFIX}${this.agentBinary} 启动超时（${Math.round(maxWait / 1000)}s）` +
            (this.isPrime
                ? '：daemon 冷启动可能需要数分钟，请稍后重试；若持续超时请检查 prime-agent 状态'
                : '：请检查 OmniRoute 网关 (localhost:20128) 是否在运行，或 pi 安装是否完整')
        );
    }

    /**
     * Check if session is stale
     */
    private isSessionStale(): boolean {
        const maxAge = this.piConfig.maxSessionAgeHours * 60 * 60 * 1000;
        return (Date.now() - this.sessionStartTime) > maxAge;
    }

    /**
     * Handle process death.
     *
     * `source` is the process the event came from. A killed process emits
     * 'exit' asynchronously, typically AFTER ensureProcess has already spawned
     * its replacement (respawn paths: stale-session restart, resetConversation
     * fallback). Without this guard the old process's exit tears down the NEW
     * readline/process handle and rejects its in-flight get_state probe, so
     * every respawn ends in a bogus "启动超时" plus an orphaned child.
     */
    private handleProcessDeath(error: Error, source: ChildProcess): void {
        if (source !== this.process) {
            this.slog.debug('🔚', 'Ignoring death of superseded agent process');
            return;
        }
        this.isReady = false;
        this.cancelPrimeSettle();
        this.cancelNoRunWatchdog();
        this.primeLastRunText = '';
        this.primeLastRunError = null;

        // Reject all pending responses
        for (const [id, pending] of this.pendingResponses) {
            pending.reject(error);
        }
        this.pendingResponses.clear();

        // Reject all pending stream requests: the process is gone so no
        // run can ever produce a settled event.
        const reqs = this.pendingRequests.splice(0);
        for (const r of reqs) {
            try { r.cleanup?.(); } catch { /* ignore */ }
            r.reject(error);
        }
        this.setIdle();
        this.runFinalText = '';
        // The roster died with the process: a stale "live child" would block
        // every future settle in this session.
        this.forgetPrimeChildren();

        // Clear all per-run callbacks: the process is gone, so any
        // in-flight run can never produce another event. Leaving these
        // set would retain stale references and leave the UI dangling.
        this.currentStreamCallback = undefined;
        this.currentToolStartCallback = undefined;
        this.currentToolEndCallback = undefined;
        this.currentDialogCallback = undefined;
        this.currentNotifyCallback = undefined;
        this.currentSettledCallback = undefined;
        this.accumulatedText = '';

        this.cleanup();
    }

    /**
     * Clean up resources
     */
    private cleanup(): void {
        if (this.rl) {
            this.rl.close();
            this.rl = null;
        }
        this.cancelNoRunWatchdog();
        this.stallWatcher.disarm();
        this.process = null;
        this.isReady = false;
    }

    /**
     * Shutdown the Pi subprocess
     */
    shutdown(): void {
        if (this.process) {
            this.slog.info('🛑', `Shutting down ${this.isPrime ? 'Prime Agent' : 'Pi'} RPC`);
            this.process.kill('SIGTERM');
            // Reject this process's outstanding RPCs here rather than leaving
            // them to its 'exit' event: that event is now guarded against
            // superseding a replacement process, so on a kill-then-respawn it
            // no longer clears them (they would otherwise stall until their
            // own 30s sendCommand timeout).
            const err = new Error(`${this.agentBinary} process was shut down`);
            for (const pending of this.pendingResponses.values()) pending.reject(err);
            this.pendingResponses.clear();
            this.cleanup();
        }
        // currentSessionId intentionally survives shutdown: it is what makes a
        // later respawn reattach to the same conversation. It is only replaced
        // when the user explicitly starts a new session (resetConversation).
    }

    /**
     * Resolve session directory path (shared with SessionIndex — the single
     * implementation lives there).
     * Prime-agent defaults to ~/.prime/agent/sessions (its own daemon-managed
     * location) rather than the vault-local .pi-sessions dir.
     */
    private resolveSessionDir(): string {
        return SessionIndex.resolveSessionDir(this.piConfig, this.getVaultPath());
    }

    /**
     * Stable per-vault session id so the same conversation survives
     * process restarts (pi --session-id creates it if missing). Priority:
     * 1. currentSessionId (the session the user is actively in — restart
     *    reattaches to it instead of whichever jsonl is newest on disk)
     * 2. most recent .jsonl in the session dir (first run, or before the
     *    session header has been read yet)
     * 3. deterministic vault-based fallback
     */
    private resolveSessionId(): string {
        if (this.currentSessionId) {
            return this.currentSessionId;
        }
        const sessionDir = this.resolveSessionDir();
        try {
            const files = fs.readdirSync(sessionDir)
                .filter(f => f.endsWith('.jsonl'))
                .sort()
                .reverse();
            if (files.length > 0) {
                // Filename formats:
                //   pi:          <timestamp>_<sessionId>.jsonl
                //   prime-agent: <uuid>.jsonl
                const match = files[0].match(/_([0-9a-f-]+)\.jsonl$/);
                if (match) {
                    return match[1];
                }
                // Prime-agent: filename IS the session id (without .jsonl)
                const primeMatch = files[0].match(/^([0-9a-f-]{36})\.jsonl$/);
                if (primeMatch) {
                    return primeMatch[1];
                }
            }
        } catch {
            // dir missing → fall through to stable id
        }
        const vaultPath = this.getVaultPath();
        return 'obsidian-' + path.basename(vaultPath).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    }

    /**
     * Resolve the newest session jsonl path in the session dir (prime-agent).
     * Used by switch_session to reattach to the most recent conversation.
     * Returns null when no session file exists yet (fresh install).
     */
    private resolveLatestSessionFile(): string | null {
        const sessionDir = this.resolveSessionDir();
        try {
            const files = fs.readdirSync(sessionDir)
                .filter(f => f.endsWith('.jsonl'))
                .sort()
                .reverse();
            if (files.length > 0) {
                return path.join(sessionDir, files[0]);
            }
        } catch {
            // dir missing → no sessions yet
        }
        return null;
    }

    /**
     * Explicit extension override from settings (extensionsDir). Empty by
     * default: the obsidian-vault extension is auto-discovered from the
     * vault's project scope (.pi/extensions/ for pi, .prime/agent/extensions/
     * for prime-agent) since governance 2026-08-18. No global-path probing
     * remains - global placement polluted every pi run outside the vault.
     */
    private resolveConfiguredExtensionDir(): string | null {
        return this.piConfig.extensionsDir || null;
    }

    /**
     * Get vault path from Obsidian app
     */
    private getVaultPath(): string {
        const adapter = this.app?.vault?.adapter as any;
        if (adapter?.basePath) {
            return adapter.basePath;
        }
        // Fallback for testing outside Obsidian
        return process.cwd();
    }

    /**
     * Write the Obsidian reading-context file consumed by the
     * obsidian-vault Pi extension's before_agent_start hook.
     * Explicit opt-in: the current note (and selection) is attached ONLY when
     * piModeConfig.attachCurrentNote is enabled; otherwise the file carries no
     * note context and the extension injects nothing (no implicit injection).
     */
    private writeObsidianContextFile(): void {
        try {
            const sessionDir = this.resolveSessionDir();
            if (!fs.existsSync(sessionDir)) {
                fs.mkdirSync(sessionDir, { recursive: true });
            }

            const ctx: Record<string, any> = {
                timestamp: new Date().toISOString(),
                vaultPath: this.getVaultPath(),
                vaultName: path.basename(this.getVaultPath()),
            };

            if (this.app && this.piConfig.attachCurrentNote) {
                try {
                    const activeFile = this.app.workspace.getActiveFile();
                    if (activeFile) {
                        ctx.activeNote = {
                            path: activeFile.path,
                            basename: activeFile.basename,
                        };
                    }
                    // Current selection (if any) via the active markdown view
                    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                    const selection = view?.editor?.getSelection?.();
                    if (selection && selection.trim().length > 0) {
                        ctx.selection = selection.substring(0, 4000);
                        if (selection.length > 4000) ctx.selectionTruncated = true;
                    }
                } catch (e) {
                    this.slog.debug('ℹ️', `Obsidian context gather degraded: ${e}`);
                }
            }

            fs.writeFileSync(
                path.join(sessionDir, 'obsidian-context.json'),
                JSON.stringify(ctx, null, 2),
                'utf-8'
            );
            this.slog.debug('📝', `Pi context written${ctx.activeNote ? ` note=${ctx.activeNote.path}` : ''}${ctx.selection ? ' +selection' : ''}`);
        } catch (e) {
            this.slog.warn('⚠️', `Failed to write obsidian context file: ${e}`);
        }
    }

    /**
     * Generate next request ID
     */
    private nextRequestId(): string {
        return `pi-${++this.requestIdCounter}-${Date.now()}`;
    }

    /**
     * Send a command to Pi and wait for response
     */
    private sendCommand(cmd: any, timeoutMs: number = 30000): Promise<PiRPCResponse> {
        return new Promise((resolve, reject) => {
            if (!this.process?.stdin?.writable) {
                reject(new Error('Pi process not available'));
                return;
            }

            const id = cmd.id || this.nextRequestId();
            const timeout = setTimeout(() => {
                this.pendingResponses.delete(id);
                reject(new Error(`Pi command timeout: ${cmd.type}`));
            }, timeoutMs);

            this.pendingResponses.set(id, {
                resolve: (v) => { clearTimeout(timeout); resolve(v); },
                reject: (e) => { clearTimeout(timeout); reject(e); }
            });

            const line = JSON.stringify({ ...cmd, id });
            // stdin.write errors (EPIPE on dead process) must fail fast:
            // otherwise the request hangs until its own timeout.
            const proc = this.process;
            try {
                proc.stdin!.write(line + '\n', (err?: Error | null) => {
                    if (err) {
                        const p = this.pendingResponses.get(id);
                        if (p) {
                            this.pendingResponses.delete(id);
                            p.reject(err instanceof Error ? err : new Error(String(err)));
                        }
                        try {
                            if (proc) this.handleProcessDeath(err instanceof Error ? err : new Error(String(err)), proc);
                        } catch { /* handleProcessDeath never throws */ }
                    }
                });
            } catch (e) {
                const p = this.pendingResponses.get(id);
                if (p) {
                    this.pendingResponses.delete(id);
                    p.reject(e instanceof Error ? e : new Error(String(e)));
                } else {
                    reject(e instanceof Error ? e : new Error(String(e)));
                }
            }
        });
    }

    /**
     * Handle a line of output from Pi
     */
    private handleLine(line: string): void {
        if (!line.trim()) return;

        let event: PiRPCEvent | PiRPCResponse;
        try {
            event = JSON.parse(line);
        } catch (e) {
            this.slog.warn('⚠️', `Failed to parse Pi output: ${line.substring(0, 100)}`);
            return;
        }

        // Handle response to a command
        if (event.type === 'response' && (event as PiRPCResponse).id) {
            const response = event as PiRPCResponse;
            const pending = this.pendingResponses.get(response.id!);
            if (pending) {
                this.pendingResponses.delete(response.id!);
                if (response.success) {
                    pending.resolve(response);
                } else {
                    pending.reject(new Error(response.error || 'Pi command failed'));
                }
            }
            return;
        }

        // Handle streaming events
        this.handleEvent(event as PiRPCEvent);
    }

    /**
     * Handle Pi events
     */
    private handleEvent(event: PiRPCEvent): void {
        this.traceSettleEvent(event);
        // Prime-agent: a pending "end of run" settle is invalidated by any
        // event that signals another internal run is coming (retry, queued
        // action dispatch, compaction continuation). agent_end will re-arm it.
        if (this.isPrime && this.primeSettleTimer && PRIME_SETTLE_CANCEL_EVENTS.has(event.type)) {
            this.cancelPrimeSettle();
        }
        // Child snapshots are the only authoritative "task still running"
        // signal while the parent waits: keep the roster current.
        if (this.isPrime && event.type === 'rlm_child_update') {
            this.trackPrimeChild(event.child);
        }

        switch (event.type) {
            case 'message_update':
                this.handleMessageUpdate(event);
                break;

            case 'tool_execution_start':
                this.slog.debug('🔧', `Pi tool start: ${event.toolName}`);
                this.stallWatcher.arm(typeof event.toolName === 'string' ? event.toolName : 'tool');
                if (this.currentToolStartCallback) {
                    // Raw pass-through: args/toolCallId come straight off the
                    // RPC payload (see PiRPCEvent); no presentation shaping here.
                    this.currentToolStartCallback(
                        typeof event.toolName === 'string' ? event.toolName : '',
                        typeof event.toolCallId === 'string' ? event.toolCallId : '',
                        event.args);
                }
                break;

            case 'tool_execution_end':
                this.slog.debug('✅', `Pi tool end: ${event.toolName} isError=${event.isError}`);
                this.stallWatcher.disarm();
                if (this.currentToolEndCallback) {
                    const resultStr = event.result ? (typeof event.result === 'string' ? event.result : JSON.stringify(event.result)) : undefined;
                    this.currentToolEndCallback(
                        typeof event.toolName === 'string' ? event.toolName : '',
                        Boolean(event.isError),
                        resultStr,
                        typeof event.toolCallId === 'string' ? event.toolCallId : undefined);
                }
                break;

            case 'agent_start':
                // Prime-agent autonomous continuations start new internal runs
                // without a client prompt. Mark busy so the UI routes new
                // messages via steer/follow-up instead of a prompt that the
                // agent refuses ("Agent is already processing"). Harmless for
                // pi: its runs are prompt-driven and busy is already set.
                this.busy = true;
                // A text turn emits no tool events by protocol, so run-level
                // silence previously had no observer (empty-reply stall). Arm
                // the stall watcher for the run itself; deltas re-arm via
                // noteActivity, agent_end disarms. Advisory only.
                this.stallWatcher.arm('run');
                // Post-settle autonomous run: settle cleared the stream/tool
                // callbacks, so there is no live card to paint. Log loudly
                // instead of streaming into the finalized card.
                if (this.pendingRequests.length === 0 && !this.primeSettleTimer) {
                    const sinceWatchdog = this.lastWatchdogSettleAt
                        ? Date.now() - this.lastWatchdogSettleAt
                        : Number.POSITIVE_INFINITY;
                    if (sinceWatchdog < 120000) {
                        this.slog.warn('⚠️', `late run after the no-run verdict (${Math.round(sinceWatchdog / 1000)}s) — reply has no card`);
                        try { this.onLateRun?.({ sinceWatchdogMs: sinceWatchdog }); } catch { /* host hook must not break the run */ }
                    } else {
                        this.slog.warn('⚠️', 'orphan agent_start with no pending request (post-settle autonomous run?)');
                    }
                }
                // A real run started: the no-run watchdog's question ("will
                // this prompt ever start a run?") is answered yes - the
                // request settles normally at agent_settled / deferred settle.
                this.cancelNoRunWatchdog();
                break;

            case 'agent_end': {
                // A finished run cannot contain a still-running tool; stop
                // watching even if a tool_execution_end was lost.
                this.stallWatcher.disarm();
                this.lastAgentEndAt = Date.now();
                // One low-level agent run finished — accumulate the final
                // text snapshot (may be followed by queued continuations).
                const { text, error } = this.extractRunInfo(event);
                // Prime fires agent_end once per INTERNAL run. A later
                // continuation/autonomous "already done" round can carry no
                // text; overwriting the previous snapshot with it erased the
                // real answer when that answer arrived only in agent_end
                // (no text deltas to fall back on at settle) — the UI then
                // rendered "no response" although the reply was written.
                // Keep the last NON-EMPTY internal-run snapshot.
                if (text) this.runFinalText = text;
                if (this.settleOnAgentEnd) {
                    // Prime-agent: agent_end is per-internal-run, NOT the end
                    // of the request. Retry chains, compaction continuations
                    // and queued-action dispatches each start another
                    // agent_start/agent_end pair with fresh streamed output.
                    // Settling here finalized the UI while the agent kept
                    // replying (the reported bug). Defer: arm the settle
                    // timer; activity events cancel it, the next agent_end
                    // re-arms it, and only quiet settles the run. Provider
                    // errors are judged terminal at settle time too — a 429
                    // turn followed by auto_retry_start must not fail early.
                    // Same per-internal-run rule for the error verdict: a
                    // later empty continuation must not erase either the last
                    // real answer or the last provider error seen.
                    if (text) this.primeLastRunText = text;
                    if (error) this.primeLastRunError = error;
                    if (this.primeChildren.size > 0) {
                        // The parent's turn ended, but a child is still
                        // working — the request is NOT over. Defer without a
                        // timer (a timer would race the sparse heartbeats);
                        // trackPrimeChild arms it once the roster drains.
                        this.primeSettleDeferredForChildren = true;
                        this.slog.debug('⏱️', `settle-trace defer: ${this.primeChildren.size} live rlm child(ren)`);
                    } else {
                        this.armPrimeSettle();
                    }
                } else if (error && !text) {
                    // Pi: no deferred settle — surface provider errors
                    // immediately (a settled event never follows an errored
                    // run).
                    this.failRunFromError(error);
                }
                break;
            }

            case 'agent_settled':
                // Pi only: agent fully settled (no retry, compaction, or queued
                // continuation remains). Every in-flight request resolves with
                // the run's final text.
                this.settleRun();
                if (this.currentSettledCallback) {
                    this.currentSettledCallback();
                    this.currentSettledCallback = undefined;
                }
                break;

            case 'queue_update':
                // Pi format: { steering: string[], followUp: string[] }
                this.queueState = {
                    steering: Array.isArray(event.steering) ? event.steering : [],
                    followUp: Array.isArray(event.followUp) ? event.followUp : [],
                };
                this.onQueueChange?.(this.queueState);
                break;

            case 'session_action_update': {
                // Prime-agent format: { actions: { steering: string[], followUps: string[], ... } }
                const actions = event.actions || {};
                this.queueState = {
                    steering: Array.isArray(actions.steering) ? actions.steering : [],
                    followUp: Array.isArray(actions.followUps) ? actions.followUps : [],
                };
                this.onQueueChange?.(this.queueState);
                break;
            }

            case 'error':
                this.slog.error('❌', `Pi error: ${JSON.stringify(event)}`);
                // A run-level error is terminal: any deferred prime settle
                // must not fire afterwards and resolve nothing.
                this.cancelPrimeSettle();
                this.failRun(new Error(event.errorMessage || 'Pi error'));
                // Same terminal-busy rationale as failRunFromError (no
                // follow-up run; queued requests were already rejected).
                this.setIdle();
                break;

            case 'extension_ui_request': {
                // Dialog methods (select/confirm/input/editor) block the agent
                // until the client sends extension_ui_response with matching id.
                // Fire-and-forget methods don't need a response — they are the
                // RPC host's UI contract (see pi's modes/rpc/rpc-mode.js):
                // notify, setStatus, setWidget (string-array variant; TUI
                // component factories are dropped on the pi side), setTitle
                // (terminal title — not mapped in Obsidian) and
                // set_editor_text (pasteToEditor). Fields verified against
                // pi's RPC implementation: widgetKey/widgetLines/widgetPlacement,
                // statusKey/statusText, text.
                const method = event.method;
                const dialogMethods = ['select', 'confirm', 'input', 'editor'];
                if (dialogMethods.includes(method)) {
                    this.handleDialogRequest(event as any).catch((e) => {
                        this.slog.error('❌', `Dialog handler failed for ${method}: ${e}`);
                    });
                } else if (method === 'notify') {
                    if (this.currentNotifyCallback) {
                        this.currentNotifyCallback(event as unknown as ExtensionUIDialogRequest);
                    } else {
                        this.slog.info('📣', `Pi ext: ${event.message}`);
                    }
                } else if (method === 'setWidget') {
                    if (this.onWidgetUpdate && typeof event.widgetKey === 'string') {
                        const lines = Array.isArray(event.widgetLines)
                            ? event.widgetLines.map((l: unknown) => stripAnsi(String(l)))
                            : null;
                        // Widgets are a fire-and-forget path with no user-visible
                        // failure mode: an extension that sets and then clears its
                        // own widget (its work failed) is indistinguishable from
                        // one that never ran. Log both so "the card never showed"
                        // can be attributed from the console.
                        this.slog.debug('🧩', `Widget ${lines === null ? 'cleared' : 'set'}: key=${event.widgetKey}`
                            + (lines ? ` lines=${lines.length} head=${JSON.stringify(lines[0]?.slice(0, 60) ?? '')}` : ''));
                        this.onWidgetUpdate(event.widgetKey, lines, event.widgetPlacement);
                    }
                } else if (method === 'setStatus') {
                    if (this.onStatusUpdate && typeof event.statusKey === 'string') {
                        const text = typeof event.statusText === 'string' ? stripAnsi(event.statusText) : null;
                        this.onStatusUpdate(event.statusKey, text);
                    }
                } else if (method === 'set_editor_text') {
                    if (this.onEditorText && typeof event.text === 'string') {
                        this.onEditorText(event.text);
                    }
                } else if (method === 'setTitle') {
                    // Terminal-window-title semantics; no meaningful Obsidian
                    // mapping — deliberately not bridged (documented).
                    this.slog.debug('ℹ️', `Pi ext setTitle ignored: ${event.title}`);
                } else {
                    this.slog.debug('ℹ️', `Pi ext UI fire-and-forget: method=${method}`);
                }
                break;
            }

            case 'extension_error':
                this.slog.error('❌', `Pi extension error in ${event.event}: ${event.error} (${event.extensionPath})`);
                break;
        }
    }

    /**
     * Handle message_update events (streaming)
     */
    private handleMessageUpdate(event: PiRPCEvent): void {
        const msgEvent = event.assistantMessageEvent;
        if (!msgEvent) return;

        // Streaming means the pipeline is alive: while a tool is armed (the
        // only case they interleave), push the stall warning back.
        if (msgEvent.type === 'text_delta' || msgEvent.type === 'thinking_delta') {
            this.stallWatcher.noteActivity();
        }

        if (msgEvent.type === 'text_delta' && msgEvent.delta) {
            // Streamed output is run activity too - keep the watchdog from
            // firing while text flows (belt & suspenders next to agent_start).
            this.cancelNoRunWatchdog();
            this.accumulatedText += msgEvent.delta;
            if (this.currentStreamCallback) {
                this.currentStreamCallback(msgEvent.delta);
            }
        }
    }

    /**
     * Handle a dialog-type extension_ui_request by delegating to the UI layer
     * and sending the user's response back as extension_ui_response.
     * RPC protocol: agent blocks until we respond with matching id.
     */
    private async handleDialogRequest(event: PiRPCEvent): Promise<void> {
        const id = event.id as string;
        const method = event.method as string;

        if (!this.currentDialogCallback) {
            this.slog.warn('⚠️', `Dialog request ${method} but no handler registered; cancelling`);
            this.sendUIResponse(id, { cancelled: true });
            return;
        }

        const request: ExtensionUIDialogRequest = {
            id,
            method: method as ExtensionUIDialogRequest['method'],
            title: event.title,
            message: event.message,
            options: event.options,
            placeholder: event.placeholder,
            prefill: event.prefill,
        };

        try {
            const response = await this.currentDialogCallback(request);
            this.sendUIResponse(id, response);
        } catch (e) {
            this.slog.error('❌', `Dialog ${method} threw: ${e}`);
            this.sendUIResponse(id, { cancelled: true });
        }
    }

    /**
     * Send an extension_ui_response back to Pi (unblocks the agent).
     */
    private sendUIResponse(id: string, response: ExtensionUIDialogResponse): void {
        if (!this.process?.stdin?.writable) {
            this.slog.warn('⚠️', `Cannot send UI response: Pi stdin closed (id=${id})`);
            return;
        }
        const line = JSON.stringify({ type: 'extension_ui_response', id, ...response });
        try {
            this.process.stdin.write(line + '\n', (err?: Error | null) => {
                if (err) this.slog.warn('⚠️', `UI response write failed (id=${id}): ${err}`);
            });
        } catch (e) {
            this.slog.warn('⚠️', `UI response write threw (id=${id}): ${e}`);
        }
        this.slog.debug('↩️', `UI response sent: id=${id} method=${response.value !== undefined ? 'value' : response.confirmed !== undefined ? 'confirmed' : 'cancelled'}`);
    }

    /**
     * Extract assistant text (+ provider run errors) from an agent_end event.
     * Falls back to accumulated stream text when messages carry no text
     * blocks (text may stream via message_update only). Pure: does not
     * resolve/reject anything — callers decide when the error is terminal
     * (prime defers to settle time; a retryable 429 must not fail early).
     */
    private extractRunInfo(event: PiRPCEvent): { text: string; error: string | null } {
        const messages = event.messages || [];
        let finalText = '';
        let runError: string | null = null;

        for (const msg of messages) {
            if (msg.role === 'assistant' && msg.content) {
                for (const block of msg.content) {
                    if (block.type === 'text' && block.text) {
                        finalText += block.text;
                    }
                }
            }
            if (msg.role === 'assistant' && msg.stopReason === 'error' && msg.errorMessage) {
                runError = msg.errorMessage;
            }
        }

        if (!finalText && this.accumulatedText) {
            finalText = this.accumulatedText;
        }

        return { text: finalText, error: runError };
    }

    /**
     * Fail the run loudly on a provider error that produced no text — an
     * empty assistant reply is a silent failure (surface the cause instead).
     */
    private failRunFromError(runError: string): void {
        this.slog.error('❌', `Pi agent run failed: ${runError.substring(0, 200)}`);
        // Session-full errors (OpenCode 800-message cap) get an actionable
        // hint so the user knows the 🧹 button is the way out, not a retry.
        const isSessionFull = /chat_history_too_large|message_limit|payload_too_large/i.test(runError);
        const hint = isSessionFull
            ? ' — 会话已达消息上限，点输入框左侧的 🧹 按钮开启新会话即可继续（旧记录保留）。'
            : '';
        this.failRun(new Error(`Pi agent run failed: ${runError}${hint}`));
        // Terminal provider error: no settled/follow-up run follows (unlike
        // abort, where queued messages survive). Without this the service
        // stays busy and the next prompt is misrouted to steer/rejected —
        // the retry button would look dead.
        this.setIdle();
    }

    /**
     * Prime-agent: arm the deferred settle timer. The request is declared
     * done only after PRIME_SETTLE_GRACE_MS of quiet following the last
     * agent_end (activity events cancel via PRIME_SETTLE_CANCEL_EVENTS).
     * A run whose last turn was an empty provider error fails at settle
     * time instead — by then retries have had their chance.
     */
    private armPrimeSettle(): void {
        this.cancelPrimeSettle();
        this.primeSettleArmedAt = Date.now();
        this.primeSettleTimer = setTimeout(() => {
            this.primeSettleTimer = null;
            this.slog.debug('⏱️', `settle-trace fire lateBy=${Date.now() - this.primeSettleArmedAt - PRIME_SETTLE_GRACE_MS} pending=${this.pendingRequests.length}`);
            if (this.primeLastRunError && !this.primeLastRunText) {
                this.failRunFromError(this.primeLastRunError);
                // Terminal for prime: no settled event will follow, so the
                // run is over even though failRun leaves busy untouched.
                this.setIdle();
                this.runFinalText = '';
                this.primeLastRunText = '';
                this.primeLastRunError = null;
            } else {
                this.settleRun();
                if (this.currentSettledCallback) {
                    this.currentSettledCallback();
                    this.currentSettledCallback = undefined;
                }
            }
        }, PRIME_SETTLE_GRACE_MS);
    }

    /**
     * Apply one `rlm_child_update` snapshot to the live-child roster. Terminal
     * statuses drop the child; when the roster drains and a settle was held
     * back for it, that settle is armed now (the parent's own continuation
     * would re-arm it anyway, this covers a parent that simply stops).
     */
    private trackPrimeChild(child: { id?: unknown; status?: unknown } | undefined): void {
        const id = typeof child?.id === 'string' ? child.id : null;
        if (!id) return;
        const status = typeof child?.status === 'string' ? child.status : 'running';
        if (status === 'queued' || status === 'running') {
            this.primeChildren.set(id, status);
            return;
        }
        this.primeChildren.delete(id);
        if (this.primeChildren.size === 0 && this.primeSettleDeferredForChildren) {
            this.primeSettleDeferredForChildren = false;
            this.armPrimeSettle();
        }
    }

    /** Drop the child roster (run over / process gone). */
    private forgetPrimeChildren(): void {
        this.primeChildren.clear();
        this.primeSettleDeferredForChildren = false;
    }

    private cancelPrimeSettle(): void {
        if (this.primeSettleTimer) {
            clearTimeout(this.primeSettleTimer);
            this.primeSettleTimer = null;
        }
    }

    /**
     * Settle-trace probe (prime only, logging only — never branches).
     * Grep the console for `settle-trace`: Δend at agent_start vs
     * PRIME_SETTLE_GRACE_MS, Δack at agent_start vs NO_RUN_GRACE_MS.
     * Compaction and auto-retry payloads ride along (bounded) so an
     * unattested event (e.g. compaction_end) is observed in the wild
     * before any code is written against it.
     */
    private traceSettleEvent(event: PiRPCEvent): void {
        if (!this.isPrime || !this.busy) return;
        const now = Date.now();
        const dEnd = this.lastAgentEndAt > 0 ? now - this.lastAgentEndAt : -1;
        const dAck = this.promptAckAt > 0 ? now - this.promptAckAt : -1;
        const timer = this.primeSettleTimer ? 'armed' : 'none';
        let extra = '';
        if (event.type === 'compaction_start' || event.type === 'compaction_end'
            || event.type === 'auto_retry_start' || event.type === 'auto_retry_end') {
            try { extra = ` payload=${JSON.stringify(event).slice(0, 300)}`; } catch { /* ignore */ }
        }
        this.slog.debug('⏱️', `settle-trace ev=${event.type} Δend=${dEnd} Δack=${dAck} pending=${this.pendingRequests.length} timer=${timer}${extra}`);
    }

    /**
     * Arm the no-run watchdog for a prompt: if no agent_start (and no
     * streamed text) arrives within the grace window, the prompt was
     * dispatched as a pure UI command whose handler completed without a
     * run - its output went to setWidget/setStatus/notify (already
     * rendered by the view-level handlers), so the request resolves with
     * empty text instead of hanging until a settle that never comes.
     */
    private armNoRunWatchdog(): void {
        this.cancelNoRunWatchdog();
        const armedAt = Date.now();
        this.noRunWatchdog = setTimeout(() => { void this.recheckNoRun(armedAt); }, PiAgentService.NO_RUN_GRACE_MS);
    }

    /** Best-effort `get_state.isStreaming`; null when it cannot be read. */
    private async isAgentStreaming(): Promise<boolean | null> {
        try {
            const resp = await this.sendCommand({ type: 'get_state' }, 2500);
            const v = (resp.data as { isStreaming?: unknown } | undefined)?.isStreaming;
            return typeof v === 'boolean' ? v : null;
        } catch {
            return null;
        }
    }

    /**
     * Ask "did a run start?" repeatedly instead of once.
     *
     * The old single 3s shot resolved the request with an EMPTY result when the
     * first run merely started late — the card froze as `_(no response)_`, the
     * panel went idle and every event of the real run was dropped on the floor
     * (2026-09-12). Two changes keep that from happening:
     *  - the verdict needs NO_RUN_MIN_TOTAL_MS of patience (a late run cancels
     *    this watchdog outright via agent_start, which is the normal path);
     *  - a positively streaming agent always re-arms it, even past the floor.
     * A genuine "handled without a run" prompt (extension command) still
     * resolves — just after the floor instead of after 3s.
     */
    private async recheckNoRun(armedAt: number): Promise<void> {
        this.noRunWatchdog = null;
        if (!this.busy || !this.pendingRequests.length) return;
        const elapsed = Date.now() - armedAt;
        const streaming = await this.isAgentStreaming();
        if (streaming === true || elapsed < PiAgentService.NO_RUN_MIN_TOTAL_MS) {
            this.noRunWatchdog = setTimeout(
                () => { void this.recheckNoRun(armedAt); },
                PiAgentService.NO_RUN_RECHECK_MS);
            return;
        }
        if (elapsed >= PiAgentService.NO_RUN_MAX_TOTAL_MS) {
            this.slog.warn('⚠️', `no agent run after ${Math.round(elapsed / 1000)}s — resolving anyway`);
        } else {
            this.slog.info('ℹ️', `no agent run after ${Math.round(elapsed / 1000)}s — prompt handled without a run`);
        }
        // Remember the verdict: if a run shows up anyway (slow rehydration we
        // cannot observe), the host tells the user instead of dropping it.
        this.lastWatchdogSettleAt = Date.now();
        this.settleRun();
        if (this.currentSettledCallback) {
            this.currentSettledCallback();
            this.currentSettledCallback = undefined;
        }
    }

    private cancelNoRunWatchdog(): void {
        if (this.noRunWatchdog) {
            clearTimeout(this.noRunWatchdog);
            this.noRunWatchdog = null;
        }
    }

    /**
     * Settle the whole run: resolve every in-flight sendRequest with the
     * run's final text (Pi delivers all queued messages within one run).
     */
    private settleRun(): void {
        this.cancelPrimeSettle();
        this.forgetPrimeChildren();
        this.cancelNoRunWatchdog();
        this.stallWatcher.disarm();
        // Orphan guard: a post-settle autonomous run must not paint the
        // finalized card (previously only handleProcessDeath cleared these).
        // currentDialogCallback deliberately survives — a trailing blocking
        // dialog still needs a handler to unblock the agent.
        this.currentStreamCallback = undefined;
        this.currentToolStartCallback = undefined;
        this.currentToolEndCallback = undefined;
        this.currentNotifyCallback = undefined;
        const text = this.runFinalText || this.accumulatedText || '';
        // Empty text is never ambiguous: either no run was needed (extension
        // command) or a run happened and gave us nothing. The watchdog verdict
        // records itself in lastWatchdogSettleAt just before settling.
        const emptyReason: 'no-run' | 'no-text' | undefined = text
            ? undefined
            : (Date.now() - this.lastWatchdogSettleAt < 5000 ? 'no-run' : 'no-text');
        const reqs = this.pendingRequests.splice(0);
        this.setIdle();
        this.runFinalText = '';
        this.accumulatedText = '';
        this.primeLastRunText = '';
        this.primeLastRunError = null;
        // The run may have been the first in a fresh session (jsonl created
        // lazily) — pick up the now-authoritative session id/file for the UI.
        this.syncActiveSession().catch(() => {});
        for (const r of reqs) {
            try { r.cleanup?.(); } catch { /* ignore */ }
            r.resolve({ result: text, ...(emptyReason ? { emptyReason } : {}) });
        }
    }

    /**
     * Fail the whole run: reject every in-flight sendRequest (process
     * death, provider error). The agent may still be consuming queued
     * messages (abort case), so busy is left as-is unless the caller
     * clears it explicitly.
     */
    private failRun(error: Error): void {
        this.cancelNoRunWatchdog();
        this.stallWatcher.disarm();
        const reqs = this.pendingRequests.splice(0);
        for (const r of reqs) {
            try { r.cleanup?.(); } catch { /* ignore */ }
            r.reject(error);
        }
    }

    /**
     * Abort the in-flight run without killing the process. Queued
     * messages survive and execute in the follow-up run, so busy stays
     * true until that run settles.
     */
    abortRun(): void {
        if (!this.busy) return;
        // A prime settle pending on a run we just aborted must not fire later
        // and settle the follow-up run (queued messages survive the abort).
        this.cancelPrimeSettle();
        this.stallWatcher.disarm();
        this.sendCommand({ type: 'abort' }).catch(() => {});
        this.failRun(new DOMException('Request cancelled', 'AbortError'));
    }

    /**
     * True while the agent is processing (prompt accepted, settled not
     * yet seen). Restarting the plugin spawns an idle process.
     */
    isBusy(): boolean {
        return this.busy;
    }

    /**
     * True when a live RPC connection exists (process spawned AND ready).
     * False while cold-starting (prime daemon rehydration can take minutes)
     * or after a crash — the UI shows "正在连接 agent…" until this flips.
     */
    isAgentUp(): boolean {
        // Mirrors ensureProcess's fast path: a live-but-stale process still
        // costs the caller a full respawn, so it is NOT "up" for the purpose
        // of telling the user whether they are about to wait on a cold start.
        return !!this.process && this.isReady && !this.isSessionStale();
    }

    /** Mirror of the agent's pending steer/follow-up queues. */
    getQueueState(): QueueState {
        return this.queueState;
    }

    /** UI hook: fired whenever the pending steer/follow-up queues change. */
    setQueueHandler(cb: (state: QueueState) => void): void {
        this.onQueueChange = cb;
    }

    /**
     * UI hook: fired when an armed tool exceeds stallWarnSeconds of silence
     * (first tick, exactly once per stuck tool), then again on each refresh
     * tick while it stays stuck. View-level subscription (the queue-handler
     * pattern): stall state belongs to the live process, not one request.
     */
    setStallHandler(cb: (info: StallWarningInfo) => void): void {
        this.onStallWarn = cb;
    }

    /**
     * Turn a watcher tick into user-facing text. The held-message count comes
     * from the agent's authoritative get_state (sessionActions.queuedCount);
     * failure degrades to the locally mirrored queue_update, and from there
     * to omitting the clause entirely — the warning itself must never be
     * gated on a successful fetch.
     */
    private async reportStall(watch: StallWatchInfo): Promise<void> {
        const handler = this.onStallWarn;
        if (!handler || this.stallWatcher.currentTool() !== watch.toolName) return;
        let queuedCount: number | null = null;
        try {
            const response = await this.sendCommand({ type: 'get_state' }, 5000);
            const qc = response.data?.sessionActions?.queuedCount;
            if (typeof qc === 'number' && qc > 0) queuedCount = qc;
        } catch (e) {
            this.slog.debug('ℹ️', `stall check get_state failed: ${e}`);
        }
        if (queuedCount === null) {
            const mirrored = this.queueState.steering.length + this.queueState.followUp.length;
            if (mirrored > 0) queuedCount = mirrored;
        }
        // The tool may have ended while get_state was in flight — a warning
        // about a finished tool would stick a false alert on the card.
        if (this.stallWatcher.currentTool() !== watch.toolName) return;
        const minutes = Math.floor(watch.elapsedMs / 60000);
        const duration = minutes >= 1
            ? `${minutes} 分钟`
            : `${Math.max(1, Math.round(watch.elapsedMs / 1000))} 秒`;
        // 'run' is the service-layer pseudo-tool for a silent text turn
        // (armed on agent_start) — label it for humans, keep the key.
        const toolLabel = watch.toolName === 'run' ? 'agent 回复' : watch.toolName;
        let message = `⚠️ ${toolLabel} 已运行 ${duration}，期间无任何输出`;
        if (queuedCount !== null) message += `（${queuedCount} 条消息在等当前工具完成）`;
        handler({
            toolName: watch.toolName,
            elapsedMs: watch.elapsedMs,
            first: watch.first,
            queuedCount,
            message,
        });
    }

    /**
     * UI hook: extension widget updates (ctx.ui.setWidget). lines === null
     * clears the widget with that key. View-level by design — widgets are
     * persistent extension state, not run state.
     */
    setWidgetHandler(cb: (key: string, lines: string[] | null, placement?: string) => void): void {
        this.onWidgetUpdate = cb;
    }

    /** UI hook: extension footer status updates (ctx.ui.setStatus). text === null clears. */
    setStatusHandler(cb: (key: string, text: string | null) => void): void {
        this.onStatusUpdate = cb;
    }

    /** UI hook: extension wants the prompt input pre-filled (pasteToEditor). */
    /** Host hook for a run that started after the no-run verdict (see onLateRun). */
    setLateRunHandler(cb?: (detail: { sinceWatchdogMs: number }) => void): void {
        this.onLateRun = cb;
    }

    setEditorTextHandler(cb: (text: string) => void): void {
        this.onEditorText = cb;
    }

    /**
     * Commands the agent exposes right now (extension commands, prompt
     * templates, skill commands) - pi's get_commands RPC. Spawns the agent
     * if no live process exists (same lazy-spawn contract as sendRequest).
     * Returned empty when the RPC is unavailable (fresh commands load on
     * the next call - the agent is spawned per request anyway).
     */
    async getAgentCommands(): Promise<AgentCommand[]> {
        try {
            await this.ensureProcess();
            const response = await this.sendCommand({ type: 'get_commands' }, 10000);
            const commands = response.data?.commands;
            if (!Array.isArray(commands)) return [];
            return commands
                .filter((c: any) => c && typeof c.name === 'string' && c.name.length > 0)
                .map((c: any) => ({
                    name: c.name,
                    description: typeof c.description === 'string' ? c.description : undefined,
                    source: c.source === 'prompt' || c.source === 'skill' ? c.source : 'extension',
                }));
        } catch (e) {
            this.slog.warn('⚠️', `get_commands failed: ${e}`);
            return [];
        }
    }

    /**
     * The live model catalog (get_available_models RPC) - includes models
     * registered at runtime by extensions (e.g. the omniroute gateway via
     * obsidian-vault), not just built-in providers. Empty when the agent is
     * unavailable. Both backends share ~/.pi/agent/models.json (prime via
     * symlink), so the catalog is identical across pi/prime — verified
     * 2026-08-19 (3 models on both).
     */
    async getAvailableModels(): Promise<AgentModelInfo[]> {
        try {
            await this.ensureProcess();
            const response = await this.sendCommand({ type: 'get_available_models' }, 10000);
            const models = response.data?.models;
            if (!Array.isArray(models)) return [];
            return models
                .filter((m: any) => m && typeof m.id === 'string' && typeof m.provider === 'string')
                .map((m: any) => ({
                    provider: m.provider,
                    id: m.id,
                    name: typeof m.name === 'string' ? m.name : undefined,
                    contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : undefined,
                    reasoning: m.reasoning === true,
                    // Modalities ('text' / 'image') — the image gate's ONLY
                    // source. pi's get_state carries it; prime's does NOT.
                    input: Array.isArray(m.input)
                        ? m.input.filter((x: any) => typeof x === 'string')
                        : undefined,
                }));
        } catch (e) {
            // Do NOT swallow: an empty list and a dead daemon are different
            // problems, and only the caller can tell the user which one it is
            // ("模型目录为空" for the former, the actionable spawn/connect
            // guidance for the latter). Its sole caller catches this.
            this.slog.warn('⚠️', `get_available_models failed: ${e}`);
            throw e instanceof Error ? e : new Error(String(e));
        }
    }

    /**
     * Can the current model accept inline images?
     *
     * Source is the live catalog's `input` ONLY. get_state looks tempting but
     * prime's model object has no `input` key, so gating on it would reject
     * every image under prime. Catalog query failure → 'unknown' (the backend
     * is the final judge); an explicit text-only list → 'block'.
     */
    async getModelImageSupport(provider: string, id: string): Promise<'allow' | 'block' | 'unknown'> {
        try {
            const models = await this.getAvailableModels();
            const model = models.find((m) => m.provider === provider && m.id === id);
            return decideImageSend(model ? model.input : undefined);
        } catch (e) {
            this.slog.warn('⚠️', `image capability lookup failed: ${e}`);
            return 'unknown';
        }
    }

    /**
     * Image verdict for the LIVE model.
     *
     * Identity comes from get_state (which, unlike the catalog, always reflects
     * what the agent is actually running — prime reverts to its daemon default
     * on respawn, so the plugin's persisted provider/model can be stale).
     * get_state's model has NO `input` on prime, so the catalog is still the
     * capability source. Falls back to the configured model when the probe
     * fails. The returned provider/id name the model in user-facing errors.
     */
    async getLiveModelImageSupport(): Promise<ImageSupportInfo> {
        const cfg = this.settings.piModeConfig;
        let provider = cfg.provider;
        let id = cfg.model;
        try {
            await this.ensureProcess();
            const response = await this.sendCommand({ type: 'get_state' }, 5000);
            const live = response.data?.model;
            if (live && typeof live.provider === 'string' && typeof live.id === 'string') {
                provider = live.provider;
                id = live.id;
            }
        } catch (e) {
            this.slog.warn('⚠️', `live model lookup failed, using configured model ${provider}/${id}: ${e}`);
        }
        const verdict = await this.getModelImageSupport(provider, id);
        return { verdict, provider, id };
    }

    /**
     * Switch the LIVE agent to another model (set_model RPC) - no respawn,
     * takes effect on the next turn. The caller persists provider/model in
     * settings so a respawn keeps the choice (pi re-reads them from spawn
     * args; prime ignores our model flags entirely).
     */
    async setModel(provider: string, modelId: string): Promise<void> {
        // set_model must precede any run; the busy guard is the caller's job.
        const response = await this.sendCommand(
            { type: 'set_model', provider, modelId }, 15000);
        if (!response.success) {
            throw new Error(response.error || 'set_model failed');
        }
        this.slog.info('🔄', `Agent model switched: ${provider}/${modelId}`);
    }

    /** Thinking/effort tiers the current model accepts (off-only for non-reasoning models). */
    async getThinkingLevels(): Promise<AgentThinkingLevel[]> {
        try {
            const response = await this.sendCommand({ type: 'get_available_thinking_levels' }, 10000);
            const levels = response.data?.levels;
            if (!Array.isArray(levels)) return ['off'];
            // Pass pi's levels through verbatim — extended tiers (xhigh/max)
            // are real and model-dependent; a fixed allow-list here dropped
            // them (bug 2026-08-18: deepseek's max never reached the UI).
            return levels.filter((l: any): l is AgentThinkingLevel =>
                typeof l === 'string' &&
                ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(l));
        } catch (e) {
            this.slog.warn('⚠️', `get_available_thinking_levels failed: ${e}`);
            return ['off'];
        }
    }

    /** Set the thinking/effort tier for the current model (set_thinking_level RPC). */
    async setThinkingLevel(level: AgentThinkingLevel): Promise<void> {
        const response = await this.sendCommand(
            { type: 'set_thinking_level', level }, 10000);
        if (!response.success) {
            throw new Error(response.error || 'set_thinking_level failed');
        }
    }

    /**
     * Send a request to Pi mode.
     *
     * Delivery:
     * - idle: 'prompt' — starts a new run.
     * - busy + streamingBehavior: 'steer' / 'follow_up' — queued into the
     *   running agent's message queue.
     * - busy without behavior: rejects (Pi refuses such prompts).
     *
     * The returned promise settles at 'agent_settled' — the single point
     * where the whole run (including queued steer/followUp messages) is done.
     */
    async sendRequest(request: LLMRequest & { streamingBehavior?: 'steer' | 'followUp' }): Promise<LLMResponse> {
        await this.ensureProcess();
        this.writeObsidianContextFile();
        this.adoptSessionIdFromDisk();

        const wasBusy = this.busy;
        if (wasBusy && !request.streamingBehavior) {
            throw new Error('Agent is already processing; use steer or followUp for this message.');
        }

        this.busy = true;
        // Run-level callbacks belong to the FIRST request of the run (the
        // prompt that started it). A queued steer/followUp must NOT overwrite
        // them: pi delivers all queued messages inside the same run, so their
        // streamed text/tools continue to flow through the original callbacks.
        // Overwriting would disconnect the run card from its own stream.
        if (!wasBusy) {
            this.runFinalText = '';
            this.currentStreamCallback = request.onStreamChunk;
            this.currentToolStartCallback = request.onToolStart;
            this.currentToolEndCallback = request.onToolEnd;
            this.currentDialogCallback = request.onDialogRequest;
            this.currentNotifyCallback = request.onNotify;
            this.currentSettledCallback = request.onSettled;
        }

        // AbortSignal listeners leak across runs if never removed: a second
        // abort (e.g. stop → retry → stop) would re-fire the first run's
        // listener. Cleanup runs in settle/fail/death paths.
        let abortCleanup: (() => void) | undefined;
        if (request.signal) {
            if (request.signal.aborted) {
                this.abortRun();
            } else {
                const onAbort = () => this.abortRun();
                request.signal.addEventListener('abort', onAbort, { once: true });
                abortCleanup = () => request.signal!.removeEventListener('abort', onAbort);
            }
        }

        const reqType = wasBusy
            ? (request.streamingBehavior === 'followUp' ? 'follow_up' : 'steer')
            : 'prompt';
        // Inline images: the SAME {type,data,mimeType} array on all three
        // commands (pi/prime docs/rpc-commands.md). Absent when none — a
        // prompt without images must not grow an empty `images` field.
        const rpcImages = toRpcImages(request.images);
        const cmd: any = { type: reqType, message: request.prompt };
        if (rpcImages.length > 0) cmd.images = rpcImages;
        if (reqType === 'prompt' && request.streamingBehavior) {
            cmd.streamingBehavior = request.streamingBehavior;
        }
        // A prompt that pi dispatches as a pure UI extension command never
        // starts a run - arm the watchdog so it resolves instead of hanging.
        if (reqType === 'prompt') {
            this.armNoRunWatchdog();
        }

        return new Promise<LLMResponse>((resolve, reject) => {
            const entry = {
                resolve: (v: LLMResponse) => { try { abortCleanup?.(); } catch { /* ignore */ } resolve(v); },
                reject: (e: Error) => { try { abortCleanup?.(); } catch { /* ignore */ } reject(e); },
                cleanup: abortCleanup,
            };
            this.pendingRequests.push(entry);
            const fail = (e: Error) => this.rejectRequestEntry(entry, wasBusy, e);
            /**
             * Idle here + busy there: requeue instead of failing. The backend
             * refused our `prompt` because a run it still owns is in flight
             * (under prime: an autonomous continuation after the turn we
             * already settled) and it named the remedy. Deliver the user's
             * message as a follow-up — it lands in the live run's queue and the
             * reply streams into this very card. Returns true when it took over
             * the request's fate.
             *
             * Both transports land here: `sendCommand` REJECTS on a
             * success:false response (that is where the refusal actually
             * arrives), and resolves non-success only for other callers.
             */
            const requeueIfAgentBusy = (raw: string): boolean => {
                if (wasBusy || reqType !== 'prompt' || !AGENT_BUSY_REFUSAL_RE.test(raw)) return false;
                this.slog.warn('⏳', 'agent still busy after our settle — requeueing the message as a follow-up');
                request.onNotify?.({
                    id: 'busy-requeue',
                    method: 'notify',
                    title: 'SmartPi',
                    message: 'Agent 还在处理上一轮任务，这条消息已改为排队，处理完会回你。',
                });
                const followUpCmd: any = { type: 'follow_up', message: request.prompt };
                // The requeued message is the SAME user message — its images
                // ride along or the agent sees a dangling "请看截图".
                if (rpcImages.length > 0) followUpCmd.images = rpcImages;
                this.sendCommand(followUpCmd, 60000)
                    .then((second) => {
                        if (second.success) return; // queued: resolves at settled
                        fail(new Error(second.error || 'follow_up command failed'));
                    })
                    .catch((e) => fail(e instanceof Error ? e : new Error(String(e))));
                return true;
            };
            this.sendCommand(cmd, 60000)
                .then((response) => {
                    if (!response.success) {
                        if (requeueIfAgentBusy(response.error || '')) return;
                        // Any other refusal (preflight rejection etc.): this
                        // request never ran — drop it and surface the reason.
                        fail(new Error(response.error || `${reqType} command failed`));
                    } else if (reqType === 'prompt') {
                        this.promptAckAt = Date.now();
                    }
                    // success: run is live; resolution happens at agent_settled
                })
                .catch((e) => {
                    const msg = e instanceof Error ? e.message : String(e);
                    if (requeueIfAgentBusy(msg)) return;
                    fail(e instanceof Error ? e : new Error(msg));
                });
        });
    }

    /**
     * A command-level refusal/failure: this request never ran, so drop its
     * pending entry and — when it was the only one and it did not join a run —
     * restore idle and disarm the no-run watchdog. Single path for every
     * rejection source (refusal, failed requeue, sendCommand throw).
     */
    private rejectRequestEntry(
        entry: { resolve: (v: LLMResponse) => void; reject: (e: Error) => void; cleanup?: () => void },
        wasBusy: boolean,
        err: Error,
    ): void {
        const idx = this.pendingRequests.indexOf(entry);
        if (idx >= 0) this.pendingRequests.splice(idx, 1);
        if (!wasBusy && this.pendingRequests.length === 0) {
            this.setIdle();
            this.cancelNoRunWatchdog();
        }
        entry.reject(err);
    }

    /**
     * Reset conversation (start new session).
     *
     * Two paths:
     * - Process running & ready: RPC `new_session`. Pi rebinds to a fresh
     *   session; the new jsonl is created lazily on the next message
     *   (verified on 0.84.1: get_state.sessionFile switches to a new UUID,
     *   but the file itself only appears after the next prompt). We then
     *   learn the new id from the jsonl header so a restart reattaches.
     * - No process (or RPC fails): force a fresh random id and respawn.
     *   resolveSessionId() would otherwise pick the most recent jsonl — i.e.
     *   respawning after the user asked for a NEW session would silently
     *   resurrect the old one (the "413 chat_history_too_large" trap: the
     *   reset looked successful but the next prompt carried the old history).
     */
    async resetConversation(): Promise<void> {
        if (this.process && this.isReady) {
            try {
                await this.sendCommand({ type: 'new_session' });
                // Pick up the NEW session's id/file from get_state right away —
                // this closes the old gap where a restart before the next
                // prompt would resurrect the previous conversation.
                this.currentSessionId = null;
                this.currentSessionFile = null;
                await this.syncActiveSession();
                this.slog.info('🧹', `${this.isPrime ? 'Prime Agent' : 'Pi'} session reset via RPC`);
                this.accumulatedText = '';
                return;
            } catch (e) {
                this.slog.warn('⚠️', `new_session RPC failed (${e}); forcing respawn with fresh id`);
                this.shutdown();
            }
        }
        // No live process: spawn fresh with an id that is NOT the latest jsonl.
        // crypto.randomUUID is available in Obsidian's node integration.
        // Prime-agent has no --session-id; the skip flag prevents
        // ensureProcess from switch_session-ing back into the old session.
        this.currentSessionId =
            'obsidian-' + (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
        if (this.isPrime) {
            this.skipSessionResume = true;
        }
        await this.ensureProcess();
        this.accumulatedText = '';
        this.slog.info('🧹', `${this.isPrime ? 'Prime Agent' : 'Pi'} session reset via fresh spawn`);
    }
}
