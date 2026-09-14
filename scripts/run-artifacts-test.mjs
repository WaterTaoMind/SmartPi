#!/usr/bin/env node
/**
 * run-artifacts-test.mjs — deterministic harness for src/ui/runArtifacts.ts
 * (the pure "files touched this run" filter behind the run card's live
 * output list).
 *
 * Repo tradition: no test framework — `npm run build` + script harnesses.
 * Everything is synthetic input; nothing touches the vault.
 *
 * Acceptance (task card 2026-09-10, item 3): exit 0 with "cases=N" (N >= 10)
 * then "ALL PASS". Covers mtime cutoff, .md-only, all nine exclusion dirs,
 * outside-roots, duplicate collapse, cap + overflow, mtime-ascending order,
 * empty/garbage input, vault-root non-recursion, path normalization.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-runartifacts-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'ui', 'runArtifacts.ts'))};\n`);
const bundlePath = path.join(tmp, 'runArtifacts.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const { filterRunArtifacts, mergeArtifactLists, extractTouchedPaths, extractWriteConfirmations, extractProductManifests, extractPairedClaims, ARTIFACT_STORE_CAP,
    DEFAULT_ARTIFACT_ROOTS, DEFAULT_ARTIFACT_EXCLUSIONS } =
    createRequire(bundlePath)(bundlePath);

let passed = 0;
let failed = 0;
const results = [];
function check(name, cond, detail) {
    if (cond) { passed++; results.push(`PASS ${name}`); }
    else { failed++; results.push(`FAIL ${name}${detail !== undefined ? ' — got: ' + JSON.stringify(detail) : ''}`); }
}

const T0 = 1_000_000;            // runStartMs
const at = (ms) => T0 + ms;
/**
 * Default harness run: a run that NAMED every file it touched (the ordinary
 * case). filterRunArtifacts admits only named files now, so naming cases pass
 * their own `claimedPaths` — including `[]` for "named nothing".
 */
const run = (changes, extra = {}) => {
    const { claimedPaths, ...rest } = extra;
    return filterRunArtifacts({
        changes,
        runStartMs: T0,
        // Default: named everything it touched. Pass claimedPaths (e.g. []) to
        // test the "named nothing" side.
        // Null-safe: the garbage-input case feeds junk entries on purpose.
        claimedPaths: claimedPaths ?? changes.map((c) => (c && typeof c === 'object' ? c.path : '')),
        ...rest,
    });
};
/** A run that NAMED these paths (tool args / write confirmations). */
const claim = (...paths) => ({ claimedPaths: paths });
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ① mtimeMs < runStartMs excluded (and === boundary kept)
check('mtime-cutoff', eq(
    run([{ path: 'AgentOutputs/old.md', mtimeMs: T0 - 1 },
         { path: 'AgentOutputs/boundary.md', mtimeMs: T0 },
         { path: 'AgentOutputs/new.md', mtimeMs: at(5) }]).files,
    ['AgentOutputs/boundary.md', 'AgentOutputs/new.md']));

// ② non-.md excluded (incl. dotfiles with other extensions)
check('md-only', eq(
    run([{ path: 'AgentOutputs/notes.md', mtimeMs: at(1) },
         { path: 'AgentOutputs/data.json', mtimeMs: at(2) },
         { path: 'AgentOutputs/script.py', mtimeMs: at(3) },
         { path: 'AgentOutputs/UPPER.MD', mtimeMs: at(4) }]).files,
    ['AgentOutputs/notes.md', 'AgentOutputs/UPPER.MD']));

// ③ all nine default exclusion dirs: none qualify, even inside AgentOutputs
const exclHits = DEFAULT_ARTIFACT_EXCLUSIONS.map((dir) =>
    run([{ path: `AgentOutputs/${dir}/x.md`, mtimeMs: at(1) },
         { path: `${dir}/y.md`, mtimeMs: at(1) }]).files.length);
check('nine-exclusion-dirs',
    DEFAULT_ARTIFACT_EXCLUSIONS.length === 9 && exclHits.every((n) => n === 0), exclHits);

// ④ outside the roots not selected (random folder, nested root-name folder)
check('outside-roots', eq(
    run([{ path: 'Projects/notes.md', mtimeMs: at(1) },
         { path: 'sub/AgentOutputs/sneaky.md', mtimeMs: at(2) }]).files,
    []));

