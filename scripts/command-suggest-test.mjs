#!/usr/bin/env node
/**
 * command-suggest-test.mjs — offline harness for the pure slash-suggest
 * logic in src/ui/commandSuggest.ts (findSlashTrigger / filterCommands /
 * applyCommand).
 *
 * Repo tradition: no test framework — `npm run build` + script harnesses.
 * Zero Obsidian, zero DOM: commandSuggest.ts is bundled with esbuild and
 * driven with plain assertions.
 *
 * Coverage required by the task card: ① 行首 / 触发 ② /li 带 query
 * ③ "foo /li" 触发 ④ docs/foo 不触发 ⑤ https://… 不触发 ⑥ token 含空格
 * → null ⑦ caret 在 token 中间 ⑧ 空输入 ⑨ 完整名 /skill:read-paper
 * ⑩ applyCommand 后 caret 落在尾随空格之后 — plus filterCommands sorting
 * (prefix > word-boundary > substring), tie order, limit, and determinism.
 *
 * Expected stdout tail:  PASS lines, `cases=NN` (>=10), `ALL PASS`.
 * exit 0 only when every case passes.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// --- Bundle the pure module under test (no obsidian import to stub) ---
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-suggest-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'ui', 'commandSuggest.ts'))};\n`);
const bundlePath = path.join(tmp, 'suggest.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const { findSlashTrigger, filterCommands, applyCommand } =
    createRequire(bundlePath)(bundlePath);

// --- Tiny runner ---
let count = 0;
let failures = 0;
function testCase(name, fn) {
    count++;
    try {
        fn();
        console.log(`PASS ${name}`);
    } catch (err) {
        failures++;
        console.log(`FAIL ${name}: ${err && err.message}`);
    }
}
const cmd = (name, source = 'extension', description) =>
    ({ name, source, ...(description ? { description } : {}) });

// --- findSlashTrigger: the ten mandated cases ---
testCase('trigger-bare-slash-at-line-start', () => {
    assert.deepEqual(findSlashTrigger('/', 1), { start: 0, end: 1, query: '' });
});
testCase('trigger-partial-slash-query', () => {
    assert.deepEqual(findSlashTrigger('/li', 3), { start: 0, end: 3, query: 'li' });
});
testCase('trigger-slash-after-text', () => {
    assert.deepEqual(findSlashTrigger('foo /li', 7), { start: 4, end: 7, query: 'li' });
});
testCase('no-trigger-docs-path', () => {
    assert.equal(findSlashTrigger('docs/foo', 8), null);
});
testCase('no-trigger-url', () => {
    assert.equal(findSlashTrigger('https://example.com', 19), null);
});
testCase('no-trigger-token-contains-space', () => {
    // caret after "st": token is "st" (no leading slash) → null
    assert.equal(findSlashTrigger('/li st', 6), null);
    // caret right after "/li ": token from last whitespace to caret is "" → null
    assert.equal(findSlashTrigger('/li ', 4), null);
});
testCase('trigger-caret-mid-token', () => {
    // "/li|st" — token runs to the CARET, not to the next space
    assert.deepEqual(findSlashTrigger('run /list', 7), { start: 4, end: 7, query: 'li' });
});
testCase('no-trigger-empty-input', () => {
    assert.equal(findSlashTrigger('', 0), null);
    assert.equal(findSlashTrigger('hello', 5), null);
});
testCase('trigger-full-skill-name', () => {
    assert.deepEqual(findSlashTrigger('/skill:read-paper', 17),
        { start: 0, end: 17, query: 'skill:read-paper' });
});
testCase('trigger-after-newline', () => {
    assert.deepEqual(findSlashTrigger('first line\n/cmd', 15),
        { start: 11, end: 15, query: 'cmd' });
});
testCase('trigger-caret-out-of-range-null', () => {
    assert.equal(findSlashTrigger('/a', 99), null);
    assert.equal(findSlashTrigger('/a', -1), null);
});

// --- applyCommand ---
testCase('apply-caret-after-trailing-space', () => {
    const trigger = findSlashTrigger('foo /li', 7);
    const r = applyCommand('foo /li', 7, trigger, 'skill:literature-review');
    assert.equal(r.text, 'foo /skill:literature-review ');
    assert.equal(r.caret, r.text.length);           // 4 + 1 + 23 + 1 = 29
    assert.equal(r.text.charAt(r.caret - 1), ' ');  // caret lands AFTER the space
});
testCase('apply-mid-token-keeps-tail', () => {
    const trigger = findSlashTrigger('run /list', 7);
    const r = applyCommand('run /list', 7, trigger, 'lit');
    assert.equal(r.text, 'run /lit st');
    assert.equal(r.caret, 'run /lit '.length);
});
testCase('apply-at-line-start', () => {
    const trigger = findSlashTrigger('/li', 3);
    const r = applyCommand('/li', 3, trigger, 'skill:literature-review');
    assert.equal(r.text, '/skill:literature-review ');
    assert.equal(r.caret, r.text.length);
});

// --- filterCommands: ranking, ties, limit, determinism ---
const TIER_FIXTURE = [
    cmd('agree'),                 // "read" only as substring
    cmd('skill:read-only'),       // word-boundary hit (after ':')
    cmd('read'),                  // prefix hit
    cmd('xread'),                 // substring hit (after a letter)
];
testCase('filter-ranking-prefix-boundary-substring', () => {
    const got = filterCommands(TIER_FIXTURE, 'read').map((c) => c.name);
    assert.deepEqual(got, ['read', 'skill:read-only', 'xread']);
    assert.ok(!got.includes('agree'), 'non-matching command leaked in');
});
testCase('filter-word-boundary-includes-hyphen', () => {
    const got = filterCommands(
        [cmd('unlit'), cmd('skill:literature-review'), cmd('little')], 'lit'
    ).map((c) => c.name);
    // little: prefix(0) < skill:literature-review: after-word-separator(1) < unlit: substring(2)
    assert.deepEqual(got, ['little', 'skill:literature-review', 'unlit']);
});
testCase('filter-ties-alphabetical', () => {
    const got = filterCommands([cmd('b-prefix'), cmd('a-prefix'), cmd('z')], 'prefix')
        .map((c) => c.name);
    assert.deepEqual(got, ['a-prefix', 'b-prefix']);
});
testCase('filter-case-insensitive', () => {
    const got = filterCommands([cmd('skill:deep-research', 'skill')], 'DEEP');
    assert.deepEqual(got.map((c) => c.name), ['skill:deep-research']);
});
testCase('filter-empty-query-alphabetical', () => {
    const got = filterCommands([cmd('bravo'), cmd('alpha'), cmd('charlie')], '')
        .map((c) => c.name);
    assert.deepEqual(got, ['alpha', 'bravo', 'charlie']);
});
testCase('filter-limit-default-and-explicit', () => {
    const many = Array.from({ length: 25 }, (_, i) => cmd(`cmd-${String(i).padStart(2, '0')}`));
    assert.equal(filterCommands(many, 'cmd').length, 20);   // DEFAULT_SUGGEST_LIMIT
    assert.equal(filterCommands(many, 'cmd', 5).length, 5); // explicit limit
});
testCase('filter-deterministic-across-runs', () => {
    const big = [
        ...TIER_FIXTURE,
        cmd('skill:read-paper', 'skill'), cmd('skill:literature-review', 'skill'),
        cmd('subagents-models', 'extension'), ...Array.from({ length: 30 }, (_, i) => cmd(`r-e-${i}`)),
    ];
    const a = JSON.stringify(filterCommands(big, 'read'));
    const b = JSON.stringify(filterCommands(big, 'read'));
    assert.equal(a, b);
    assert.ok(a.length > 2);
});
testCase('filter-no-match-empty', () => {
    assert.deepEqual(filterCommands(TIER_FIXTURE, 'zzz-nothing'), []);
});

// --- Summary ---
console.log(`cases=${count}`);
if (failures > 0) {
    console.log(`FAILURES=${failures}`);
    process.exit(1);
}
console.log('ALL PASS');
