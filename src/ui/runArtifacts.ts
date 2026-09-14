/**
 * runArtifacts — pure filter turning "files touched during a run" into the
 * run card's real-time output list (任务卡 2026-09-10, deliverable C).
 *
 * No Obsidian, no fs: the caller (LLMView) collects {path, mtimeMs} from
 * native vault create/modify events while a run is live; every rule about
 * what counts as an artifact of THIS run lives here, testable offline
 * (scripts/run-artifacts-test.mjs).
 *
 * Rules (card spec):
 * - `.md` only; mtimeMs >= runStartMs (anything older is not this run's work)
 * - inside the roots: AgentOutputs/ recursive + vault-root *.md NON-recursive
 *   (a same-named file in some other folder is NOT a root-level output)
 * - any path segment matching an exclusion directory kills it (.obsidian/,
 *   node_modules/, TaskNotes/, …)
 * - dedupe by path (newest mtime wins), sort by mtime ascending (write order
 *   = display order), cap the visible list; the overflow count is reported
 *   separately so the UI can show "+N" instead of silently truncating.
 */

/** One observed file touch (vault-relative path + modification time in ms). */
export interface ArtifactChange {
    path: string;
    mtimeMs: number;
    /**
     * True when the vault event was a CREATE. Omitted/false means the file
     * already existed and was only modified. Callers that can only observe
     * mtime may leave it undefined; `createdOnly` roots then reject the
     * change, which is the safe default.
     */
    created?: boolean;
}

/**
 * Path-like tokens inside arbitrary tool text, limited to markdown (the only
 * artifact kind the collector keeps). Deliberately permissive about the head
 * (relative, absolute, quoted) — normalization decides what survives.
 */
const TOUCHED_MD_RE = /[A-Za-z0-9_@./~\-]*[\w\-]+\.md\b/g;

/** Bounded scan: tool text can be a whole script; we only need the paths. */
const MAX_TOOL_TEXT = 40000;

/**
 * Paths this tool call mentions — the ownership signal that keeps concurrent
 * runs from claiming each other's files (2026-09-11).
 *
 * Why it is needed: the live collector subscribes to GLOBAL vault events and
 * used to attribute by time window + roots, which is sound only while one run
 * is live. With two panels running, both windows cover both writers, so
 * `example-performance-note.md` (panel B's output) showed up in panel A's
 * card AND in A's persisted conversation record.
 *
 * What it reads (real arg shapes, probed 2026-09-11):
 * - `write`/`edit`: path / file_path / … (PATH_FIELDS in toolPresentation)
 * - `bash`: `{ command }` — the command line usually names its output
 * - `ipython` (prime writes through it): `{ code }` — a Python source string
 *   whose literals carry the path, e.g. `Path('AgentOutputs/x/a.md')`
 * Rather than model each schema, scan every string value in the record: the
 * per-tool schemas are the agent's business, and a false positive is harmless
 * (it can only *add* a path that a vault event also had to fire for).
 */
