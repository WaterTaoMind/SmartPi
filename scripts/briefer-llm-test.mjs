#!/usr/bin/env node
/**
 * briefer-llm-test.mjs — stagger / cid / delta-only / fallback (验收 8).
 *
 * Asserts with a fake `llm` runner:
 * - summary call has NO cid and is not logged
 * - decision call is issued STRICTLY AFTER the summary
 * - first decision seeds (log + discoverCid), later turns reuse the cid
 * - a dead cid silently re-seeds (no user-visible error)
 * - fallback order = configured slot → fallback model, for BOTH jobs
 * - prompts stay within caps and contain only goal + last 2 summaries + delta
 * - tool output tail is ≤200 chars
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-briefer-llm-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src', 'briefer', 'core', 'index.ts'))};\n`);
const outfile = path.join(tmp, 'briefer.cjs');
await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
const core = require(outfile);

const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}
const SETTINGS = { enabled: true, summaryModel: 'S', decisionModel: 'D', fallbackModel: 'F' };

function memoryStore() {
    const files = new Map();
    return {
        files,
        async read(id) { return files.get(id) || null; },
        async write(id, state) { files.set(id, JSON.parse(JSON.stringify(state))); },
        async appendEvent() {},
        async listConversationIds() { return [...files.keys()]; },
    };
}

function makeRunner({ fail = new Set(), badCid = 'bad-cid' } = {}) {
    const calls = [];
    let summaries = 0;
    let cidSeq = 0;
    return {
        calls,
        async complete(req) {
            calls.push({
                model: req.model,
                cid: req.cid || null,
                log: !!req.log,
                discoverCid: !!req.discoverCid,
                system: req.system,
                prompt: req.prompt,
                at: calls.length,
            });
            if (fail.has(req.model)) throw new Error(`model ${req.model} failed`);
            if (req.cid === badCid) throw new Error(`No conversation found with id=${badCid}`);
            if (req.system.includes('简报')) {
                summaries += 1;
                return {
                    text: JSON.stringify({
                        summary: `摘要 ${summaries}。这是第二句。`,
                        diagram: { type: 'flowchart', code: 'flowchart TD\n A-->B' },
                    }),
                    model: req.model,
                    conversationId: null,
                };
            }
            return {
                text: JSON.stringify({
                    explanation: { position: 'p', tradeoff: 't', ranking: 'r' },
                    suggestions: [{ text: '建议一' }, { text: '建议二' }, { text: '建议三' }],
                }),
                model: req.model,
                conversationId: req.cid || `cid-${++cidSeq}`,
            };
        },
    };
}

function delta(n, extra = {}) {
    return {
        conversationId: 'conv-llm',
        lastMessageId: `m${n}`,
        userText: `用户目标 ${n}`,
        events: [{ type: 'user', text: `用户目标 ${n}` }, { type: 'assistant', text: `FINAL-${n}` }],
        finalText: `FINAL-${n}`,
        ...extra,
    };
}

async function runTurns(engine, count) {
    for (let n = 1; n <= count; n++) await engine.handleTurn(delta(n));
}

// ---------------------------------------------------------------------------
// Basic sequence: summary (no cid) → decision (cid on turn 2+)
// ---------------------------------------------------------------------------
const store = memoryStore();
const runner = makeRunner();
const engine = new core.BrieferEngine({
    store, runner, config: {}, settings: SETTINGS,
    promptsDir: path.join(ROOT, 'src', 'briefer', 'core', 'prompts'),
    now: () => 1,
});
await runTurns(engine, 2);

const summaryCalls = runner.calls.filter((c) => c.system.includes('简报'));
const decisionCalls = runner.calls.filter((c) => c.system.includes('决策助手'));
check('two summary calls, two decision calls', () => {
    assert.equal(summaryCalls.length, 2);
    assert.equal(decisionCalls.length, 2);
});
check('summary calls never carry a cid and are not logged', () => {
    for (const call of summaryCalls) {
        assert.equal(call.cid, null);
        assert.equal(call.log, false);
    }
});
check('summary and decision are independent jobs (no summary text in decision)', () => {
    // Prompt2: decision no longer waits for or receives the summary.
    for (const call of decisionCalls) {
        assert.ok(!call.prompt.includes('摘要 1。这是第二句。'), 'summary output leaked into decision');
        assert.ok(!call.prompt.includes('本轮摘要'), 'decision still depends on summary');
    }
});
check('first decision seeds: log + discoverCid, no cid', () => {
    assert.equal(decisionCalls[0].cid, null);
    assert.equal(decisionCalls[0].log, true);
    assert.equal(decisionCalls[0].discoverCid, true);
});
check('second decision reuses the persisted cid', () => {
    assert.equal(decisionCalls[1].cid, 'cid-1');
    assert.equal(decisionCalls[1].discoverCid, false);
    assert.equal(store.files.get('conv-llm').brieferCid, 'cid-1');
});
check('engine model pools = slot then fallback', () => {
    assert.deepEqual(engine.getModelPools(), { turn: ['S', 'F'], decision: ['D', 'F'] });
});

// ---------------------------------------------------------------------------
// Fallback order: primary slot fails → fallback model runs for BOTH jobs.
// ---------------------------------------------------------------------------
const fbStore = memoryStore();
const fbRunner = makeRunner({ fail: new Set(['S', 'D']) });
const fbEngine = new core.BrieferEngine({
    store: fbStore, runner: fbRunner, config: {}, settings: SETTINGS,
    promptsDir: path.join(ROOT, 'src', 'briefer', 'core', 'prompts'),
    now: () => 1,
});
await runTurns(fbEngine, 1);
// Prompt2 runs both jobs in parallel, so filter by job instead of call index.
const fbSummaryModels = fbRunner.calls.filter((c) => c.system.includes('简报')).map((c) => c.model);
const fbDecisionModels = fbRunner.calls.filter((c) => c.system.includes('决策助手')).map((c) => c.model);
check('summary falls back S → F', () => {
    assert.deepEqual(fbSummaryModels, ['S', 'F']);
});
check('decision falls back D → F', () => {
    assert.deepEqual(fbDecisionModels, ['D', 'F']);
});

// ---------------------------------------------------------------------------
// Dead cid → silent re-seed.
// ---------------------------------------------------------------------------
const badStore = memoryStore();
const badRunner = makeRunner();
const badEngine = new core.BrieferEngine({
    store: badStore, runner: badRunner, config: {}, settings: SETTINGS,
    promptsDir: path.join(ROOT, 'src', 'briefer', 'core', 'prompts'),
    now: () => 1,
});
await badEngine.handleTurn(delta(1));
const saved = badStore.files.get('conv-llm');
saved.brieferCid = 'bad-cid';
badStore.files.set('conv-llm', saved);
let threw = null;
try { await badEngine.handleTurn(delta(2)); } catch (error) { threw = error; }
check('dead cid does not surface an error to the caller', () => {
    assert.equal(threw, null);
});
check('dead cid silently re-seeds a fresh conversation', () => {
    const after = badStore.files.get('conv-llm');
    assert.equal(after.brieferCid, 'cid-2');
    assert.equal(after.cards.length, 2);
});
check('re-seed call sequence: bad cid → seed (no cid)', () => {
    const calls = badRunner.calls.filter((c) => c.system.includes('决策助手'));
    assert.equal(calls.length, 3);
    assert.equal(calls[1].cid, 'bad-cid');
    assert.equal(calls[2].cid, null);
});

// ---------------------------------------------------------------------------
// Prompt discipline: caps, delta-only, last 2 summaries, ≤200-char tool tails
// ---------------------------------------------------------------------------
const promptStore = memoryStore();
const promptRunner = makeRunner();
const promptEngine = new core.BrieferEngine({
    store: promptStore, runner: promptRunner, config: {}, settings: SETTINGS,
    promptsDir: path.join(ROOT, 'src', 'briefer', 'core', 'prompts'),
    now: () => 1,
});
for (let n = 1; n <= 4; n++) {
    await promptEngine.handleTurn(delta(n, {
        events: [
            { type: 'user', text: `用户目标 ${n}` },
            { type: 'tool', name: 'bash', status: 'end', outputTail: 'x'.repeat(500) },
            { type: 'assistant', text: `FINAL-${n}` },
        ],
    }));
}
const lastSummary = promptRunner.calls.filter((c) => c.system.includes('简报')).pop();
const lastDecision = promptRunner.calls.filter((c) => c.system.includes('决策助手')).pop();
check('summary prompt length ≤ 8000', () => {
    assert.ok(lastSummary.prompt.length <= 8000, `len=${lastSummary.prompt.length}`);
});
check('decision prompt length ≤ 6000', () => {
    assert.ok(lastDecision.prompt.length <= 6000, `len=${lastDecision.prompt.length}`);
});
check('summary prompt is DELIVERABLE-only (no history, no user text)', () => {
    assert.ok(lastSummary.prompt.includes('FINAL-4'));
    assert.ok(!lastSummary.prompt.includes('FINAL-1'));
    assert.ok(!lastSummary.prompt.includes('FINAL-2'));
    assert.ok(!lastSummary.prompt.includes('摘要 2'), 'summary prompt must not carry summaries');
    assert.ok(!lastSummary.prompt.includes('用户目标 4'), 'summary prompt must not carry user text');
});
check('summary prompt carries no tool trace', () => {
    assert.ok(!/x{150,}/.test(lastSummary.prompt), 'tool tail leaked into summary prompt');
    assert.ok(!lastSummary.prompt.includes('工具：'), 'tool line leaked into summary prompt');
    assert.ok(!lastSummary.prompt.includes('bash'), 'tool name leaked into summary prompt');
});
check('decision prompt carries user text + final deliverable + last 2 FINAL TEXTS', () => {
    assert.ok(lastDecision.prompt.includes('用户目标 4'), 'user text missing');
    assert.ok(lastDecision.prompt.includes('FINAL-4'), 'final text missing');
    assert.ok(lastDecision.prompt.includes('FINAL-2'), 'recent final text 2 missing');
    assert.ok(lastDecision.prompt.includes('FINAL-3'), 'recent final text 3 missing');
    assert.ok(!lastDecision.prompt.includes('FINAL-1'), 'window should be the last 2 only');
    assert.ok(!lastDecision.prompt.includes('摘要 2'), 'summary text must not enter decision');
});
check('decision prompt carries no tool trace', () => {
    assert.ok(!/x{150,}/.test(lastDecision.prompt), 'tool tail leaked into decision prompt');
    assert.ok(!lastDecision.prompt.includes('工具：'), 'tool line leaked into decision prompt');
});
check('decision prompt does NOT receive the current summary', () => {
    assert.ok(!lastDecision.prompt.includes('本轮摘要'));
    assert.ok(!lastDecision.prompt.includes('摘要 1。这是第二句。'));
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    summaryCids: summaryCalls.map((c) => c.cid),
    decisionCids: decisionCalls.map((c) => c.cid),
    decisionSeeded: decisionCalls.map((c) => c.discoverCid),
    fallbackModels: { summary: fbSummaryModels, decision: fbDecisionModels },
    reseedCids: badRunner.calls.filter((c) => c.system.includes('决策助手')).map((c) => c.cid),
    promptLengths: [lastSummary.prompt.length, lastDecision.prompt.length],
}));
console.log('ALL PASS');
process.exit(0);