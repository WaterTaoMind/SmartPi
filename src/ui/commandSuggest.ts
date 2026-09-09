import type { AgentCommand } from '../core/types';

/**
 * Pure logic behind the inline "/" slash-command suggestion popup.
 *
 * Deliberately free of Obsidian and DOM imports so it can be unit-tested
 * offline (`node scripts/command-suggest-test.mjs`) — the popup component
 * only consumes these three functions.
 */

/** The `/token` the caret currently sits in, ready to be replaced. */
export interface SlashTrigger {
    /** Index where the token starts (the '/' itself, inclusive). */
    start: number;
    /** Index where the token ends (the caret position, exclusive). */
    end: number;
    /** Text between '/' and the caret — the filter query ('' right after '/'). */
    query: string;
}

export interface AppliedCommand {
    text: string;
    caret: number;
}

/** Default cap on visible candidates (popup is a peek, not a listing). */
export const DEFAULT_SUGGEST_LIMIT = 20;

// Chars that separate words inside command names (skill:read-paper,
// literature-review, snake_case...) — a query starting after one of these
// counts as a word-boundary hit, ranked above a plain substring hit.
const BOUNDARY_CHARS = /[\s:./_\-]/;

/**
 * Inspect the token the caret sits in (from the previous whitespace/newline
 * up to the caret). Returns the trigger only when that token starts with '/'
 * and contains no whitespace; otherwise null (nothing to suggest).
 *
 * The token ends AT the caret, so a mid-token caret ("/li|st") still
 * triggers with query "li" — insertion leaves the tail after the caret.
 */
export function findSlashTrigger(text: string, caret: number): SlashTrigger | null {
    if (caret < 0 || caret > text.length) return null;
    let start = caret;
    while (start > 0 && !/\s/.test(text.charAt(start - 1))) {
        start--;
    }
    const token = text.slice(start, caret);
    if (!token.startsWith('/')) return null;
    if (/\s/.test(token)) return null; // belt and braces: cannot happen by construction
    return { start, end: caret, query: token.slice(1) };
}

function matchRank(name: string, loweredQuery: string): number {
    const lower = name.toLowerCase();
    if (lower.startsWith(loweredQuery)) return 0; // prefix
    let idx = lower.indexOf(loweredQuery, 1);
    while (idx !== -1) {
        if (BOUNDARY_CHARS.test(name.charAt(idx - 1))) return 1; // word boundary
        idx = lower.indexOf(loweredQuery, idx + 1);
    }
    return lower.indexOf(loweredQuery) !== -1 ? 2 : -1; // substring / no match
}

/**
 * Case-insensitive filter over command names: prefix hits > word-boundary
 * hits > substring hits, ties broken by name (lexicographic, deterministic).
 * An empty query ranks everything 0, i.e. plain alphabetical order; the
 * first `limit` entries are returned.
 */
export function filterCommands(
    commands: AgentCommand[],
    query: string,
    limit: number = DEFAULT_SUGGEST_LIMIT
): AgentCommand[] {
    const q = query.toLowerCase();
    const hits: { command: AgentCommand; rank: number }[] = [];
    for (const command of commands) {
        const rank = q.length === 0 ? 0 : matchRank(command.name, q);
        if (rank !== -1) hits.push({ command, rank });
    }
    hits.sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.command.name < b.command.name) return -1;
        if (a.command.name > b.command.name) return 1;
        return 0;
    });
    return hits.slice(0, Math.max(0, limit)).map((h) => h.command);
}

/**
 * Replace the trigger range with "/<commandName> " (trailing space so the
 * user can type arguments immediately); the new caret lands AFTER that space.
 */
export function applyCommand(
    text: string,
    caret: number,
    trigger: SlashTrigger,
    commandName: string
): AppliedCommand {
    const inserted = `/${commandName} `;
    // trigger.end is authoritative (caret kept for API symmetry).
    const end = Math.max(trigger.end, trigger.start);
    const next = text.slice(0, trigger.start) + inserted + text.slice(end);
    return { text: next, caret: trigger.start + inserted.length };
}