// ⑤ duplicate paths collapse to one entry (newest mtime wins for ordering)
check('dedupe-path', eq(
    run([{ path: 'AgentOutputs/a.md', mtimeMs: at(9) },
         { path: 'AgentOutputs/b.md', mtimeMs: at(2) },
         { path: 'AgentOutputs/a.md', mtimeMs: at(3) }]).files,
    ['AgentOutputs/b.md', 'AgentOutputs/a.md']));

// ⑥ cap takes effect and overflow counts exactly
{
    const many = [];
    for (let i = 0; i < 25; i++) many.push({ path: `AgentOutputs/f${String(i).padStart(2, '0')}.md`, mtimeMs: at(i) });
    const capped = run(many, { cap: 20 });
    check('cap-20-overflow-5',
        capped.files.length === 20 && capped.overflow === 5
            && capped.files[0] === 'AgentOutputs/f00.md' && capped.files[19] === 'AgentOutputs/f19.md',
        capped);
    const tiny = run(many, { cap: 2 });
    check('cap-small-overflow', tiny.files.length === 2 && tiny.overflow === 23, tiny.files.length);
    check('cap-zero', run(many, { cap: 0 }).files.length === 0 && run(many, { cap: 0 }).overflow === 25);
}

// ⑦ mtime ascending order (write order = display order, deep nested included).
// The root-level entry is named, as the shared root now requires.
check('mtime-ascending', eq(
    run([{ path: 'AgentOutputs/2026-09-10-run/deep/third.md', mtimeMs: at(30) },
         { path: 'plan.md', mtimeMs: at(10), created: true },
         { path: 'AgentOutputs/second.md', mtimeMs: at(20) }]).files,
    ['plan.md', 'AgentOutputs/second.md', 'AgentOutputs/2026-09-10-run/deep/third.md']));

// ⑧ empty / garbage input: empty result, never throws
check('empty-input', eq(run([]), { files: [], overflow: 0 }));
check('garbage-input-no-throw', (() => {
    try {
        const r = run([null, undefined, 42, { path: 42 }, { mtimeMs: 5 }, { path: 'a.md', mtimeMs: NaN },
            { path: '   ' }, { path: '../escape.md', mtimeMs: at(1) }]);
        return eq(r, { files: [], overflow: 0 });
    } catch (e) { return false; }
})());
check('missing-runStartMs-safe', eq(
    filterRunArtifacts({ changes: [{ path: 'plan.md', mtimeMs: at(1) }] }), { files: [], overflow: 0 }));

// ⑨ vault root is NON-recursive: a same-named file in a subdir never qualifies
// (the root entry is named; the nested one is outside every root anyway)
check('root-nonrecursive', eq(
    run([{ path: 'plan.md', mtimeMs: at(1), created: true },
         { path: 'notes/plan.md', mtimeMs: at(2), created: true }],
        claim('plan.md')).files,
    ['plan.md']));

// ⑨b shared-root rule v2 (2026-09-13): the vault root is a shared NAMESPACE
// (launchd monitors, Obsidian plugins, OTHER panels all write there), so it
// accepts only files this run CREATED and NAMED. Naming beats the old
// `conversation_id` probe: pipeline notes without that marker (Gmail-Digest…)
// can no longer slip in, and a sibling panel's note cannot either.
check('root-created-and-named-accepted', eq(
    run([{ path: '2026-09-10-dated-note.md', mtimeMs: at(1), created: true }],
        claim('2026-09-10-dated-note.md')).files,
    ['2026-09-10-dated-note.md']));
check('root-created-but-unnamed-rejected', eq(
    run([{ path: 'daily-digest-2026-09-12.md', mtimeMs: at(1), created: true }], { claimedPaths: [] }).files, []));
check('root-unnamed-other-panel-note-rejected', eq(
    run([{ path: 'agent-course-example.md', mtimeMs: at(1), created: true }], { claimedPaths: [] }).files, []));
check('root-named-but-modified-rejected', eq(
    run([{ path: 'To-read.md', mtimeMs: at(1), created: false }], claim('To-read.md')).files, []));
check('root-named-but-created-undefined-rejected', eq(
    run([{ path: 'To-read.md', mtimeMs: at(1) }], claim('To-read.md')).files, []));
// run-scoped directory keeps the WINDOW rule: subagent deliverables are named
// in the parent briefs by basename only, so naming must NOT gate AgentOutputs
check('run-scoped-unnamed-still-accepted', eq(
    run([{ path: 'AgentOutputs/run/a.md', mtimeMs: at(1), created: true }]).files,
    ['AgentOutputs/run/a.md']));
