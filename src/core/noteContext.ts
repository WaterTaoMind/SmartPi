/**
 * noteContext — `@note` / `@note:full` / `@clipboard` prompt expansion.
 *
 * PURE LOGIC: no `obsidian` import, no DOM. The view reads the note/clipboard
 * and hands the sources in; this module only decides what the agent sees and
 * what the chat bubble shows. That split keeps the whole behaviour offline-
 * testable (scripts/note-context-test.mjs).
 *
 * Why a card instead of the old "inject the full note" behaviour: the agent
 * backend can read the vault itself (`read_note` / `read` / `rg`). The prompt
 * only needs the note's IDENTITY (vault-relative path, title, size, metadata,
 * summary) — the agent decides whether to read the body. Explicit full text is
 * opt-in via `@note:full` (or `@clipboard`, which is always the full clipboard).
 */

export interface NoteSource {
    /** Vault-relative path ("dir/note.md") — unique, unlike basenames. */
    path: string;
    basename: string;
    content: string;
    frontmatter: Record<string, unknown>;
    /** File mtime (ms). Optional: buffers/synthetic sources may not have one. */
    mtime?: number;
}

export interface MentionSources {
    note?: NoteSource | null;
    clipboard?: string | null;
}

export interface ResolvedMentions {
    /** What the agent receives (cards / full text / markers substituted). */
    agentText: string;
    /** What the user bubble shows (`📄 basename`, `📋 clipboard`). */
    displayText: string;
    usedNote: boolean;
    usedClipboard: boolean;
}

type MentionKind = 'note' | 'note-full' | 'clipboard';

interface MentionToken {
    start: number;
    end: number;
    raw: string;
    kind: MentionKind;
}

/**
 * Token boundaries:
 *   `@notes`, `@note.md`, `foo@note`  → no match
 *   `@note`, `@note:`, `@note:full`, `@NOTE` → match
 * The extension guard (`.`/`:` followed by a word char) is what keeps file
 * names (`@note.md`) and unknown modes (`@note:outline`) out. Preceding word
 * chars are rejected so "foo@note" (an email-ish fragment) is not a mention.
 */
const TOKEN_RE = /@(note:full|note|clipboard)/gi;

function isWordChar(ch: string): boolean {
    return ch !== '' && /[A-Za-z0-9_]/.test(ch);
}

function findMentions(prompt: string): MentionToken[] {
    const out: MentionToken[] = [];
    TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TOKEN_RE.exec(prompt)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        const next = end < prompt.length ? prompt[end] : '';
        const prev = start > 0 ? prompt[start - 1] : '';
        const nextIsExtension = (next === '.' || next === ':')
            && end + 1 < prompt.length
            && isWordChar(prompt[end + 1]);
        if (isWordChar(prev) || isWordChar(next) || nextIsExtension) {
            // Retry from the next character: the rejected suffix may still
            // contain a valid token start (e.g. "@note:fullx" → no, but cheap).
            TOKEN_RE.lastIndex = start + 1;
            continue;
        }
        const word = match[1].toLowerCase();
        out.push({
            start,
            end,
            raw: match[0],
            kind: word === 'clipboard' ? 'clipboard' : word === 'note:full' ? 'note-full' : 'note',
        });
    }
    return out;
}

export function hasNoteMention(prompt: string): boolean {
    return findMentions(prompt).some((m) => m.kind !== 'clipboard');
}

export function hasClipboardMention(prompt: string): boolean {
    return findMentions(prompt).some((m) => m.kind === 'clipboard');
}

/** Frontmatter value → single-line text; arrays join. Missing → '-'. */
function fieldValue(value: unknown): string {
    if (value === null || value === undefined) return '-';
    if (Array.isArray(value)) {
        const parts = value.map((v) => String(v)).filter((v) => v.length > 0);
        return parts.length ? parts.join(', ') : '-';
    }
    if (typeof value === 'object') {
        try {
            const s = JSON.stringify(value);
            return s && s !== '{}' ? s : '-';
        } catch {
            return '-';
        }
    }
    const s = String(value).trim();
    return s.length ? s : '-';
}

function attr(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

const SUMMARY_CAP = 200;

function clipSummary(text: string): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > SUMMARY_CAP ? flat.slice(0, SUMMARY_CAP) : flat;
}

/**
 * First prose paragraph, skipping frontmatter, headings, fenced code, tables
 * and blockquotes. Deterministic, no LLM: the card's summary fallback.
 */
