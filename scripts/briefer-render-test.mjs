#!/usr/bin/env node
/**
 * briefer-render-test.mjs — inline card model / chips semantics (验收 4).
 *
 * Asserts:
 * - 3 chips, order preserved, only #1 primary (推荐)
 * - every chip is reply-only
 * - clicking #2/#3 REPLACES the composer (never appends), shouldSubmit=false
 * - old/read-only chips are a strict no-op
 * - collapsed title uses the first summary sentence
 * - pending decision renders no chips (summary-first card)
 *
 * exit 0 only when every assertion passes.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-briefer-render-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src', 'briefer', 'core', 'index.ts'))};\n`);
const outfile = path.join(tmp, 'briefer.cjs');
await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
const core = require(outfile);

const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

const cards = [1, 2, 3].map((n) => ({
    turnIndex: n,
    conversationId: 'conv-render',
    messageId: `m${n}`,
    summary: `第 ${n} 轮完成摘要。第二句。`,
    diagram: { type: 'flowchart', code: 'flowchart TD\n A-->B', degraded: false },
    explanation: { position: `位置${n}`, tradeoff: `权衡${n}`, ranking: `排序${n}` },
    suggestions: [
        { id: `s${n}-1`, text: `第 ${n} 条建议甲`, kind: 'reply' },
        { id: `s${n}-2`, text: `第 ${n} 条建议乙`, kind: 'reply' },
        { id: `s${n}-3`, text: `第 ${n} 条建议丙`, kind: 'reply' },
    ],
    decisionPending: false,
    fallback: false,
    createdAt: n,
    summaryAt: n,
    decisionAt: n,
}));

const latest = core.buildCardRenderModel(cards, 'm3');
const older = core.buildCardRenderModel(cards, 'm2');

check('3 chips, order preserved', () => {
    assert.equal(latest.suggestions.length, 3);
    assert.deepEqual(latest.suggestions.map((c) => c.text), ['第 3 条建议甲', '第 3 条建议乙', '第 3 条建议丙']);
    assert.deepEqual(latest.suggestions.map((c) => c.index), [0, 1, 2]);
});
check('only chip #1 is primary (推荐 badge)', () => {
    assert.deepEqual(latest.suggestions.map((c) => c.primary), [true, false, false]);
});
check('all chips are reply type', () => {
    assert.ok(latest.suggestions.every((c) => c.kind === 'reply'));
});
check('suggestion texts are distinct', () => {
    assert.equal(new Set(latest.suggestions.map((c) => c.text)).size, latest.suggestions.length);
});
check('clicking #3 REPLACES (never appends)', () => {
    const result = core.applyChipClick(latest, 2, '用户原来输入的内容');
    assert.equal(result.nextInput, '第 3 条建议丙');
    assert.ok(!result.nextInput.includes('用户原来输入的内容'));
    assert.equal(result.shouldSubmit, false);
    assert.equal(result.replace, true);
    assert.equal(result.applied, true);
    assert.equal(result.suggestionId, 's3-3');
});
check('clicking #2 replaces with #2 and never submits', () => {
    const result = core.applyChipClick(latest, 1, 'old');
    assert.equal(result.nextInput, '第 3 条建议乙');
    assert.equal(result.shouldSubmit, false);
    assert.equal(result.suggestionId, 's3-2');
});
check('older card is read-only and every chip is disabled', () => {
    assert.equal(older.readOnly, true);
    assert.equal(older.isLatest, false);
    assert.ok(older.suggestions.every((c) => c.disabled));
});
check('clicking an older chip is a strict no-op', () => {
    const result = core.applyChipClick(older, 1, 'keep');
    assert.equal(result.nextInput, 'keep');
    assert.equal(result.applied, false);
    assert.equal(result.shouldSubmit, false);
    assert.equal(result.suggestionId, null);
});
check('newest card is expanded, older cards collapsed', () => {
    const models = core.buildVisibleCardModels(cards, { allowNone: true });
    assert.equal(models.find((m) => m.messageId === 'm3').expanded, true);
    assert.equal(models.find((m) => m.messageId === 'm2').expanded, false);
    assert.equal(models.filter((m) => m.expanded).length, 1);
});
check('collapsed title is `第 N 轮 · 第一句`', () => {
    assert.ok(latest.title.startsWith('第 3 轮 · 第 3 轮完成摘要。'));
});
check('summary-first card has no chips while the decision is pending', () => {
    const pending = core.buildCardRenderModel([
        { ...cards[2], suggestions: [], explanation: null, decisionPending: true },
    ], 'm3');
    assert.equal(pending.suggestions.length, 0);
    assert.equal(pending.pendingDecision, true);
});
check('out-of-range chip click is a no-op', () => {
    const result = core.applyChipClick(latest, 9, 'keep');
    assert.equal(result.nextInput, 'keep');
    assert.equal(result.applied, false);
});
check('explanation has exactly the three segments', () => {
    assert.deepEqual(Object.keys(latest.explanation), ['position', 'tradeoff', 'ranking']);
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
const third = core.applyChipClick(latest, 2, 'old');
console.log(JSON.stringify({
    ok: true,
    chips: latest.suggestions.map((c) => ({ index: c.index, text: c.text, primary: c.primary, kind: c.kind })),
    clickThird: third.nextInput,
    shouldSubmit: third.shouldSubmit,
    replace: third.replace,
    oldDisabled: older.suggestions.every((c) => c.disabled),
}));
console.log('ALL PASS');
process.exit(0);