// run-scoped roots keep the looser rule: re-writing an AgentOutputs file the
// run itself created earlier is still this run's work
check('run-scoped-modified-accepted', eq(
    run([{ path: 'AgentOutputs/run/a.md', mtimeMs: at(1), created: false }]).files,
    ['AgentOutputs/run/a.md']));

// ⑩ paths arrive normalized as vault-relative regardless of messy input
check('path-normalized', eq(
    run([{ path: './AgentOutputs/a.md', mtimeMs: at(1) },
         { path: '/AgentOutputs/b.md', mtimeMs: at(2) },
         { path: 'AgentOutputs//c.md', mtimeMs: at(3) },
         { path: 'AgentOutputs\\sub\\d.md', mtimeMs: at(4) }]).files,
    ['AgentOutputs/a.md', 'AgentOutputs/b.md', 'AgentOutputs/c.md', 'AgentOutputs/sub/d.md']));

// extra: custom roots honored (e.g. summaries/ non-recursive)
check('custom-roots', eq(
    run([{ path: 'summaries/one.md', mtimeMs: at(1) },
         { path: 'summaries/deep/two.md', mtimeMs: at(2) }],
        { roots: [{ dir: 'summaries/', recursive: false }] }).files,
    ['summaries/one.md']));

// extra: defaults are exported and match the card spec
check('defaults-shape',
    DEFAULT_ARTIFACT_ROOTS.length === 2 && DEFAULT_ARTIFACT_ROOTS[0].dir === 'AgentOutputs'
        && DEFAULT_ARTIFACT_ROOTS[0].recursive === true
        && DEFAULT_ARTIFACT_ROOTS[1].dir === '' && DEFAULT_ARTIFACT_ROOTS[1].recursive === false
        // The shared vault root must stay created-only; naming is required of
        // EVERY root now (allow-list), so no per-root flag exists any more.
        && DEFAULT_ARTIFACT_ROOTS[1].createdOnly === true
        && DEFAULT_ARTIFACT_ROOTS.every((r) => r.claimedOnly === undefined));

// ---------------------------------------------------------------------------
// mergeArtifactLists — the SessionStore union (task card 历史会话保留产出清单)
// ---------------------------------------------------------------------------

// ⑪ union dedupe: a path present in both lists appears exactly once
check('merge-union-dedupe', eq(
    mergeArtifactLists(['AgentOutputs/a.md', 'plan.md'], ['plan.md', 'AgentOutputs/b.md']),
    ['AgentOutputs/a.md', 'plan.md', 'AgentOutputs/b.md']));

// ⑫ two runs with disjoint paths: stable order, old list first
check('merge-order-old-first', eq(
    mergeArtifactLists(['run1.md'], ['run2.md', 'run3.md']),
    ['run1.md', 'run2.md', 'run3.md']));

// ⑬ overflow trims from the FRONT: the most recently appended survive
{
    const existing = Array.from({ length: 40 }, (_, i) => `AgentOutputs/e${String(i).padStart(2, '0')}.md`);
    const incoming = Array.from({ length: 20 }, (_, i) => `AgentOutputs/n${String(i).padStart(2, '0')}.md`);
    const m = mergeArtifactLists(existing, incoming);
    check('merge-cap-keeps-recent',
        ARTIFACT_STORE_CAP === 50 && m.length === 50
            && m[0] === 'AgentOutputs/e10.md' && m[m.length - 1] === 'AgentOutputs/n19.md',
        [m.length, m[0], m[m.length - 1]]);
}

// ⑭ empty inputs → empty result, never throws (incl. garbage / non-arrays)
check('merge-empty', eq(mergeArtifactLists([], []), []));
check('merge-garbage-safe', (() => {
    try {
        return eq(mergeArtifactLists([null, 42, '   ', '../escape.md', 'ok.md'], undefined), ['ok.md'])
            && eq(mergeArtifactLists([''], ['']), []);
    } catch { return false; }
})());

// ⑮ duplicates WITHIN a single input collapse to one entry
check('merge-intra-dedupe', eq(
    mergeArtifactLists(['a.md', 'a.md', 'b.md'], ['b.md', 'b.md', 'a.md']),
    ['a.md', 'b.md']));

// extra: custom cap honored, keeps the tail
check('merge-custom-cap', eq(
    mergeArtifactLists(['a.md', 'b.md'], ['c.md'], 2), ['b.md', 'c.md']));

// ⑬ extractTouchedPaths — the ownership signal behind concurrent-panel
// attribution (2026-09-11).
const VAULT = '/Users/demo/example-vault';
check('extract-write-path-field', eq(
    extractTouchedPaths('write', { file_path: 'AgentOutputs/x/a.md' }),
    ['AgentOutputs/x/a.md']));
