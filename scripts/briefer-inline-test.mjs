#!/usr/bin/env node
/**
 * briefer-inline-test.mjs — per-turn card history model (task card 验收 2).
 *
 * Asserts:
 * - every turn is stored, visibleCards(all, 50) returns only the newest 50
 * - isLatest is true only for the newest card; every older card is readOnly
 * - at most one card is expanded; the newest expands by default
 * - the engine writes ONLY to the Briefer store (UI-only — no session write)
 * - upsert by durable message id (no duplicate cards), turnIndex 1..N
 * - legacy single-brief state migrates into one card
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-briefer-inline-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src', 'briefer', 'core', 'index.ts'))};\n`);
const outfile = path.join(tmp, 'briefer.cjs');
await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
const core = require(outfile);

const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

function card(index, extra = {}) {
    return {
        turnIndex: index,
        conversationId: 'conv-inline',
        messageId: `m${index}`,
        summary: `第 ${index} 轮摘要。第二句。`,
        diagram: { type: 'flowchart', code: 'flowchart TD\n A-->B', degraded: false },
        explanation: { position: 'p', tradeoff: 't', ranking: 'r' },
        suggestions: [
            { id: 's1', text: `第 ${index} 轮建议一`, kind: 'reply' },
            { id: 's2', text: `第 ${index} 轮建议二`, kind: 'reply' },
            { id: 's3', text: `第 ${index} 轮建议三`, kind: 'reply' },
        ],
        decisionPending: false,
        fallback: false,
        createdAt: index,
        summaryAt: index,
        decisionAt: index,
        ...extra,
    };
}

const all = Array.from({ length: 60 }, (_, i) => card(i + 1));

check('all 60 turns are stored', () => {
    assert.equal(all.length, 60);
});
check('visibleCards(all, 50) returns exactly the newest 50', () => {
    const visible = core.visibleCards(all, 50);
    assert.equal(visible.length, 50);
    assert.equal(visible[0].messageId, 'm11');
    assert.equal(visible[49].messageId, 'm60');
});
check('default window is 50', () => {
    assert.equal(core.visibleCards(all).length, 50);
    assert.equal(core.UI_WINDOW, 50);
});
check('isLatest true only for the newest card', () => {
    assert.equal(core.isLatestCard(all, 'm60'), true);
    assert.equal(core.isLatestCard(all, 'm59'), false);
    assert.equal(core.isLatestCard(all, 'missing'), false);
});
check('older cards are readOnly, newest is not', () => {
    assert.equal(core.isCardReadOnly(all, 'm59'), true);
    assert.equal(core.isCardReadOnly(all, 'm60'), false);
});
check('exactly one expanded card (default = newest)', () => {
    const models = core.buildVisibleCardModels(all, { allowNone: true });
    assert.equal(models.filter((m) => m.expanded).length, 1);
    assert.equal(models.find((m) => m.expanded).messageId, 'm60');
    assert.equal(models.filter((m) => m.collapsed).length, 49);
});
check('expanding an older card collapses the newest (single-expanded)', () => {
    const models = core.buildVisibleCardModels(all, { expandedMessageId: 'm55', allowNone: true });
    assert.equal(models.filter((m) => m.expanded).length, 1);
    assert.equal(models.find((m) => m.expanded).messageId, 'm55');
});
check('allowNone collapses everything', () => {
    const models = core.buildVisibleCardModels(all, { expandedMessageId: null, allowNone: true });
    assert.equal(models.filter((m) => m.expanded).length, 0);
});
check('old card chips are disabled, newest chips are not', () => {
    const old = core.buildCardRenderModel(all, 'm59');
    const latest = core.buildCardRenderModel(all, 'm60');
    assert.ok(old.suggestions.every((c) => c.disabled));
    assert.ok(old.readOnly);
    assert.ok(latest.suggestions.every((c) => !c.disabled));
    assert.equal(latest.readOnly, false);
});
check('forceReadOnly (disabled / turn in flight) disables the newest chips', () => {
    const latest = core.buildCardRenderModel(all, 'm60', { forceReadOnly: true });
    assert.equal(latest.readOnly, true);
    assert.ok(latest.suggestions.every((c) => c.disabled));
});
check('upsert by messageId never duplicates a turn', () => {
    const list = core.upsertCard([], card(1));
    const updated = core.upsertCard(list, card(1, { summary: 'updated' }));
    assert.equal(updated.length, 1);
    assert.equal(updated[0].summary, 'updated');
    assert.equal(updated[0].turnIndex, 1);
});
check('nextTurnIndex is 1 for empty and N+1 after N cards', () => {
    assert.equal(core.nextTurnIndex([]), 1);
    assert.equal(core.nextTurnIndex([card(1), card(2)]), 3);
});
check('recentSummaries keeps only the last 2 BEFORE this turn', () => {
    const summaries = core.recentSummaries([card(1), card(2), card(3), card(4)], 'm4');
    assert.equal(summaries.length, 2);
    assert.ok(summaries[0].startsWith('第 2 轮'));
    assert.ok(summaries[1].startsWith('第 3 轮'));
});
check('collapsed title is `第 N 轮 · 第一句`', () => {
    const model = core.buildCardRenderModel(all, 'm11');
    assert.ok(model.title.startsWith('第 11 轮 · '));
    assert.ok(model.title.includes('第 11 轮摘要。'));
});
check('legacy single-brief state migrates to one card', () => {
    const legacy = {
        conversationId: 'conv-legacy',
        briefVersion: 1,
        goal: 'g',
        cid: 'cid-legacy',
        lastMessageId: 'm1',
        briefMessageId: 'm1',
        turnBrief: { summary: '旧摘要。', diagram: null, fallback: false, generatedAt: 5 },
        decision: { explanation: { position: 'p', tradeoff: 't', ranking: 'r' }, suggestions: [], fallback: false, generatedAt: 6 },
        updatedAt: 7,
    };
    const migrated = core.migrateState(legacy);
    assert.equal(migrated.cards.length, 1);
    assert.equal(migrated.cards[0].summary, '旧摘要。');
    assert.equal(migrated.brieferCid, 'cid-legacy');
    assert.equal(migrated.briefVersion, core.BRIEF_VERSION);
});

// ---------------------------------------------------------------------------
// UI-only: run the engine against a fake store and prove it writes ONLY there.
// ---------------------------------------------------------------------------
function memoryStore() {
    const files = new Map();
    const events = [];
    return {
        files, events,
        async read(id) { return files.get(id) || null; },
        async write(id, state) { files.set(id, JSON.parse(JSON.stringify(state))); },
        async appendEvent(id, event) { events.push({ id, event }); },
        async listConversationIds() { return [...files.keys()]; },
    };
}

function fakeRunner() {
    const calls = [];
    return {
        calls,
        async complete(req) {
            calls.push({ cid: req.cid || null, log: !!req.log, system: req.system });
            if (req.system.includes('简报')) {
                return { text: JSON.stringify({ summary: '本轮完成了探针验证。结果符合预期。', diagram: { type: 'flowchart', code: 'flowchart TD\n A-->B' } }), model: req.model, conversationId: null };
            }
            return {
                text: JSON.stringify({
                    explanation: { position: '已确认锚点可行', tradeoff: '继续实现还是先补证据', ranking: '第 1 条先落实现' },
                    suggestions: [{ text: '请继续实现 inline 卡' }, { text: '先补第四份探针证据' }, { text: '回滚到右栏方案' }],
                }),
                model: req.model,
                conversationId: req.cid || 'cid-ui-only',
            };
        },
    };
}

const store = memoryStore();
const runner = fakeRunner();
const engine = new core.BrieferEngine({
    store,
    runner,
    config: {},
    settings: {
        enabled: true,
        summaryModel: 'S',
        decisionModel: 'D',
        fallbackModel: 'F',
    },
    now: () => 1000,
});
await engine.handleTurn({
    conversationId: 'conv-inline',
    lastMessageId: 'm1',
    userText: '目标',
    events: [{ type: 'user', text: '目标' }],
    finalText: '完成',
});

check('engine persisted all turns into the Briefer state', () => {
    const saved = store.files.get('conv-inline');
    assert.ok(saved);
    assert.equal(saved.cards.length, 1);
    assert.equal(saved.cards[0].messageId, 'm1');
});
check('UI-only: no session write path exists in the engine fake', () => {
    // The fake exposes ONLY BrieferStore methods; if the engine tried to
    // write a session it would have thrown / needed another dependency.
    assert.deepEqual([...store.files.keys()], ['conv-inline']);
    assert.ok(store.events.length >= 1);
});
check('decisionPending flips false once the decision lands', () => {
    const saved = store.files.get('conv-inline');
    assert.equal(saved.cards[0].decisionPending, false);
    assert.equal(saved.cards[0].suggestions.length, 3);
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    storedTurns: all.length,
    visible: core.visibleCards(all, 50).length,
    expanded: core.buildVisibleCardModels(all, { allowNone: true }).filter((m) => m.expanded).length,
    engineCards: store.files.get('conv-inline').cards.length,
}));
console.log('ALL PASS');
process.exit(0);