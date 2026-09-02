/**
 * StallWatcher — service-layer observer for a tool that runs in silence.
 *
 * Background (incident 2026-09-02): prime's ipython executed
 * glob.glob('~/Work/**', recursive=True) over a 17GB tree; the kernel burned
 * 98% CPU for an hour while the chat UI sat frozen on
 * 「⚙ ipython（第 1 个工具）…」 — tool execution emits NO events by protocol,
 * so silence is indistinguishable from progress — and the user's
 * steer/follow-up messages queued invisibly behind the stuck tool.
 *
 * Contract: arm(tool) on tool_execution_start; activity (streaming deltas)
 * re-arms the countdown via noteActivity(); tool_execution_end / run settle /
 * fail / abort / process exit call disarm(). After getWarnMs() of silence
 * the first onStall({first:true}) tick fires exactly once per armed tool
 * (anti-spam), then onStall({first:false}) every refreshMs so the UI can keep
 * the elapsed-minutes line fresh while the tool is still stuck.
 *
 * Advisory ONLY — this class has no process handle and can never abort or
 * kill anything. Upstream design philosophy: long tool runs are legitimate,
 * the human decides whether to click stop.
 *
 * Free of Obsidian/process dependencies (armNoRunWatchdog's pattern, but a
 * standalone instantiable unit) so scripts/stall-watcher-test.mjs can drive
 * it with short thresholds outside Obsidian.
 */

export interface StallWatchInfo {
    /** The armed tool that has not finished. */
    toolName: string;
    /** Milliseconds since the tool started (arm() reference point). */
    elapsedMs: number;
    /** True on the first threshold hit for this tool instance; later ticks refresh. */
    first: boolean;
}

export interface StallWatcherOptions {
    /**
     * Silence threshold in ms; re-read on every arm/reschedule so a settings
     * change takes effect without a respawn. <= 0 disables the watcher.
     */
    getWarnMs: () => number;
    onStall: (info: StallWatchInfo) => void;
    /** Re-tick cadence while a tool stays stuck. Default 60s (per-minute refresh). */
    refreshMs?: number;
}

export class StallWatcher {
    private toolName: string | null = null;
    private armedAt = 0;
    private fired = false;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private readonly refreshMs: number;

    constructor(private readonly options: StallWatcherOptions) {
        this.refreshMs = options.refreshMs ?? 60000;
    }

    /** Arm for a new tool instance; resets the once-per-tool notify latch. */
    arm(toolName: string): void {
        this.clearTimer();
        this.toolName = toolName;
        this.armedAt = Date.now();
        this.fired = false;
        this.schedule();
    }

    /**
     * Stream/tool activity while armed: restart the silence countdown. The
     * fired latch survives — a tool that goes quiet AGAIN after producing
     * output still only ever warns once (one notification per stuck tool).
     */
    noteActivity(): void {
        if (this.toolName === null) return;
        this.clearTimer();
        this.schedule();
    }

    /** Tool ended / run ended / aborted / process gone: stop watching. */
    disarm(): void {
        this.clearTimer();
        this.toolName = null;
        this.fired = false;
    }

    /** Currently armed tool, or null. Callers discard stale ticks with it. */
    currentTool(): string | null {
        return this.toolName;
    }

    private schedule(): void {
        const warnMs = this.options.getWarnMs();
        if (this.toolName === null || warnMs <= 0) return;
        this.timer = setTimeout(() => this.onTimeout(), warnMs);
    }

    private onTimeout(): void {
        this.timer = null;
        if (this.toolName === null) return;
        const info: StallWatchInfo = {
            toolName: this.toolName,
            elapsedMs: Date.now() - this.armedAt,
            first: !this.fired,
        };
        this.fired = true;
        this.options.onStall(info);
        // Still armed? Keep the stuck tool under observation with per-refresh
        // elapsed-time ticks (no further notifications — fired latch is set).
        this.timer = setTimeout(() => this.onTimeout(), this.refreshMs);
    }

    private clearTimer(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
}
