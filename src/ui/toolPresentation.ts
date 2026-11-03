/**
 * toolPresentation — the ONE place where raw tool args become user-facing text.
 *
 * Pure module: no Obsidian, no DOM, no imports — the service layer passes
 * RPC `args` through verbatim (see PiAgentService tool_execution_start) and
 * every display decision lives here, so it is testable offline
 * (scripts/tool-presentation-test.mjs).
 *
 * Hard rules (task card 2026-09-10):
 * - Backend tool names must never leak into user-visible strings. In
 *   particular prime's `ipython` carries Python SOURCE as args with no
 *   stable structure — fabricating a label from it is forbidden, it always
 *   renders the fixed phrase 执行代码.
 * - Degraded input (null / undefined / non-object / missing target field)
 *   must fall back to a safe fixed phrase, never throw, never render
 *   "undefined" or "[object Object]".
 */

/** Budget for the single-line progress label (card spec: bash label ≤ 40 chars). */
const MAX_LABEL = 40;
/** Budget for the optional second-line detail (e.g. bash's full command). */
const MAX_DETAIL = 120;

/**
 * Strip control characters and collapse whitespace: a path or command coming
 * off the wire may contain newlines/tabs that would break the status line.
 */
function sanitize(text: string): string {
    return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** args as a record, or null when it is null/undefined/primitive/array. */
function asRecord(args: unknown): Record<string, unknown> | null {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
    return args as Record<string, unknown>;
}

/** First non-empty string among `keys` in record `rec`, or null. */
function firstStringField(rec: Record<string, unknown> | null, keys: string[]): string | null {
    if (!rec) return null;
    for (const key of keys) {
        const value = rec[key];
        if (typeof value === 'string') {
            const cleaned = sanitize(value);
            if (cleaned) return cleaned;
        }
    }
    return null;
}

/** Path-ish fields first, then filename-ish aliases seen across pi/prime tools. */
const PATH_FIELDS = ['path', 'file_path', 'filepath', 'notePath', 'note_path', 'file', 'filename'];

/** Normalize a display path: windows separators → '/', strip leading './' and '/'. */
function normalizeDisplayPath(p: string): string {
    let s = p.replace(/\\/g, '/');
    while (s.startsWith('./')) s = s.slice(2);
    s = s.replace(/^\/+/, '');
    return s || p;
}

/**
 * Middle-elide `text` to at most `max` characters, keeping the tail — for
 * paths that means the directory start plus the full basename survive:
 *   truncateMiddle('AgentOutputs/2026-09-10-xyz/deep/plan.md', 30)
 *   → 'AgentOutpu…/deep/plan.md'-style (never longer than max).
 */
export function truncateMiddle(text: string, max: number): string {
    const s = sanitize(text);
    if (max <= 0 || !s) return '';
    if (s.length <= max) return s;
    if (max <= 3) {
        // Too tight to fit an ellipsis plus a meaningful head; keep the tail.
        return s.slice(s.length - max);
    }
    // Prefer keeping the last '/'-separated segment (the basename) intact.
    const basename = s.slice(s.lastIndexOf('/') + 1);
    const tail = basename.length > max - 2 ? s.slice(-(max - 2)) : basename;
    const headLen = Math.max(1, max - 1 - tail.length);
    return s.slice(0, headLen) + '…' + tail;
}

/** Plain end-truncation (for whole sentences like a bash command line). */
function truncateEnd(text: string, max: number): string {
    const s = sanitize(text);
    if (max <= 0 || !s) return '';
    if (s.length <= max) return s;
    if (max <= 1) return s.slice(0, max);
    return s.slice(0, max - 1) + '…';
}

/**
 * One Chinese phrase describing what a tool call is doing, safe to render
 * in the run status line. Falls back to the tool name only for genuinely
 * unknown tools (known backends jargon like ipython is all mapped above).
 */
export function toolLabel(toolName: string, args: unknown): string {
    if (typeof toolName !== 'string') return '执行工具';
    const name = toolName.trim().toLowerCase();
    const rec = asRecord(args);
    switch (name) {
        case 'write':
        case 'edit': {
            const p = firstStringField(rec, PATH_FIELDS);
            return p ? `写入 ${truncateMiddle(normalizeDisplayPath(p), MAX_LABEL)}` : '写入笔记';
        }
        case 'read':
        case 'read_note': {
            const p = firstStringField(rec, PATH_FIELDS);
            return p ? `读取 ${truncateMiddle(normalizeDisplayPath(p), MAX_LABEL)}` : '读取笔记';
        }
        case 'grep':
        case 'find':
        case 'ls':
        case 'search_vault': {
            const k = firstStringField(rec, ['pattern', 'query', 'keyword', 'search', 'glob', 'path']);
            return k ? `检索 ${truncateMiddle(k, MAX_LABEL)}` : '检索文件';
        }
        case 'bash': {
            const cmd = firstStringField(rec, ['command', 'cmd']);
            if (!cmd) return '执行命令';
            const firstWord = cmd.split(' ')[0];
            return truncateMiddle(`执行 ${firstWord}`, MAX_LABEL);
        }
        case 'ipython':
            // args is Python source without any stable structure — fabricating
            // a semantic label from it is explicitly forbidden. Fixed phrase.
            return '执行代码';
        case 'subagent':
            return '启动子代理';
        case 'ask_user_question':
            return '向用户提问';
        default: {
            const cleaned = sanitize(toolName);
            // Unknown tool: show its name (it is all we know), length-bounded.
            return cleaned ? truncateMiddle(cleaned, MAX_LABEL) : '执行工具';
        }
    }
}

/**
 * Optional second-line detail for contexts that can show more (currently
 * unrendered — the history-side card will consume it). undefined = nothing
 * meaningful to add. Never derived from ipython's source args.
 */
export function toolDetail(toolName: string, args: unknown): string | undefined {
    if (typeof toolName !== 'string') return undefined;
    const name = toolName.trim().toLowerCase();
    const rec = asRecord(args);
    switch (name) {
        case 'bash': {
            const cmd = firstStringField(rec, ['command', 'cmd']);
            return cmd ? truncateEnd(cmd, MAX_DETAIL) : undefined;
        }
        case 'write':
        case 'edit':
        case 'read':
        case 'read_note': {
            const p = firstStringField(rec, PATH_FIELDS);
            return p ? truncateMiddle(normalizeDisplayPath(p), MAX_DETAIL) : undefined;
        }
        case 'grep':
        case 'find':
        case 'ls':
        case 'search_vault': {
            const k = firstStringField(rec, ['pattern', 'query', 'keyword', 'search', 'glob', 'path']);
            return k ? truncateEnd(k, MAX_DETAIL) : undefined;
        }
        default:
            return undefined;
    }
}

/**
 * Elapsed time for a long-running tool, rendered on the run card's status
 * line (2026-11-03, from the session audit: a 2–7 minute md2svg step showed
 * only「⚙ 执行代码」, looked dead, and the user re-sent the same prompt three
 * times). Seconds matter here — "已 1 分 05 秒" is the difference between
 * "alive" and "hung" — so this is deliberately finer-grained than the task
 * board's minute-level formatElapsed.
 *
 * Pure and total: non-finite / negative input degrades to「0 秒」.
 */
export function formatToolElapsed(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '0 秒';
    const total = Math.floor(ms / 1000);
    if (total < 60) return `${total} 秒`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes} 分 ${String(total % 60).padStart(2, '0')} 秒`;
    return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}
