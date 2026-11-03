#!/usr/bin/env node
/**
 * notification-policy-test.mjs — offline harness for src/ui/notificationPolicy.ts.
 *
 * Repo tradition: no test framework — pure module bundled with esbuild and
 * driven with plain assertions (same shape as command-suggest-test.mjs).
 * Zero Obsidian, zero DOM, zero network, no agent spawn.
 *
 * Coverage (task card 验收 2 / 范围 9):
 * - completion three-way: none (visible+active+focused) / notice (visible,
 *   focused, other tab) / os (unfocused or hidden)
 * - decision/stall/failure never return 'none' in any context
 * - visible+focused → notice for the blocking kinds
 * - escalation: only at/after the 5-minute threshold, only while the human is
 *   not on the panel, and at most once (alreadyEscalated latch)
 *
 * Expected stdout tail: `cases=NN` (>=12), `ALL PASS`. exit 0 only when green.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-notify-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'ui', 'notificationPolicy.ts'))};\n`);
const bundlePath = path.join(tmp, 'notify.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const { decideNotify, shouldEscalateDecision, DECISION_ESCALATE_MS } =
    createRequire(bundlePath)(bundlePath);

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

const ctx = (docHasFocus, panelVisible, panelActive) =>
    ({ docHasFocus, panelVisible, panelActive });

// --- completion: the three-way split -----------------------------------------
testCase('completion-visible-active-focused-is-none', () => {
    assert.equal(decideNotify('completion', ctx(true, true, true)), 'none');
});

testCase('completion-visible-focused-other-tab-is-notice', () => {
    assert.equal(decideNotify('completion', ctx(true, true, false)), 'notice');
});

testCase('completion-visible-unfocused-is-os', () => {
    assert.equal(decideNotify('completion', ctx(false, true, true)), 'os');
    assert.equal(decideNotify('completion', ctx(false, true, false)), 'os');
});

testCase('completion-hidden-is-os-regardless-of-focus', () => {
    assert.equal(decideNotify('completion', ctx(true, false, false)), 'os');
    assert.equal(decideNotify('completion', ctx(false, false, false)), 'os');
});

testCase('completion-never-blocks-with-none-unless-human-is-there', () => {
    // Only the exact "you are looking at this panel" state may be silent.
    assert.equal(decideNotify('completion', ctx(false, false, true)), 'os');
    assert.equal(decideNotify('completion', ctx(true, false, true)), 'os');
});

// --- blocking kinds: never silent -------------------------------------------
const CONTEXTS = [
    { name: 'focused/visible/active', c: ctx(true, true, true) },
    { name: 'focused/visible/other-tab', c: ctx(true, true, false) },
    { name: 'unfocused/visible/active', c: ctx(false, true, true) },
    { name: 'unfocused/visible/other-tab', c: ctx(false, true, false) },
    { name: 'focused/hidden', c: ctx(true, false, false) },
    { name: 'unfocused/hidden', c: ctx(false, false, false) },
];

for (const kind of ['decision', 'stall', 'failure']) {
    testCase(`${kind}-never-none-in-any-context`, () => {
        for (const { name, c } of CONTEXTS) {
            const got = decideNotify(kind, c);
            assert.notEqual(got, 'none', `${kind} returned 'none' for ${name}`);
            assert.ok(got === 'notice' || got === 'os', `${kind}/${name} → ${got}`);
        }
    });
}

testCase('decision-visible-focused-is-notice', () => {
    assert.equal(decideNotify('decision', ctx(true, true, true)), 'notice');
    assert.equal(decideNotify('decision', ctx(true, true, false)), 'notice');
});

testCase('stall-visible-focused-is-notice', () => {
    assert.equal(decideNotify('stall', ctx(true, true, true)), 'notice');
});

testCase('failure-visible-unfocused-is-os', () => {
    assert.equal(decideNotify('failure', ctx(false, true, true)), 'os');
    assert.equal(decideNotify('failure', ctx(true, false, false)), 'os');
});

// --- decision escalation -----------------------------------------------------
const MIN = 60 * 1000;
const esc = (pendingMs, docHasFocus, panelVisible, panelActive, alreadyEscalated = false) =>
    shouldEscalateDecision({ pendingMs, docHasFocus, panelVisible, panelActive, alreadyEscalated });

testCase('escalate-threshold-constant-is-five-minutes', () => {
    assert.equal(DECISION_ESCALATE_MS, 5 * MIN);
});

testCase('escalate-not-before-threshold', () => {
    assert.equal(esc(5 * MIN - 1, false, true, true), false);
    assert.equal(esc(0, false, false, false), false);
});

testCase('escalate-at-threshold-when-human-away', () => {
    assert.equal(esc(5 * MIN, false, true, true), true);
    assert.equal(esc(5 * MIN, true, true, false), true);   // focused, other tab
    assert.equal(esc(5 * MIN, true, false, false), true);  // focused, panel hidden
});

testCase('escalate-never-while-human-is-on-the-panel', () => {
    assert.equal(esc(10 * MIN, true, true, true), false);
});

testCase('escalate-at-most-once', () => {
    assert.equal(esc(5 * MIN, false, true, true, true), false);
    assert.equal(esc(60 * MIN, false, false, false, true), false);
});

testCase('escalate-latch-does-not-suppress-the-first-ping', () => {
    assert.equal(esc(5 * MIN + 1, false, true, false, false), true);
});

// --- Summary -----------------------------------------------------------------
console.log(`cases=${count}`);
if (failures > 0) {
    console.log(`FAILURES=${failures}`);
    process.exit(1);
}
console.log('ALL PASS');