check('extract-ipython-source-literal', eq(
    extractTouchedPaths('ipython', { code: "from pathlib import Path\np = Path('AgentOutputs/2026-09-11-x/a.md')\np.write_text('ok')" }),
    ['AgentOutputs/2026-09-11-x/a.md']));
check('extract-bash-command', eq(
    extractTouchedPaths('bash', { command: "node md2svg.sh --out 'notes/b.md' /tmp/scratch.md" }),
    ['notes/b.md']));
check('extract-absolute-vault-path-becomes-relative', eq(
    extractTouchedPaths('ipython', { code: `bash('${VAULT}/AgentOutputs/x/c.md')` }, VAULT),
    ['AgentOutputs/x/c.md']));
check('extract-drops-paths-outside-vault', eq(
    extractTouchedPaths('ipython', { code: `open('${VAULT}/../other/d.md')` }, VAULT), []));
check('extract-drops-non-markdown', eq(
    extractTouchedPaths('bash', { command: 'cp a.png b.svg c.txt' }), []));
check('extract-garbage-safe', eq(
    [extractTouchedPaths('ipython', null), extractTouchedPaths('bash', 'raw string with x/y.md'),
     extractTouchedPaths('write', { nested: { path: 'i/j.md' } })],
    [[], ['x/y.md'], ['i/j.md']]));

// ⑬b write confirmations — the naming evidence that rescues a write helper
// whose args never spelled the path out (title-derived filenames).
check('confirm-absolute-path', eq(
    extractWriteConfirmations('written /Users/demo/example-vault/x.md 6791', '/Users/demo/example-vault'),
    ['x.md']));
check('confirm-relative-and-chinese', eq(
    extractWriteConfirmations('已写入 AgentOutputs/run/summary.md（4336 字节）'),
    ['AgentOutputs/run/summary.md']));
check('confirm-without-path-is-empty', eq(
    extractWriteConfirmations('written 7617 summary 汉字+字符数: 73'), []));
check('confirm-outside-vault-rejected', eq(
    extractWriteConfirmations('written /tmp/scratch.md 12', '/Users/demo/example-vault'), []));
check('confirm-non-markdown-ignored', eq(
    extractWriteConfirmations('written /Users/demo/example-vault/a.svg 9', '/Users/demo/example-vault'), []));
check('confirm-garbage-safe', eq(
    [extractWriteConfirmations(null), extractWriteConfirmations(12345), extractWriteConfirmations('')],
    [[], [], []]));

// ⑬c product manifests — the naming evidence for SUBAGENT products: the
// children's own traffic never reaches the host, so the parent's aggregation
// output (path + marker) is the only claim. Real samples from the 2026-09-14
// incident are the first two cases.
check('manifest-bytes-line', eq(
    extractProductManifests('…/AgentOutputs/2026-09-13-run/chunk0.md 24893 bytes; sections: 0 - 5'),
    ['…/AgentOutputs/2026-09-13-run/chunk0.md'].map((p) => p)));
check('manifest-absolute-and-summary', eq(
    extractProductManifests('… /Users/demo/example-vault/AgentOutputs/r/chunk3.summary.md 4115 bytes', '/Users/demo/example-vault'),
    ['AgentOutputs/r/chunk3.summary.md']));
check('manifest-file-header', eq(
    extractProductManifests('=== md-to-deck (DRY-RUN) === file: /Users/demo/example-vault/flow.md separators: 2 -> 22', '/Users/demo/example-vault'),
    ['flow.md']));
check('manifest-source-verify', eq(
    extractProductManifests('SOURCE-VERIFY /Users/demo/example-vault/note.md RESULT PASS findings=0', '/Users/demo/example-vault'),
    ['note.md']));
check('manifest-chinese-saved-as', eq(
    extractProductManifests('导出完成，保存为 AgentOutputs/r/summary.md'), ['AgentOutputs/r/summary.md']));
// Negative: a plain listing must NOT become a claim (over-claiming is what lets
// a sibling re-absorb someone else's output).
check('manifest-ls-line-rejected', eq(
    extractProductManifests('-rw-r--r--  1 hui  staff  4115 Sep 13 23:10 chunk3.summary.md'), []));
check('manifest-bare-listing-rejected', eq(
    extractProductManifests('chunk0.md\nchunk1.md\nchunk2.md'), []));
check('manifest-outside-vault-rejected', eq(
    extractProductManifests('/tmp/scratch.md 12 bytes', '/Users/demo/example-vault'), []));
