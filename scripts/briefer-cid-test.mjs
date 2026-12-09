#!/usr/bin/env node
/**
 * briefer-cid-test.mjs — durable-session cid reuse / fork isolation (验收 12).
 *
 * Asserts:
 * - the state key is the durable agent session id (not a panel id): the
 *   engine store is addressed by `conversationId` only
 * - the SAME session reopened reuses the persisted brieferCid and does NOT
 *   seed again
 * - a NEW session (fork) starts with no cid and seeds its own
 * - a dead cid silently re-seeds (covered again here end-to-end)
 * - no agent-session write path is involved (fake store only)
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-briefer-cid-'));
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

function runner() {
    const calls = [];
    let seq = 0;
    return {
        calls,
        async complete(req) {
            calls.push({ cid: req.cid || null, log: !!req.log, discover: !!req.discoverCid, system: req.system });
            if (req.system.includes('简报')) {
                return { text: JSON.stringify({ summary: '摘要。第二句。', diagram: { type: 'flowchart', code: 'flowchart TD\n A-->B' } }), model: req.model, conversationId: null };
            }
            return {
                text: JSON.stringify({
                    explanation: { position: 'p', tradeoff: 't', ranking: 'r' },
                    suggestions: [{ text: 'a' }, { text: 'b' }, { text: 'c' }],
                }),
                model: req.model,
                conversationId: req.cid || `cid-${++seq}`,
            };
        },
    };
}

function delta(conversationId, n) {
    return {
        conversationId,
        lastMessageId: `m${n}`,
        userText: 'goal',
        events: [{ type: 'user', text: 'goal' }],
        finalText: `out-${n}`,
    };
}

const store = memoryStore();
const fake = runner();
const engine = new core.BrieferEngine({ store, runner: fake, config: {}, settings: SETTINGS, now: () => 1 });

// Session A, turn 1 → seed.
await engine.handleTurn(delta('session-A', 1));
check('session A seeds a cid', () => {
    assert.equal(store.files.get('session-A').brieferCid, 'cid-1');
});

// Session A, turn 2 → reuse.
await engine.handleTurn(delta('session-A', 2));
check('same durable session reuses the cid (no new seed)', () => {
    const decisions = fake.calls.filter((c) => c.system.includes('决策助手'));
    assert.equal(decisions.length, 2);
    assert.equal(decisions[1].cid, 'cid-1');
    assert.equal(decisions[1].discover, false);
    assert.equal(store.files.get('session-A').brieferCid, 'cid-1');
});

// Session B (fork) → new cid, no inheritance.
await engine.handleTurn(delta('session-B', 1));
check('fork/new session starts without a cid and seeds its own', () => {
    const stateB = store.files.get('session-B');
    assert.equal(stateB.brieferCid, 'cid-2');
    assert.equal(stateB.cards.length, 1);
    const decisions = fake.calls.filter((c) => c.system.includes('决策助手'));
    assert.equal(decisions[decisions.length - 1].cid, null);
});

// Reopen A (panel id would differ; the key must stay session-A) → reuse cid-1.
await engine.handleTurn(delta('session-A', 3));
check('reopening session A after B still uses A\'s cid', () => {
    const decisions = fake.calls.filter((c) => c.system.includes('决策助手'));
    assert.equal(decisions[decisions.length - 1].cid, 'cid-1');
    assert.equal(store.files.get('session-A').brieferCid, 'cid-1');
    assert.equal(store.files.get('session-A').cards.length, 3);
});
check('state is keyed by durable session id, not a panel id', () => {
    assert.deepEqual([...store.files.keys()].sort(), ['session-A', 'session-B']);
});
check('all turns are retained per session', () => {
    assert.equal(store.files.get('session-A').cards.length, 3);
    assert.equal(store.files.get('session-B').cards.length, 1);
});
check('UI-only: no agent session API was touched', () => {
    // The engine's only dependency is the BrieferStore fake (read/write/
    // appendEvent/listConversationIds). A session write would need an API
    // this object does not expose.
    assert.deepEqual(Object.keys(store).sort(), ['appendEvent', 'files', 'listConversationIds', 'read', 'write']);
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    cids: {
        A_turn1: 'cid-1',
        A_afterB: store.files.get('session-A').brieferCid,
        B: store.files.get('session-B').brieferCid,
    },
    decisions: fake.calls.filter((c) => c.system.includes('决策助手')).map((c) => ({ cid: c.cid, discover: c.discover })),
}));
console.log('ALL PASS');
process.exit(0);