export function extractTouchedPaths(toolName: string, args: unknown, vaultRoot?: string): string[] {
    const found = new Set<string>();
    const texts: string[] = [];
    const absorb = (record: unknown): void => {
        if (record === null || typeof record !== 'object') return;
        for (const value of Object.values(record as Record<string, unknown>)) {
            if (typeof value === 'string') texts.push(value.slice(0, MAX_TOOL_TEXT));
            else if (value !== null && typeof value === 'object' && !Array.isArray(value)) absorb(value);
        }
    };
    if (typeof args === 'string') texts.push(args.slice(0, MAX_TOOL_TEXT));
    else absorb(args);
    if (texts.length === 0) return [];

    const root = (vaultRoot ?? '').replace(/\/+$/, '');
    for (const text of texts) {
        for (const raw of text.match(TOUCHED_MD_RE) ?? []) {
            let p = raw.replace(/^[\s'"`(\[]+/, '');
            if (p.startsWith('~')) continue;              // outside the vault
            if (p.startsWith('/')) {
                if (!root || !p.startsWith(root + '/')) continue; // /tmp, other repos
                p = p.slice(root.length + 1);
            }
            const rel = normalizeVaultPath(p);
            if (rel) found.add(rel);
        }
    }
    return [...found];
}

/**
 * Write-confirmation shapes seen in tool results, e.g.
 *   written /Users/…/agent-course-example.md 6791
 *   Saved to notes/x.md
 *   已写入 AgentOutputs/…/summary.md
 * Some helpers echo the file they produced even when the tool ARGS never spell
 * the path out (a script that derives the filename from a title) — that echo is
 * the only naming evidence available for such a run, and the vault root only
 * accepts named files.
 */
const WRITE_CONFIRMATION_RE = new RegExp(
    '(?:written|saved|wrote|created|updated|已写入|已保存|写入|保存到|已创建)\\s*[:：]?\\s*["\'`]?([^\\s"\'`()\\[\\]]{1,300}\\.md)\\b',
    'giu');

/**
 * Paths named by WRITE CONFIRMATIONS in one tool result. Deliberately narrower
 * than extractTouchedPaths: tool results also *list* unrelated files (`ls`,
 * `grep`, directory dumps) and none of those were written by this run.
 */
export function extractWriteConfirmations(text: unknown, vaultRoot?: string): string[] {
    if (typeof text !== 'string' || !text) return [];
    const found = new Set<string>();
    const root = (vaultRoot ?? '').replace(/\/+$/, '');
    for (const match of text.slice(0, MAX_TOOL_TEXT).matchAll(WRITE_CONFIRMATION_RE)) {
        let p = match[1];
        if (p.startsWith('~')) continue;
        if (p.startsWith('/')) {
            if (!root || !p.startsWith(root + '/')) continue;   // /tmp, other repos
            p = p.slice(root.length + 1);
        }
        const rel = normalizeVaultPath(p);
        if (rel) found.add(rel);
    }
    return [...found];
}

/**
 * Product-MANIFEST shapes: a run's own scripts reporting the files they (or
 * their readers) produced. Distinct from write confirmations — these carry a
 * path plus a product-ish marker, not a verb:
 *
 *   /Users/…/AgentOutputs/<run>/chunk0.md 24893 bytes; sections: 0 - 5 …
 *   === md-to-deck (DRY-RUN) === file: /Users/…/<note>.md
 *   SOURCE-VERIFY /Users/…/<note>.md RESULT PASS
 *   … 保存为 x.md
 *
 * Why this matters (2026-09-14 incident): the Rauch run's reader fan-out wrote
 * `AgentOutputs/<run>/chunk*.md` through SUBAGENTS, whose tool traffic never
 * reaches this host — the parent's own tool results were the only naming
 * evidence, and they arrived in exactly this shape. Without extracting them the
 * author claimed nothing, the cross-talk fence had nothing to exclude, and a
 * concurrent sibling panel listed those files as its own.
 *
 * Deliberately gated by the marker: a plain listing (`ls`, `grep`, directory
 * dumps) names files without any of these markers and must NOT become a claim —
 * over-claiming is what would let a sibling re-absorb someone else's output.
 */
const MANIFEST_PATTERNS: RegExp[] = [
    // "<path> 24893 bytes" / "<path> 4115 字节" (reader + aggregation reports)
    /([^\s"'`()[\]]{1,300}\.md)\s+\d+\s*(?:bytes|字节)/giu,
    // "file: <path>" (deck pipeline headers)
    /\bfile:\s*([^\s"'`()[\]]{1,300}\.md)/giu,
    // "SOURCE-VERIFY <path> RESULT PASS/FAIL"
    /SOURCE-VERIFY\s+([^\s"'`()[\]]{1,300}\.md)/giu,
    // "保存为 <path>" / "已保存为 <path>"
    /保存为\s*["'`]?([^\s"'`()[\]]{1,300}\.md)/gu,
];

/**
 * Paths named by product manifests inside one tool result. Same normalization
 * as the other extractors: vault-absolute paths lose the root, `~` and paths
 * outside the vault are dropped, garbage never throws.
 */
export function extractProductManifests(text: unknown, vaultRoot?: string): string[] {
    if (typeof text !== 'string' || !text) return [];
    const found = new Set<string>();
    const root = (vaultRoot ?? '').replace(/\/+$/, '');
    const scan = text.slice(0, MAX_TOOL_TEXT);
    for (const pattern of MANIFEST_PATTERNS) {
        // Fresh lastIndex per call: the regexes are module-level and stateful.
        pattern.lastIndex = 0;
        for (const match of scan.matchAll(pattern)) {
            let p = match[1];
            if (p.startsWith('~')) continue;
            if (p.startsWith('/')) {
                if (!root || !p.startsWith(root + '/')) continue;
                p = p.slice(root.length + 1);
            }
            const rel = normalizeVaultPath(p);
            if (rel) found.add(rel);
        }
    }
    return [...found];
}

/**
 * Base names mentioned anywhere in a tool result (a listing line, an aggregate
 * line, a summary). Deliberately basename-only: a result that carries a full
 * path is handled by the path extractors above.
 */
const BARE_MD_RE = /(?:^|[^A-Za-z0-9_@./\-])([A-Za-z0-9_@.\-]{1,120}\.md)(?=[^A-Za-z0-9_@./\-]|$)/gmu;

/** Directory-shaped tokens inside tool ARGS text. The optional leading slash
 *  matters: without it an absolute path loses its root marker and `/tmp/x`
 *  would look like the vault-relative `tmp/x`. */
const DIR_TOKEN_RE = /\/?[A-Za-z0-9_@.\-]+(?:\/[A-Za-z0-9_@.\-]+)*\//gu;

/** Collect every string value (recursively) with a total-length budget. */
function collectStrings(value: unknown, budget = MAX_TOOL_TEXT): string[] {
    const out: string[] = [];
    let left = budget;
    const walk = (v: unknown): void => {
        if (left <= 0) return;
        if (typeof v === 'string') { out.push(v.slice(0, left)); left -= v.length; return; }
        if (v === null || typeof v !== 'object') return;
        for (const child of Object.values(v as Record<string, unknown>)) walk(child);
    };
    walk(value);
    return out;
}

/**
 * PAIRED claims: a single tool call that names a DIRECTORY and some bare `.md`
 * basenames — in its result (a listing it ran) or in its own args (a brief that
 * tells a subagent where to write, e.g. "目录 AgentOutputs/run-x/（文件名
 * chunk_a.md、chunk_b.md）"). Together they reconstruct the full vault path of
 * files the call produced or inventoried — the shape that carries SUBAGENT
 * products, which the host never sees directly.
 *
 * Evidence (live probe, 2026-09-14): the parent's fan-out does exactly this —
 *   args:   bash('ls -l AgentOutputs/<run-dir>/')
 *   result: total 16 / -rw-r--r--@ … 24893 … chunk0.md / -rw-r--r--@ … chunk1.md
 * The sibling panel never names that directory, so these synthesized claims are
 * what let the cross-talk fence exclude the files from IT (2026-09-14 re-run:
 * without them both panels listed all 20 chunks of the Rauch run).
 *
 * Pairing is per tool call (args and result of the SAME call), so an unrelated
 * directory mentioned elsewhere in the transcript cannot absorb a listing.
 */
export function extractPairedClaims(args: unknown, result: unknown, vaultRoot?: string): string[] {
    const argText = collectStrings(args).join('\n');
    const resText = collectStrings(result).join('\n');
    if (!argText || !resText) return [];
    const root = (vaultRoot ?? '').replace(/\/+$/, '');

    const dirs = new Set<string>();
    for (const token of argText.match(DIR_TOKEN_RE) ?? []) {
        let p = token.replace(/\/+$/, '');
        if (p.startsWith('~')) continue;
        // A file token used as a directory prefix ("…/run-y/a.md") contributes
        // its parent instead of inventing "a.md/a.md".
        if (/\.md$/i.test(p)) p = p.slice(0, p.lastIndexOf('/'));
        if (!p) continue;
        // Absolute paths reach us WITHOUT their leading '/' once tokenized
        // ("Users/…/md/AgentOutputs/x"), so cut at the vault root wherever it
        // appears; a token that merely starts with '/' must contain it.
        if (root && p.includes(root + '/')) {
            p = p.slice(p.indexOf(root + '/') + root.length + 1);
        } else if (p.startsWith('/') || (root && p.includes('/' + root + '/'))) {
            continue;                                    // outside the vault
        }
        const rel = normalizeVaultPath(p);
        if (rel) dirs.add(rel);
    }
    if (dirs.size === 0) return [];

    const names = new Set<string>();
    // Names come from the result (a listing) OR from the args themselves (a
    // brief that spells the directory and the file names separately — the
    // 2026-09-14 e2e showed one parent doing exactly that, and the fence could
    // not resolve its files without this half).
    for (const text of [resText, argText]) {
        for (const match of text.matchAll(BARE_MD_RE)) {
            const name = match[1];
            // A name carrying a directory is a path, not a bare basename.
            if (!name || name.includes('/')) continue;
            names.add(name);
        }
    }
    if (names.size === 0 || dirs.size * names.size > 400) return [];

    const out: string[] = [];
    for (const dir of dirs) {
        for (const name of names) {
            const rel = normalizeVaultPath(`${dir}/${name}`);
            if (rel) out.push(rel);
        }
    }
    return [...new Set(out)];
}

/**
 * A watched root. `dir` is vault-relative ('' = the vault root itself).
 * Non-recursive roots match only files directly inside them.
 */
export interface ArtifactRoot {
    dir: string;
    recursive: boolean;
    /**
     * Shared-directory mode: only files the run CREATED count. Set this on
     * roots the rest of the vault also writes to — without it, any file some
     * other process happens to touch inside the run window gets attributed to
     * the run (2026-09-10: `To-read.md`, appended to by the launchd queue
     * monitor, showed up as "本轮产出" for a chat-only run; the same run also
     * surfaced an unrelated note Obsidian had re-saved). Run-scoped roots like
     * AgentOutputs/ keep the looser "created OR modified" rule.
     */
    createdOnly?: boolean;
    /**
     * Shared-NAMESPACE mode: only files THIS run named count — via its tool
     * args or a write confirmation in a tool result. The vault root gets this
     * (2026-09-13), because the window rule cannot tell "I wrote this" from:
     * - "the launchd pipeline wrote this while I happened to be running"
     *   (`daily-digest-*.md`, `AIHot-Digest-*.md` are monitor output), or
     * - "the OTHER panel wrote this".
     * Ownership by naming replaces both heuristics AND the old
     * `conversation_id` frontmatter probe — pipeline notes that never got that
     * marker no longer slip through, and the 1KB head read is gone.
     *
     * Run-scoped directories (AgentOutputs/) deliberately keep the window rule:
     * subagent deliverables are named in the parent's briefs by BASENAME only
     * ("产物写到同目录 x-notes-t2.md"), so a strict naming rule there would
     * drop the deep-research / lit-review deliverables.
     */
    claimedOnly?: boolean;
}

export interface RunArtifactInput {
    changes: ArtifactChange[];
    runStartMs: number;
    roots?: ArtifactRoot[];
    exclusions?: string[];
    cap?: number;
    /**
     * Paths THIS run named (tool args ∪ write confirmations in tool results).
     * Required by `claimedOnly` roots — the vault root accepts nothing else.
     */
    claimedPaths?: string[];
    /**
     * Paths claimed by ANOTHER panel's run (extractTouchedPaths over their tool
     * args) — files this run must not claim. The cross-talk fence: vault events
     * are global, so with two panels running, my window also contains the other
     * panel's writes (2026-09-11: `example-performance-note.md` showed up in
     * the wrong conversation AND in its persisted record).
     *
     * Exclusion beats a "require ownership" gate: it is deterministic (no
     * dependence on which run finishes first) and it never drops a file no
     * run named — those keep the window-based rule.
     */
    excludePaths?: string[];
}

export interface RunArtifactResult {
    /** Vault-relative .md paths, oldest-mtime first, at most `cap` entries. */
    files: string[];
    /** How many additional qualifying files did not fit under the cap. */
    overflow: number;
}

/** Default roots: AgentOutputs/ recursive (run-scoped) + vault root *.md non-recursive (shared). */
export const DEFAULT_ARTIFACT_ROOTS: ArtifactRoot[] = [
    // Run-scoped directory: window rule (created OR modified inside the run).
    { dir: 'AgentOutputs', recursive: true },
    // Shared namespace: created AND named by this run, nothing else.
    { dir: '', recursive: false, createdOnly: true, claimedOnly: true },
];

/** Default excluded directories (any path segment), mirrors the bounded-scan precedent. */
export const DEFAULT_ARTIFACT_EXCLUSIONS: string[] = [
    '.pi-sessions', '.obsidian', '.trash', 'node_modules', '.git',
    'Clippings', 'wiki', 'AgentMemory', 'TaskNotes',
];

const DEFAULT_CAP = 20;

/**
 * Normalize to a clean vault-relative path, or null when the path cannot be
 * interpreted as one (empty, absolute-outside via '..', drive letters).
 * Tolerates './', leading '/', and Windows separators defensively — callers
 * pass TFile.path which is already normalized, but the function must never
 * throw on garbage.
 */
function normalizeVaultPath(raw: string): string | null {
    let p = raw.trim().replace(/\\/g, '/');
    while (p.startsWith('./')) p = p.slice(2);
    if (p.startsWith('/')) p = p.replace(/^\/+/, '');
    if (!p) return null;
    const segments = p.split('/').filter((s) => s.length > 0 && s !== '.');
    if (segments.length === 0) return null;
    // '..' means the file lives above the vault root — never an artifact.
    if (segments.some((s) => s === '..')) return null;
    return segments.join('/');
}

function isInsideRoot(segments: string[], root: ArtifactRoot): boolean {
    const rootDir = normalizeVaultPath(root.dir || '') ?? '';
    if (rootDir === '') {
        // Vault root, non-recursive semantics for the default set: a root
        // entry only ever owns top-level files.
        return segments.length === 1;
    }
    const rootSegments = rootDir.split('/');
    if (segments.length <= rootSegments.length) return false;
    for (let i = 0; i < rootSegments.length; i++) {
        if (segments[i] !== rootSegments[i]) return false;
    }
    if (root.recursive) return true;
    return segments.length === rootSegments.length + 1;
}

/**
 * Filter observed changes down to this run's markdown outputs, newest-touched
 * files never displacing the write-order sort, duplicates collapsed per path.
 * Must never throw: malformed entries are skipped, not fatal.
 */
export function filterRunArtifacts(input: RunArtifactInput): RunArtifactResult {
    const empty: RunArtifactResult = { files: [], overflow: 0 };
    if (!input || typeof input !== 'object') return empty;
    if (typeof input.runStartMs !== 'number' || !Number.isFinite(input.runStartMs)) return empty;
    const changes = Array.isArray(input.changes) ? input.changes : [];
    const roots = Array.isArray(input.roots) && input.roots.length > 0 ? input.roots : DEFAULT_ARTIFACT_ROOTS;
    const exclusions = new Set(Array.isArray(input.exclusions) ? input.exclusions : DEFAULT_ARTIFACT_EXCLUSIONS);
    const cap = Number.isFinite(input.cap) && (input.cap as number) >= 0 ? (input.cap as number) : DEFAULT_CAP;
    const claimed = new Set(
        (Array.isArray(input.claimedPaths) ? input.claimedPaths : [])
            .map((p) => normalizeVaultPath(p))
            .filter((p): p is string => p !== null));
    const excluded = Array.isArray(input.excludePaths) && input.excludePaths.length > 0
        ? new Set(input.excludePaths.map((p) => normalizeVaultPath(p)).filter((p): p is string => p !== null))
        : null;

    // path -> newest mtime seen for it (dedupe keeps the freshest touch).
    const newestTouch = new Map<string, number>();
    for (const change of changes) {
        if (!change || typeof change.path !== 'string' || typeof change.mtimeMs !== 'number') continue;
        if (!Number.isFinite(change.mtimeMs) || change.mtimeMs < input.runStartMs) continue;
        const rel = normalizeVaultPath(change.path);
        if (!rel) continue;
        if (!rel.toLowerCase().endsWith('.md')) continue;
        // Cross-talk fence (multi-panel): a file another panel's run named is
        // theirs, not mine.
        if (excluded && excluded.has(rel)) continue;
        const segments = rel.split('/');
        // The file itself is the last segment; exclusions are DIRECTORY names.
        if (segments.slice(0, -1).some((segment) => exclusions.has(segment))) continue;
        // Per-root admission: `createdOnly` (shared dirs accept creations
        // only) and `claimedOnly` (shared NAMESPACE: the run must have named
        // the file — that is what keeps the launchd pipeline's notes and the
        // sibling panel's notes out of MY list).
        if (!roots.some((root) => root && isInsideRoot(segments, root)
            && (!root.createdOnly || change.created === true)
            && (!root.claimedOnly || claimed.has(rel)))) continue;
        const seen = newestTouch.get(rel);
        if (seen === undefined || change.mtimeMs > seen) newestTouch.set(rel, change.mtimeMs);
    }

    const ordered = Array.from(newestTouch.entries())
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
        .map((entry) => entry[0]);
    const files = ordered.slice(0, cap);
    return { files, overflow: ordered.length - files.length };
}

/** Cap for the per-conversation artifact list persisted by SessionStore. */
export const ARTIFACT_STORE_CAP = 50;

/**
 * Union two vault-relative artifact lists for persistence: `existing` entries
 * keep their order and positions, new `incoming` paths append behind them
 * (old-then-new = production order), each path appears exactly once. On
 * overflow the most recently appended entries survive. Never throws:
 * non-strings and un-normalizable paths are skipped, missing arrays are
 * treated as empty (same discipline as filterRunArtifacts).
 */
export function mergeArtifactLists(
    existing: string[],
    incoming: string[],
    cap: number = ARTIFACT_STORE_CAP,
): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const absorb = (list: unknown): void => {
        if (!Array.isArray(list)) return;
        for (const raw of list) {
            if (typeof raw !== 'string') continue;
            const rel = normalizeVaultPath(raw);
            if (rel !== null && !seen.has(rel)) {
                seen.add(rel);
                out.push(rel);
            }
        }
    };
    absorb(existing);
    absorb(incoming);
    const limit = Number.isFinite(cap) && cap >= 0 ? cap : ARTIFACT_STORE_CAP;
    return out.length > limit ? out.slice(out.length - limit) : out;
}
