/**
 * Durable-reply fallback (pure, no Obsidian/DOM).
 *
 * Why: the RPC event stream is normally the source of the final text, but it
 * is not guaranteed to be complete. Prime-agent's `agent_end` is per INTERNAL
 * run, and a trailing continuation can be empty while the real answer was
 * only persisted to the session JSONL. The JSONL is the authoritative record
 * (AGENTS.md P4), so when the event-derived result is empty the host reads
 * the last assistant text this run wrote and shows that instead of a silent
 * "_(no response)_".
 *
 * Gating by timestamp is what keeps this honest: only an assistant message
 * produced at/after the current run started can be adopted. An older reply
 * from a previous turn is never recycled into this one.
 */
export function extractLastAssistantTextSince(raw: string, sinceMs: number): string | null {
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        let entry: any;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.type !== 'message') continue;
        const msg = entry.message;
        if (msg?.role !== 'assistant') continue;
        const ts = typeof msg.timestamp === 'number'
            ? msg.timestamp
            : (typeof entry.timestamp === 'number' ? entry.timestamp : 0);
        if (!ts || ts < sinceMs) continue;
        const content = msg.content;
        let text = '';
        if (typeof content === 'string') {
            text = content;
        } else if (Array.isArray(content)) {
            text = content
                .filter((b: any) => b?.type === 'text' && typeof b.text === 'string' && b.text)
                .map((b: any) => b.text)
                .join('\n');
        }
        const trimmed = text.trim();
        if (trimmed) return trimmed;
    }
    return null;
}