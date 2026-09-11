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
const { filterRunArtifacts, mergeArtifactLists, extractTouchedPaths, ARTIFACT_STORE_CAP,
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
const run = (changes, extra = {}) => filterRunArtifacts({ changes, runStartMs: T0, ...extra });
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

// ⑦ mtime ascending order (write order = display order, deep nested included)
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
check('root-nonrecursive', eq(
    run([{ path: 'plan.md', mtimeMs: at(1), created: true },
         { path: 'notes/plan.md', mtimeMs: at(2), created: true }]).files,
    ['plan.md']));

// ⑨b shared-root rule (2026-09-10 fix): the vault root is shared with queue
// monitors and Obsidian re-saves, so there only files the run CREATED count.
check('root-created-accepted', eq(
    run([{ path: '2026-09-10-dated-note.md', mtimeMs: at(1), created: true }]).files,
    ['2026-09-10-dated-note.md']));
check('root-modified-rejected', eq(
    run([{ path: 'To-read.md', mtimeMs: at(1), created: false }]).files, []));
check('root-created-undefined-rejected', eq(
    run([{ path: 'To-read.md', mtimeMs: at(1) }]).files, []));
// ⑨c batch-pipeline provenance: a file the To-read monitor created while the
// run was live is NOT this run's output (2026-09-10 second report)
check('root-pipeline-owned-rejected', eq(
    run([{ path: 'Example-Topic.md', mtimeMs: at(1), created: true, pipelineOwned: true }]).files, []));
check('root-agent-created-accepted', eq(
    run([{ path: '2026-09-09-example.md', mtimeMs: at(1), created: true, pipelineOwned: false }]).files,
    ['2026-09-09-example.md']));
// run-scoped roots ignore the pipeline marker: AgentOutputs/ is agent-only,
// and the marker must not silently drop real output there
check('run-scoped-pipeline-marker-ignored', eq(
    run([{ path: 'AgentOutputs/run/a.md', mtimeMs: at(1), created: true, pipelineOwned: true }]).files,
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
        // the shared vault root must stay created-only (2026-09-10 fix)
        && DEFAULT_ARTIFACT_ROOTS[1].createdOnly === true);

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

// ⑭ cross-talk fence — a sibling panel's claimed paths are dropped, everything
// else keeps the window rule (no artifact is lost just because nobody named it).
check('exclude-drops-sibling-claim', eq(
    run([{ path: 'AgentOutputs/mine.md', mtimeMs: at(1) },
         { path: 'AgentOutputs/theirs.md', mtimeMs: at(2) }],
        { excludePaths: ['AgentOutputs/theirs.md'] }).files,
    ['AgentOutputs/mine.md']));
check('exclude-normalizes-input', eq(
    run([{ path: 'AgentOutputs/theirs.md', mtimeMs: at(1) }],
        { excludePaths: ['./AgentOutputs/theirs.md'] }).files, []));
check('exclude-absent-keeps-window-rule', eq(
    run([{ path: 'AgentOutputs/mine.md', mtimeMs: at(1) },
         { path: 'AgentOutputs/other.md', mtimeMs: at(2) }]).files,
    ['AgentOutputs/mine.md', 'AgentOutputs/other.md']));
check('exclude-empty-list-is-ignored', eq(
    run([{ path: 'AgentOutputs/mine.md', mtimeMs: at(1) }], { excludePaths: [] }).files,
    ['AgentOutputs/mine.md']));
check('exclude-outside-roots-is-harmless', eq(
    run([{ path: 'wiki/x.md', mtimeMs: at(1) }], { excludePaths: ['wiki/x.md'] }).files, []));

console.log(results.join('\n'));
console.log(`cases=${passed + failed} passed=${passed} failed=${failed}`);
console.log(failed === 0 ? 'ALL PASS' : 'SOME FAIL');
process.exit(failed === 0 ? 0 : 1);
