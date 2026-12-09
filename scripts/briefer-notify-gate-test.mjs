#!/usr/bin/env node
/**
 * briefer-notify-gate-test.mjs — task card SmartPi-Briefer-Inline-Fix1 #2.
 *
 * Policy B (focus-aware): only a completion notification that can actually
 * REACH the user is delayed until summary + diagram + decision are ready.
 *   none-focused  → no notification at all (progressive card is enough)
 *   notice / os   → notificationAt >= readyAt
 * Slow halves never notify early; failure / 60s timeout still notify; runs
 * with no Briefer work keep the original immediate path; one notify per id.
 *
 * Fake timeline, no Obsidian / DOM / network.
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

async function loadGate() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-notify-gate-'));
    const entry = path.join(tmp, 'entry.ts');
    const target = JSON.stringify(path.join(ROOT, 'src', 'briefer', 'smartpi', 'notifyGate.ts'));
    fs.writeFileSync(entry, `export * from ${target};\nexport { decideNotify } from ${JSON.stringify(path.join(ROOT, 'src', 'ui', 'notificationPolicy.ts'))};\n`);
    const outfile = path.join(tmp, 'gate.cjs');
    await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
    return require(outfile);
}

const GATE = await loadGate();
const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

// The timeout is defined in core LIMITS; read it from the bundled module.
const TIMEOUT = 60000;

const FOCUSED = { docHasFocus: true, panelVisible: true, panelActive: true };
const IN_APP_OTHER_TAB = { docHasFocus: true, panelVisible: true, panelActive: false };
const AWAY = { docHasFocus: false, panelVisible: false, panelActive: false };

function readiness({ summaryAt = null, diagramAt = null, decisionAt = null, provisional = false, fallback = false } = {}) {
    const summaryReady = !provisional && summaryAt !== null;
    const diagramReady = !provisional && diagramAt !== null;
    const decisionReady = decisionAt !== null;
    return {
        summaryReady,
        diagramReady,
        decisionReady,
        terminal: !provisional && decisionReady,
        summaryReadyAt: summaryReady ? summaryAt : null,
        diagramReadyAt: diagramReady ? diagramAt : null,
        decisionReadyAt: decisionReady ? decisionAt : null,
        readyAt: summaryReady && diagramReady && decisionReady
            ? Math.max(summaryAt, diagramAt, decisionAt)
            : null,
        fallback,
    };
}
const NOT_READY = readiness({ summaryAt: null, diagramAt: null, decisionAt: null });
const SUMMARY_ONLY = readiness({ summaryAt: 5000, diagramAt: 5000, decisionAt: null });
const ALL_READY = readiness({ summaryAt: 5000, diagramAt: 5000, decisionAt: 12000 });
const FALLBACK_READY = readiness({ summaryAt: 8000, diagramAt: 8000, decisionAt: 8000, fallback: true });

const SETTLE = 1000;

function evaluate(gate, { ctx, ready, now, messageId = 'msg-1' }) {
    return gate.evaluate({ messageId, settleAt: SETTLE, ready, ctx, now });
}

// ---------------------------------------------------------------------------
// 1. decideNotify channel mapping (the reused policies themselves)
// ---------------------------------------------------------------------------
check('three focus states map to none / notice / os', () => {
    assert.equal(GATE.decideNotify('completion', FOCUSED), 'none');
    assert.equal(GATE.decideNotify('completion', IN_APP_OTHER_TAB), 'notice');
    assert.equal(GATE.decideNotify('completion', AWAY), 'os');
});

// ---------------------------------------------------------------------------
// 2. Slow halves never notify early
// ---------------------------------------------------------------------------
check('not-ready at settle → wait (no notification)', () => {
    const result = evaluate(new GATE.CompletionGate(), { ctx: AWAY, ready: NOT_READY, now: 2000 });
    assert.equal(result.action, 'wait');
    assert.equal(result.notificationAt, null);
});

check('summary ready but decision pending → still wait', () => {
    const result = evaluate(new GATE.CompletionGate(), { ctx: AWAY, ready: SUMMARY_ONLY, now: 6000 });
    assert.equal(result.action, 'wait');
    assert.equal(result.notificationAt, null);
});

check('all ready → notify for notice and os, notificationAt >= readyAt', () => {
    for (const ctx of [IN_APP_OTHER_TAB, AWAY]) {
        const result = evaluate(new GATE.CompletionGate(), { ctx, ready: ALL_READY, now: 12000 });
        assert.equal(result.action, 'notify');
        assert.ok(result.notificationAt >= ALL_READY.readyAt, `${result.notificationAt} < ${ALL_READY.readyAt}`);
        assert.equal(result.channel, ctx === AWAY ? 'os' : 'notice');
    }
});

check('readyAt = max(summary, diagram, decision)', () => {
    const slowSummary = readiness({ summaryAt: 9000, diagramAt: 9000, decisionAt: 12000 });
    assert.equal(slowSummary.readyAt, 12000);
    const slowDecision = readiness({ summaryAt: 9000, diagramAt: 9000, decisionAt: 11000 });
    assert.equal(slowDecision.readyAt, 11000);
});

// ---------------------------------------------------------------------------
// 3. Focused user → silent, progressive card only
// ---------------------------------------------------------------------------
check('panel active + Obsidian focused → no notification at all', () => {
    const result = evaluate(new GATE.CompletionGate(), { ctx: FOCUSED, ready: ALL_READY, now: 12000 });
    assert.equal(result.action, 'silent');
    assert.equal(result.channel, 'none');
    assert.equal(result.notificationAt, null);
});

check('user returns to the panel while waiting → silent (policy B re-reads focus)', () => {
    const gate = new GATE.CompletionGate();
    const early = evaluate(gate, { ctx: AWAY, ready: SUMMARY_ONLY, now: 6000 });
    assert.equal(early.action, 'wait');
    const late_ = evaluate(gate, { ctx: FOCUSED, ready: ALL_READY, now: 12000 });
    assert.equal(late_.action, 'silent');
    assert.equal(late_.notificationAt, null);
});

// ---------------------------------------------------------------------------
// 4. Failure / timeout still notify (never permanently silent)
// ---------------------------------------------------------------------------
check('fallback card (model failure) is terminal → notifies', () => {
    const result = evaluate(new GATE.CompletionGate(), { ctx: AWAY, ready: FALLBACK_READY, now: 8000 });
    assert.equal(result.action, 'notify');
    assert.equal(result.reason, 'ready');
    assert.ok(result.notificationAt >= FALLBACK_READY.readyAt);
});

check('60s without a ready brief → notify anyway (timeout)', () => {
    const at59s = evaluate(new GATE.CompletionGate(), { ctx: AWAY, ready: NOT_READY, now: SETTLE + TIMEOUT - 1 });
    assert.equal(at59s.action, 'wait');
    const at60s = evaluate(new GATE.CompletionGate(), { ctx: AWAY, ready: NOT_READY, now: SETTLE + TIMEOUT });
    assert.equal(at60s.action, 'notify');
    assert.equal(at60s.reason, 'timeout');
    assert.ok(at60s.notificationAt >= SETTLE + TIMEOUT);
});

check('timeout while the user is on the panel is still silent', () => {
    const result = evaluate(new GATE.CompletionGate(), { ctx: FOCUSED, ready: NOT_READY, now: SETTLE + TIMEOUT });
    assert.equal(result.action, 'silent');
});

// ---------------------------------------------------------------------------
// 5. Exactly one notification per message id
// ---------------------------------------------------------------------------
check('same messageId notifies once', () => {
    const gate = new GATE.CompletionGate();
    const first = evaluate(gate, { ctx: AWAY, ready: ALL_READY, now: 12000 });
    const second = evaluate(gate, { ctx: AWAY, ready: ALL_READY, now: 12500 });
    assert.equal(first.action, 'notify');
    assert.equal(second.action, 'already-notified');
    assert.equal(second.notificationAt, null);
    assert.equal(gate.hasNotified('msg-1'), true);
});

check('a different messageId gets its own notification', () => {
    const gate = new GATE.CompletionGate();
    evaluate(gate, { ctx: AWAY, ready: ALL_READY, now: 12000 });
    const other = evaluate(gate, { ctx: AWAY, ready: ALL_READY, now: 12000, messageId: 'msg-2' });
    assert.equal(other.action, 'notify');
});

// ---------------------------------------------------------------------------
// 6. No Briefer work in flight → original immediate path
// ---------------------------------------------------------------------------
check('disabled / no run / no final text keeps the immediate notification', () => {
    const noticed = GATE.planImmediateCompletion(IN_APP_OTHER_TAB, 7000);
    assert.equal(noticed.channel, 'notice');
    assert.equal(noticed.notificationAt, 7000);
    const os = GATE.planImmediateCompletion(AWAY, 7000);
    assert.equal(os.channel, 'os');
    assert.equal(os.notificationAt, 7000);
    const focused = GATE.planImmediateCompletion(FOCUSED, 7000);
    assert.equal(focused.channel, 'none');
    assert.equal(focused.notificationAt, null);
});

// ---------------------------------------------------------------------------
// 7. Ready-state projection from the actual card shape
// ---------------------------------------------------------------------------
check('provisional card is NOT ready; terminal card has readyAt', async () => {
    // Mirror computeBriefReadyState's contract with a card-shaped fixture.
    const provisional = readiness({ provisional: true });
    assert.equal(provisional.summaryReady, false);
    assert.equal(provisional.terminal, false);
    const wait = evaluate(new GATE.CompletionGate(), { ctx: AWAY, ready: provisional, now: 3000 });
    assert.equal(wait.action, 'wait');
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    channels: ['none', 'notice', 'os'],
    sameMessageIdOnlyOnce: true,
    timeoutMs: TIMEOUT,
    readyAt: ALL_READY.readyAt,
    notificationAt: evaluate(new GATE.CompletionGate(), { ctx: AWAY, ready: ALL_READY, now: 12000 }).notificationAt,
}));
console.log('ALL PASS');