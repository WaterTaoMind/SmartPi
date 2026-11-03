#!/usr/bin/env node
/**
 * task-board-test.mjs — offline harness for src/ui/taskBoard.ts.
 *
 * Same shape as commands-suggest-test.mjs: esbuild-bundle the pure module,
 * assert with node:assert. Zero Obsidian, zero DOM, zero network, no agent.
 *
 * Coverage (task card 验收 2 / 范围 9):
 * - empty state / status-bar text (idle, 1 running, N running + M waiting)
 * - group membership (awaiting-decision leaves running; recent is not busy)
 * - ordering (waiting & running oldest-first, recent newest-first)
 * - recent window (exactly 10 minutes in, 10 minutes + 1ms out) and cap 10
 * - formatElapsed boundaries 59s / 60s / 59m / 60m
 * - detached rows stay listed; elapsed is measured from the right stamp
 *
 * Expected stdout tail: `cases=NN` (>=10), `ALL PASS`. exit 0 only when green.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-board-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'ui', 'taskBoard.ts'))};\n`);
const bundlePath = path.join(tmp, 'board.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const {
    buildTaskRows, formatStatusBar, formatElapsed, formatTaskRow,
    RECENT_WINDOW_MS, RECENT_MAX,
} = createRequire(bundlePath)(bundlePath);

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

const NOW = 1_790_000_000_000; // arbitrary fixed clock (ms)
const MIN = 60_000;

const snap = (over = {}) => ({
    panelId: 'p1',
    conversationLabel: '会话A',
    backend: 'pi',
    model: 'glm-5.3-flash',
    busy: true,
    runStartedAt: NOW - 2 * MIN,
    currentTool: null,
    queued: 0,
    awaitingDecision: false,
    decisionSince: null,
    artifactCount: 0,
    lastFinishedAt: null,
    detached: false,
    ...over,
});

const idle = (over = {}) => snap({ busy: false, runStartedAt: null, ...over });

// --- empty state -------------------------------------------------------------
testCase('empty-groups-and-idle-status-bar', () => {
    const rows = buildTaskRows([], NOW);
    assert.deepEqual(rows.waiting, []);
    assert.deepEqual(rows.running, []);
    assert.deepEqual(rows.recent, []);
    assert.equal(formatStatusBar(rows), '🤖 SmartPi');
});

testCase('idle-panels-without-recent-still-show-idle-label', () => {
    assert.equal(formatStatusBar(buildTaskRows([idle()], NOW)), '🤖 SmartPi');
});

// --- status bar --------------------------------------------------------------
testCase('status-bar-one-running', () => {
    assert.equal(formatStatusBar(buildTaskRows([snap()], NOW)), '🤖 1 运行中');
});

testCase('status-bar-two-running-one-waiting', () => {
    const rows = buildTaskRows([
        snap({ panelId: 'p1' }),
        snap({ panelId: 'p2' }),
        snap({ panelId: 'p3', awaitingDecision: true, decisionSince: NOW - MIN }),
    ], NOW);
    assert.equal(rows.running.length, 2);
    assert.equal(rows.waiting.length, 1);
    assert.equal(formatStatusBar(rows), '🤖 3 运行中 · 1 待决策');
});

testCase('status-bar-waiting-only-counts-as-live', () => {
    const rows = buildTaskRows([snap({ awaitingDecision: true, decisionSince: NOW - MIN })], NOW);
    assert.equal(formatStatusBar(rows), '🤖 1 运行中 · 1 待决策');
});

testCase('recent-only-does-not-count-as-live', () => {
    const rows = buildTaskRows([idle({ lastFinishedAt: NOW - MIN })], NOW);
    assert.equal(rows.recent.length, 1);
    assert.equal(formatStatusBar(rows), '🤖 SmartPi');
});

// --- grouping ----------------------------------------------------------------
testCase('awaiting-decision-leaves-running-group', () => {
    const rows = buildTaskRows([
        snap({ panelId: 'p1' }),
        snap({ panelId: 'p2', awaitingDecision: true, decisionSince: NOW - MIN }),
    ], NOW);
    assert.deepEqual(rows.running.map((r) => r.panelId), ['p1']);
    assert.deepEqual(rows.waiting.map((r) => r.panelId), ['p2']);
});

testCase('finished-run-lands-in-recent', () => {
    const rows = buildTaskRows([idle({ panelId: 'p9', lastFinishedAt: NOW - 2 * MIN })], NOW);
    assert.equal(rows.recent.length, 1);
    assert.equal(rows.recent[0].panelId, 'p9');
    assert.equal(rows.running.length, 0);
    assert.equal(rows.waiting.length, 0);
});

// --- ordering ----------------------------------------------------------------
testCase('waiting-sorted-oldest-decision-first', () => {
    const rows = buildTaskRows([
        snap({ panelId: 'pNew', awaitingDecision: true, decisionSince: NOW - MIN }),
        snap({ panelId: 'pOld', awaitingDecision: true, decisionSince: NOW - 9 * MIN }),
        snap({ panelId: 'pMid', awaitingDecision: true, decisionSince: NOW - 4 * MIN }),
    ], NOW);
    assert.deepEqual(rows.waiting.map((r) => r.panelId), ['pOld', 'pMid', 'pNew']);
});

testCase('running-sorted-oldest-run-first', () => {
    const rows = buildTaskRows([
        snap({ panelId: 'pNew', runStartedAt: NOW - MIN }),
        snap({ panelId: 'pOld', runStartedAt: NOW - 30 * MIN }),
        snap({ panelId: 'pMid', runStartedAt: NOW - 12 * MIN }),
    ], NOW);
    assert.deepEqual(rows.running.map((r) => r.panelId), ['pOld', 'pMid', 'pNew']);
});

testCase('tie-broken-by-panel-id', () => {
    const rows = buildTaskRows([
        snap({ panelId: 'pb', runStartedAt: NOW - 5 * MIN }),
        snap({ panelId: 'pa', runStartedAt: NOW - 5 * MIN }),
    ], NOW);
    assert.deepEqual(rows.running.map((r) => r.panelId), ['pa', 'pb']);
});

testCase('recent-sorted-newest-first', () => {
    const rows = buildTaskRows([
        idle({ panelId: 'pOld', lastFinishedAt: NOW - 9 * MIN }),
        idle({ panelId: 'pNew', lastFinishedAt: NOW - MIN }),
        idle({ panelId: 'pMid', lastFinishedAt: NOW - 5 * MIN }),
    ], NOW);
    assert.deepEqual(rows.recent.map((r) => r.panelId), ['pNew', 'pMid', 'pOld']);
});

// --- recent window / cap -----------------------------------------------------
testCase('recent-window-is-inclusive-at-ten-minutes', () => {
    const rows = buildTaskRows([
        idle({ panelId: 'pEdge', lastFinishedAt: NOW - RECENT_WINDOW_MS }),
        idle({ panelId: 'pOut', lastFinishedAt: NOW - RECENT_WINDOW_MS - 1 }),
    ], NOW);
    assert.deepEqual(rows.recent.map((r) => r.panelId), ['pEdge']);
});

testCase('recent-capped-at-ten-rows', () => {
    assert.equal(RECENT_MAX, 10);
    const many = Array.from({ length: 15 }, (_, i) =>
        idle({ panelId: `p${String(i).padStart(2, '0')}`, lastFinishedAt: NOW - (i + 1) * 1000 }));
    const rows = buildTaskRows(many, NOW);
    assert.equal(rows.recent.length, 10);
    // newest first → the two oldest finishes are dropped
    assert.equal(rows.recent[0].panelId, 'p00');
    assert.equal(rows.recent[9].panelId, 'p09');
});

testCase('never-finished-idle-panel-absent-from-recent', () => {
    const rows = buildTaskRows([idle({ lastFinishedAt: null })], NOW);
    assert.equal(rows.recent.length, 0);
});

// --- elapsed -----------------------------------------------------------------
testCase('format-elapsed-boundaries', () => {
    assert.equal(formatElapsed(0), '刚刚');
    assert.equal(formatElapsed(59_000), '刚刚');
    assert.equal(formatElapsed(60_000), '1 分钟');
    assert.equal(formatElapsed(59 * MIN), '59 分钟');
    assert.equal(formatElapsed(60 * MIN), '1 小时');
    assert.equal(formatElapsed(125 * MIN), '2 小时');
});

testCase('format-elapsed-negative-clamps-to-just-now', () => {
    assert.equal(formatElapsed(-5000), '刚刚');
    // a snapshot stamped in the future must not print a negative duration
    const rows = buildTaskRows([snap({ runStartedAt: NOW + 10_000 })], NOW);
    assert.equal(rows.running[0].elapsedMs, 0);
    assert.equal(rows.running[0].elapsedText, '刚刚');
});

testCase('elapsed-measured-from-each-groups-own-stamp', () => {
    const rows = buildTaskRows([
        snap({ panelId: 'pRun', runStartedAt: NOW - 3 * MIN }),
        snap({ panelId: 'pWait', runStartedAt: NOW - 30 * MIN, awaitingDecision: true, decisionSince: NOW - MIN }),
        idle({ panelId: 'pDone', lastFinishedAt: NOW - 2 * MIN }),
    ], NOW);
    assert.equal(rows.running[0].elapsedText, '3 分钟');
    assert.equal(rows.waiting[0].elapsedText, '1 分钟');      // since the card opened
    assert.equal(rows.recent[0].elapsedText, '2 分钟');       // since it finished
});

// --- detached ----------------------------------------------------------------
testCase('detached-busy-row-stays-listed', () => {
    const rows = buildTaskRows([snap({ detached: true, currentTool: '执行代码' })], NOW);
    assert.equal(rows.running.length, 1);
    assert.equal(rows.running[0].detached, true);
    assert.equal(formatStatusBar(rows), '🤖 1 运行中');
});

testCase('detached-row-line-marks-background-run', () => {
    const rows = buildTaskRows([snap({ conversationLabel: '整理笔记', detached: true, currentTool: '读取', queued: 2 })], NOW);
    const line = formatTaskRow(rows.running[0]);
    assert.ok(line.includes('「整理笔记」'), line);
    assert.ok(line.includes('pi/glm-5.3-flash'), line);
    assert.ok(line.includes('已运行 2 分钟'), line);
    assert.ok(line.includes('读取'), line);
    assert.ok(line.includes('队列 2'), line);
    assert.ok(line.includes('后台运行 · 面板已关闭'), line);
});

testCase('recent-row-line-shows-finish-and-artifacts', () => {
    const rows = buildTaskRows([idle({ lastFinishedAt: NOW - 4 * MIN, artifactCount: 3 })], NOW);
    const line = formatTaskRow(rows.recent[0]);
    assert.ok(line.includes('4 分钟前结束'), line);
    assert.ok(line.includes('3 个产出'), line);
    assert.ok(!line.includes('已运行'), line);
});

// --- Summary -----------------------------------------------------------------
console.log(`cases=${count}`);
if (failures > 0) {
    console.log(`FAILURES=${failures}`);
    process.exit(1);
}
console.log('ALL PASS');
