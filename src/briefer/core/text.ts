/**
 * Character/text helpers shared by schema validation and prompt building.
 * Lengths are counted in Unicode code points (Array.from), never bytes —
 * task card 验收 2 explicitly requires that.
 */

export function charLength(value: string): number {
    return Array.from(value).length;
}

/** Clamp to at most `max` code points; appends an ellipsis when cut. */
export function clampChars(value: string, max: number): string {
    const chars = Array.from(value);
    if (chars.length <= max) return value;
    if (max <= 1) return chars.slice(0, max).join('');
    return chars.slice(0, max - 1).join('') + '…';
}

/** Last `max` code points — used for tool output tails. */
export function tailChars(value: string, max: number): string {
    const chars = Array.from(value);
    if (chars.length <= max) return value;
    return '…' + chars.slice(chars.length - (max - 1)).join('');
}

export function collapseWhitespace(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
}

/**
 * Reduce inline Markdown to the readable text a single-line card header can
 * show (Render2-Polish). Bold/italic markers, inline-code backticks and
 * `[label](url)` links are removed while their words survive.
 *
 * This is ONLY for the collapsed one-line title. Expanded summaries and
 * explanations keep the raw source and are rendered by Obsidian's
 * `MarkdownRenderer` — never feed this function's output to the body.
 */
export function stripInlineMarkdown(value: string): string {
    let text = String(value || '');
    // Images: ![alt](src) → alt
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    // Links: [label](target) → label
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // Inline code: `code` / ``code`` → code
    text = text.replace(/`([^`\n]*)`/g, '$1');
    // Bold: **x** / __x__
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
    text = text.replace(/__([^_\n]+)__/g, '$1');
    // Italic: *x* / _x_. Word-boundary guarded so `snake_case` survives.
    text = text.replace(/(^|[^\w*])\*(\S(?:[^*\n]*?\S)?)\*(?!\w)/g, '$1$2');
    text = text.replace(/(^|[^\w_])_(\S(?:[^_\n]*?\S)?)_(?!\w)/g, '$1$2');
    // Unbalanced model output: never leak the markers into the header.
    text = text.replace(/\*\*?/g, '').replace(/__/g, '').replace(/`/g, '');
    return collapseWhitespace(text);
}

/**
 * Sentence splitter for Chinese/English summaries. We intentionally do not
 * split on "." unless it ends a word ("v1.2" must stay intact).
 */
export function splitSentences(text: string): string[] {
    const normalized = collapseWhitespace(text);
    if (!normalized) return [];
    const parts: string[] = [];
    let current = '';
    for (let i = 0; i < normalized.length; i++) {
        const ch = normalized[i];
        current += ch;
        const terminal = ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?'
            || (ch === '.' && (i + 1 >= normalized.length || /\s/.test(normalized[i + 1])));
        if (terminal) {
            const trimmed = current.trim();
            if (trimmed) parts.push(trimmed);
            current = '';
        }
    }
    const rest = current.trim();
    if (rest) parts.push(rest);
    return parts;
}

export function countSentences(text: string): number {
    return splitSentences(text).length;
}

/**
 * Force a 2–4 sentence summary ≤160 code points without inventing facts:
 * - >4 sentences → keep the first 4 (within the char cap)
 * - 1 sentence → split at an internal comma/分号 near the middle
 * - >160 chars → cut at a sentence boundary, else hard-cut with an ellipsis
 */
export function normalizeSummaryText(raw: string, maxChars: number): string {
    let text = collapseWhitespace(raw);
    if (!text) return '';
    let sentences = splitSentences(text);
    if (sentences.length <= 1 && charLength(text) > 24) {
        const chars = Array.from(text);
        const midpoint = Math.floor(chars.length / 2);
        let splitAt = -1;
        for (let distance = 0; distance < chars.length && splitAt < 0; distance++) {
            for (const candidate of [midpoint - distance, midpoint + distance]) {
                if (candidate <= 2 || candidate >= chars.length - 2) continue;
                if ('，,；;：:'.indexOf(chars[candidate]) >= 0) { splitAt = candidate; break; }
            }
        }
        if (splitAt > 0) {
            chars[splitAt] = '。';
            text = chars.join('');
            sentences = splitSentences(text);
        }
    }
    if (sentences.length > 4) {
        text = sentences.slice(0, 4).join('');
        sentences = splitSentences(text);
    }
    if (charLength(text) > maxChars) {
        // Prefer cutting at the largest sentence boundary that still fits.
        let kept = '';
        for (const sentence of sentences) {
            if (charLength(kept + sentence) > maxChars) break;
            kept += sentence;
        }
        text = kept || clampChars(text, maxChars);
    }
    return text;
}

/**
 * Extract the first balanced JSON object from model output (tolerates
 * ```json fences and leading/trailing prose). Returns null on failure —
 * callers must fall back, never throw.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
    if (!raw) return null;
    const text = raw.trim();
    const first = text.indexOf('{');
    if (first < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = first; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) {
                try {
                    const parsed = JSON.parse(text.slice(first, i + 1));
                    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                        ? parsed as Record<string, unknown>
                        : null;
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}

export function truncateToChars(value: string, max: number): string {
    const chars = Array.from(value);
    if (chars.length <= max) return value;
    let cut = chars.slice(0, max).join('');
    // Prefer cutting at a newline so the prompt stays readable.
    const lastNewline = cut.lastIndexOf('\n');
    if (lastNewline > max * 0.8) cut = cut.slice(0, lastNewline);
    return cut + '\n（内容已截断）';
}

export function safeString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}
/**
 * Two-line chip presentation text. The REAL clamp is CSS line-clamp (width
 * dependent); this char window keeps the DOM payload small and guarantees
 * `displayText.length < fullText.length` for long suggestions. It must never
 * be used as the stored/clicked value — that is always `fullText`.
 */
export function suggestionDisplayText(text: string, max: number): string {
    const normalized = collapseWhitespace(text || '');
    if (!normalized) return '';
    const chars = Array.from(normalized);
    if (chars.length <= max) return normalized;
    if (max <= 1) return chars.slice(0, max).join('');
    return chars.slice(0, max - 1).join('') + '…';
}