check('manifest-garbage-safe', eq(
    [extractProductManifests(null), extractProductManifests(42), extractProductManifests('')], [[], [], []]));

// ⑬d paired claims — args name a DIRECTORY, the SAME call's result lists bare
// basenames: the shape that carries subagent products (live probe 2026-09-14).
check('paired-dir-in-args-basenames-in-result', eq(
    extractPairedClaims(
        { code: "h = await bash('ls -l AgentOutputs/run-x/')\nprint(h)" },
        // NOTE: real newlines in the fixture — the listing parser needs the
        // separator between a name and the next line.
        { content: [{ type: 'text', text: 'total 16\n-rw-r--r--@ 1 u staff 24893 Sep 13 23:10 chunk0.md\n-rw-r--r--@ 1 u staff 9 Sep 13 23:11 chunk1.md\n' }] },
        '/Users/demo/example-vault'),
    ['AgentOutputs/run-x/chunk0.md', 'AgentOutputs/run-x/chunk1.md']));
// Both halves may live in the ARGS: a brief that names the directory and the
// files separately is how a fan-out tells its readers where to write.
check('paired-dir-and-names-both-in-args', eq(
    extractPairedClaims(
        { task: '写两个文件到目录 AgentOutputs/run-z/（文件名 chunk_a.md、chunk_b.md，各一行内容）' },
        { content: [{ type: 'text', text: 'spawned ok' }] },
        '/Users/demo/example-vault'),
    ['AgentOutputs/run-z/chunk_a.md', 'AgentOutputs/run-z/chunk_b.md']));
check('paired-absolute-args-dir', eq(
    extractPairedClaims(
        "open('/Users/demo/example-vault/AgentOutputs/run-y/a.md','w')",
        'a.md b.md',
        '/Users/demo/example-vault'),
    ['AgentOutputs/run-y/a.md', 'AgentOutputs/run-y/b.md']));
// Negative: no directory in args → nothing to pair (a bare listing stays ignored)
check('paired-no-dir-in-args', eq(
    extractPairedClaims({ code: 'print(open("notes.md").read())' }, 'chunk0.md chunk1.md',
        '/Users/demo/example-vault'), []));
// Negative: no bare basenames in result → nothing to pair
check('paired-no-basenames-in-result', eq(
    extractPairedClaims({ code: "bash('ls -l AgentOutputs/run-x/')" }, 'total 16',
        '/Users/demo/example-vault'), []));
// Negative: paths outside the vault never become a dir claim
check('paired-outside-vault', eq(
    extractPairedClaims({ code: "bash('ls -l /tmp/scratch/')" }, 'a.md', '/Users/demo/example-vault'), []));
check('paired-garbage-safe', eq(
    [extractPairedClaims(null, null), extractPairedClaims({}, ''), extractPairedClaims('x/y', undefined)],
    [[], [], []]));

// ⑭ allow-list (design decision 2026-09-14): ONLY what this run named counts.
// The cross-panel fence and every window-based inference are gone — an unnamed
// file is simply absent (honest incompleteness) instead of mis-attributed.
check('allowlist-named-accepted', eq(
    run([{ path: 'AgentOutputs/mine.md', mtimeMs: at(1) }], claim('AgentOutputs/mine.md')).files,
    ['AgentOutputs/mine.md']));
check('allowlist-unnamed-rejected', eq(
    run([{ path: 'AgentOutputs/mine.md', mtimeMs: at(1) }], { claimedPaths: [] }).files, []));
check('allowlist-unnamed-sibling-note-rejected', eq(
    run([{ path: 'AgentOutputs/2026-09-14-sample-v3/chunk0.md', mtimeMs: at(1) }], { claimedPaths: [] }).files, []));
check('allowlist-unnamed-modification-rejected', eq(
    run([{ path: 'AgentOutputs/mine.md', mtimeMs: at(1), created: false }], { claimedPaths: [] }).files, []));
check('allowlist-named-outside-roots-rejected', eq(
    run([{ path: 'wiki/x.md', mtimeMs: at(1) }], claim('wiki/x.md')).files, []));
check('allowlist-normalizes-claims', eq(
    run([{ path: 'AgentOutputs/mine.md', mtimeMs: at(1) }], claim('./AgentOutputs/mine.md')).files,
    ['AgentOutputs/mine.md']));

console.log(results.join('\n'));
console.log(`cases=${passed + failed} passed=${passed} failed=${failed}`);
console.log(failed === 0 ? 'ALL PASS' : 'SOME FAIL');
process.exit(failed === 0 ? 0 : 1);
