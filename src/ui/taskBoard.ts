/**
 * Task board projection — pure logic, no Obsidian / DOM / network.
 *
 * "What is running right now, who is waiting on me, what just finished" had
 * no home before 2026-11-03: notifications were the only trace of a run, and
 * they disappeared with the toast. This module turns per-panel, in-memory
 * snapshots (LLMView.getTaskSnapshot) into the three groups the native
 * status-bar item and the task Modal render.
 *
 * Scope decision (task card): only LIVE agent work. Vault-wide state
 * (decisions / staging / candidates / this week's output) belongs to
 * Today.md and Ops.base — not here.
 *
 * Kept pure so every rule — ordering, the 10-minute recent window, the
 * elapsed-text thresholds — is asserted offline (scripts/task-board-test.mjs).
 */

export interface TaskSnapshot {
    panelId: string;
    conversationLabel: string;
    backend: 'pi' | 'prime';
    model: string;
    busy: boolean;
    runStartedAt: number | null;
    currentTool: string | null;
    queued: number;
    awaitingDecision: boolean;
    decisionSince: number | null;
    artifactCount: number;
    lastFinishedAt: number | null;
    /** Panel tab is gone but its agent is still working (可见不可接管). */
    detached: boolean;
}

export interface TaskRow extends TaskSnapshot {
    /** Elapsed is row-specific: waiting → since the card opened, running →
     *  since the run started, recent → since it finished. */
    elapsedMs: number;
    elapsedText: string;
}

export interface TaskBoardRows {
    /** Blocked on the human — oldest first (most urgent on top). */
    waiting: TaskRow[];
    /** Working — oldest run first. */
    running: TaskRow[];
    /** Finished within the recent window — newest first, capped. */
    recent: TaskRow[];
}

/** A finished run stays visible for this long, then the row disappears. */
export const RECENT_WINDOW_MS = 10 * 60 * 1000;
export const RECENT_MAX = 10;

/** `<60s → 刚刚`, `<60m → N 分钟`, else `N 小时` (59s/60s/59m/60m boundaries). */
export function formatElapsed(ms: number): string {
    if (!Number.isFinite(ms) || ms < 60_000) return '刚刚';
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 60) return `${minutes} 分钟`;
    return `${Math.floor(minutes / 60)} 小时`;
}

function rowOf(snapshot: TaskSnapshot, now: number, since: number): TaskRow {
    // Clamp: clock skew / a snapshot stamped a moment in the future must not
    // print a negative duration.
    const elapsedMs = Math.max(0, now - since);
    return { ...snapshot, elapsedMs, elapsedText: formatElapsed(elapsedMs) };
}

/**
 * Group snapshots. `busy` is authoritative for "alive" (the plugin overlays
 * `service.isBusy()` so a detached panel's row is never stale); `recent`
 * only holds runs whose finish time is still inside the window.
 */
export function buildTaskRows(snapshots: TaskSnapshot[], now: number): TaskBoardRows {
    const waiting: TaskRow[] = [];
    const running: TaskRow[] = [];
    const recent: TaskRow[] = [];

    for (const s of snapshots) {
        if (s.busy) {
            if (s.awaitingDecision) {
                waiting.push(rowOf(s, now, s.decisionSince ?? s.runStartedAt ?? now));
            } else {
                running.push(rowOf(s, now, s.runStartedAt ?? now));
            }
            continue;
        }
        if (s.lastFinishedAt === null) continue;
        const age = now - s.lastFinishedAt;
        if (age < 0 || age > RECENT_WINDOW_MS) continue;
        recent.push(rowOf(s, now, s.lastFinishedAt));
    }

    // Oldest first for both live groups: elapsed = now - since, so descending
    // elapsed means ascending `since`. panelId breaks ties deterministically.
    const byOldest = (a: TaskRow, b: TaskRow) =>
        b.elapsedMs - a.elapsedMs || a.panelId.localeCompare(b.panelId);
    waiting.sort(byOldest);
    running.sort(byOldest);
    // Newest finish first (smallest elapsed), cap the list.
    recent.sort((a, b) => a.elapsedMs - b.elapsedMs || a.panelId.localeCompare(b.panelId));

    return { waiting, running, recent: recent.slice(0, RECENT_MAX) };
}

/**
 * Status-bar label. Any live work (running OR waiting) counts as 运行中 —
 * a panel parked on a decision card is still a live run, and "0 运行中 ·
 * 1 待决策" would read as if nothing were happening. Only the truly idle
 * state collapses to the plugin name.
 */
export function formatStatusBar(rows: TaskBoardRows): string {
    const live = rows.running.length + rows.waiting.length;
    if (live === 0) return '🤖 SmartPi';
    let text = `🤖 ${live} 运行中`;
    if (rows.waiting.length > 0) text += ` · ${rows.waiting.length} 待决策`;
    return text;
}

/** Row line for the Modal: `「会话名」 · pi/model · 已运行 3 分钟 · …`. */
export function formatTaskRow(row: TaskRow): string {
    const parts: string[] = [
        `「${row.conversationLabel}」`,
        `${row.backend}/${row.model}`,
    ];
    if (row.busy) {
        parts.push(`已运行 ${row.elapsedText}`);
        if (row.currentTool) parts.push(row.currentTool);
        if (row.queued > 0) parts.push(`队列 ${row.queued}`);
    } else {
        // "刚刚前结束" reads wrong — the sub-minute case is its own phrase.
        parts.push(row.elapsedMs < 60_000 ? '刚结束' : `${row.elapsedText}前结束`);
        if (row.artifactCount > 0) parts.push(`${row.artifactCount} 个产出`);
    }
    if (row.detached) parts.push('后台运行 · 面板已关闭');
    return parts.join(' · ');
}