export function firstProse(content: string): string {
    const lines = content.split(/\r?\n/);
    let i = 0;
    // Leading YAML frontmatter block.
    if (lines.length > 0 && lines[0].trim() === '---') {
        i = 1;
        while (i < lines.length && lines[i].trim() !== '---') i++;
        if (i < lines.length) i++;
    }
    let inFence = false;
    const buffer: string[] = [];
    for (; i < lines.length; i++) {
        const line = lines[i].trim();
        if (/^(```|~~~)/.test(line)) {
            if (!inFence) {
                if (buffer.length) break; // prose paragraph ends at the fence
                inFence = true;
            } else {
                inFence = false;
            }
            continue;
        }
        if (inFence) continue;
        if (!line) {
            if (buffer.length) break;
            continue;
        }
        if (/^#{1,6}(\s|$)/.test(line) || line.startsWith('|') || line.startsWith('>')) {
            if (buffer.length) break;
            continue;
        }
        buffer.push(line.replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, ''));
    }
    return buffer.join(' ').replace(/\s+/g, ' ').trim();
}

function summaryOf(note: NoteSource): string {
    const fmSummary = fieldValue(note.frontmatter ? note.frontmatter.summary : undefined);
    if (fmSummary !== '-') return clipSummary(fmSummary);
    const prose = clipSummary(firstProse(note.content));
    return prose.length ? prose : '-';
}

/**
 * `<note-ref>` card: identity + metadata + summary. Deliberately NO body,
 * NO outline, NO footer — the agent reads the body itself when relevant
 * (`read_note` / `read` / `rg`); `@note:full` is the explicit escape hatch.
 */
export function renderNoteCard(note: NoteSource): string {
    const fm = note.frontmatter || {};
    const head = `<note-ref path="${attr(note.path)}" title="${attr(note.basename)}" chars="${note.content.length}"`
        + (note.mtime !== undefined ? ` modified="${new Date(note.mtime).toISOString()}"` : '')
        + '>';
    return [
        head,
        `type=${fieldValue(fm.type)}`,
        `status=${fieldValue(fm.status)}`,
        `date=${fieldValue(fm.date)}`,
        `tags=${fieldValue(fm.tags)}`,
        `topics=${fieldValue(fm.topics)}`,
        `summary: ${summaryOf(note)}`,
        '</note-ref>',
    ].join('\n');
}

/** `@note:full`: explicit, user-chosen full body — never truncated. */
export function renderNoteFull(note: NoteSource): string {
    return `<note path="${attr(note.path)}" mode="full" chars="${note.content.length}">\n`
        + note.content
        + '\n</note>'
}

/** `@clipboard`: always the complete clipboard — never truncated. */
export function renderClipboard(text: string): string {
    return `<clipboard chars="${text.length}">\n` + text + '\n</clipboard>';
}

/**
 * Expand mentions in ONE pass over the original prompt (never re-scans
 * injected text, so a note body containing `@note` is not expanded again).
 *
 * Index assembly is used instead of `String.replace(re, string)` on purpose:
 * string replacements interpret `$&`, `$'`, `$1` in the replacement, which
 * corrupted the old implementation (a note containing `$&` re-injected the
 * matched token; `$'` duplicated the prompt tail).
 */
export function resolveMentions(prompt: string, sources: MentionSources = {}): ResolvedMentions {
    const note = sources.note || null;
    const clipboard = sources.clipboard;
    const hasClipboard = clipboard !== null && clipboard !== undefined;

    let usedNote = false;
    let usedClipboard = false;
    let seenNote = false;
    let agentText = '';
    let displayText = '';
    let cursor = 0;

    for (const token of findMentions(prompt)) {
        agentText += prompt.slice(cursor, token.start);
        displayText += prompt.slice(cursor, token.start);

        if (token.kind === 'clipboard') {
            if (hasClipboard) {
                usedClipboard = true;
                agentText += renderClipboard(clipboard as string);
                displayText += '📋 clipboard';
            } else {
                agentText += token.raw;
                displayText += token.raw;
            }
        } else if (note) {
            usedNote = true;
            displayText += `📄 ${note.basename}`;
            if (seenNote) {
                // Duplicate reference: link back, never repeat the body.
                agentText += `[[${note.path}]] (same note as above)`;
            } else {
                seenNote = true;
                agentText += token.kind === 'note-full' ? renderNoteFull(note) : renderNoteCard(note);
            }
        } else {
            agentText += token.raw;
            displayText += token.raw;
        }
        cursor = token.end;
    }

    agentText += prompt.slice(cursor);
    displayText += prompt.slice(cursor);

    return { agentText, displayText, usedNote, usedClipboard };
}
