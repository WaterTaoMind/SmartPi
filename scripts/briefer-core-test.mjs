#!/usr/bin/env node
/**
 * briefer-core-test.mjs — offline harness for src/briefer/core.
 *
 * Repo tradition: esbuild-bundle the pure module, drive it with plain
 * assertions, zero Obsidian / DOM / network / agent spawn.
 *
 * Fixtures: turn-basic | invalid-json | stale | isolation | persistence | all
 *
 * exit 0 only when every selected fixture passes. The last stdout line for
 * a single fixture is one JSON object with the produced card + checks.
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

async function loadCore() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-briefer-core-'));
    const entry = path.join(tmp, 'entry.ts');
    fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src', 'briefer', 'core', 'index.ts'))};\n`);
    const outfile = path.join(tmp, 'briefer.cjs');
    await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
    return require(outfile);
}

class FakeRunner {
    constructor(handler) { this.handler = handler; this.calls = []; }
    async complete(req) { this.calls.push(req); return this.handler(req); }
}

const CORE = await loadCore();
const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

const TURN_JSON = {
    summary: '本轮读取了任务卡并核对了三个验收点。探针与构建已经满足，质量评审和人工 e2e 仍然缺证据。',
    diagram: { type: 'flowchart', code: 'flowchart TD\n  A[读任务卡] --> B[核对验收]\n  B --> C[记录缺口]' },
};
const DECISION_JSON = {
    explanation: { position: '已完成四个探针并落证据', tradeoff: '先实现会更快，但先补质量评审风险更低', ranking: '第 1 条先推进实现，后两条补证据' },
    suggestions: [{ text: '请继续实现 inline 卡与设置页' }, { text: '先补 LLM-judge 证据' }, { text: '直接进入 test-vault e2e' }],
};

function makeDelta(conversationId, messageId) {
    return {
        conversationId,
        lastMessageId: messageId,
        userText: '把 Briefer 改成 inline 卡',
        events: [{ type: 'user', text: '把 Briefer 改成 inline 卡' }],
        finalText: '已完成探针。',
    };
}

function topCard(state) {
    return state.cards[state.cards.length - 1];
}

function assertTurnBrief(card, core) {
    assert.ok(card && card.summary, 'summary present');
    assert.ok(core.countSentences(card.summary) >= 1, 'summary has sentences');
    assert.ok(core.charLength(card.summary) <= 160, 'summary ≤160 chars');
    assert.ok(card.diagram && typeof card.diagram.code === 'string', 'diagram present');
    assert.ok(!card.diagram.code.includes('```'), 'diagram code is bare');
}

function assertDecisionBrief(card, core) {
    assert.ok(card && card.explanation, 'explanation present');
    for (const key of ['position', 'tradeoff', 'ranking']) {
        assert.ok(typeof card.explanation[key] === 'string' && card.explanation[key].length > 0, `explanation.${key} present`);
        assert.ok(core.charLength(card.explanation[key]) <= 60, `explanation.${key} ≤60 chars`);
    }
    assert.ok(card.suggestions.length >= 2 && card.suggestions.length <= 3, `suggestions ${card.suggestions.length} in 2..3`);
    const texts = card.suggestions.map((s) => s.text);
    assert.equal(new Set(texts).size, texts.length, 'suggestion texts distinct');
    for (const suggestion of card.suggestions) {
        assert.equal(suggestion.kind, 'reply', 'kind reply');
        assert.ok(core.charLength(suggestion.text) <= 40, 'suggestion ≤40 chars');
    }
}

function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function engineFor(dir, handler) {
    const store = new CORE.NodeFsBrieferStore(dir);
    const runner = new FakeRunner(handler);
    const engine = new CORE.BrieferEngine({
        store,
        runner,
        config: CORE.resolveBrieferConfig({ llmPath: 'llm', userPath: dir, dbPath: path.join(dir, 'logs.db') }),
    });
    return { store, runner, engine };
}

const handler = (req) => req.log
    ? { text: JSON.stringify(DECISION_JSON), model: req.model, conversationId: 'cid-test-1' }
    : { text: JSON.stringify(TURN_JSON), model: req.model, conversationId: null };

async function runFixture(name) {
    if (name === 'turn-basic') {
        const dir = tmpDir('smartpi-briefer-turn-');
        const { engine } = engineFor(dir, handler);
        const state = await engine.handleTurn(makeDelta('conv-turn', 'm1'));
        const card = topCard(state);
        assertTurnBrief(card, CORE);
        assertDecisionBrief(card, CORE);
        check('card key uses conversation + message', () => {
            assert.ok(CORE.cardKey('conv-turn', 'm1').includes('conv-turn'));
            assert.ok(CORE.cardKey('conv-turn', 'm1').includes('m1'));
        });
        check('mermaid reserved chars are sanitized', () => {
            const diagram = CORE.normalizeDiagram('flowchart', 'flowchart TD\n  A[ls -t *.md | head -3] --> B[x]');
            assert.ok(!/\[[^\]]*\|[^\]]*\]/.test(diagram.code), `pipe survived: ${diagram.code}`);
            assert.equal(diagram.degraded, false);
        });
        const second = await engine.handleTurn(makeDelta('conv-turn', 'm2'));
        check('a second turn APPENDS a card (no reshuffle)', () => {
            assert.equal(second.cards.length, 2);
            assert.equal(second.cards[0].messageId, 'm1');
            assert.equal(second.cards[1].messageId, 'm2');
            assert.deepEqual(topCard(second).suggestions.map((s) => s.text), card.suggestions.map((s) => s.text));
        });
        return {
            fixture: name,
            cards: state.cards.length,
            summary: card.summary,
            diagram: { type: card.diagram.type, nodes: CORE.countDiagramNodes(card.diagram.type, card.diagram.code) },
            explanation: card.explanation,
            suggestions: card.suggestions,
            fallback: card.fallback,
            ok: true,
        };
    }

    if (name === 'invalid-json') {
        const dir = tmpDir('smartpi-briefer-invalid-');
        const { engine } = engineFor(dir, (req) => ({ text: 'sorry, here is prose not json', model: req.model, conversationId: null }));
        const state = await engine.handleTurn(makeDelta('conv-invalid', 'm1'));
        const card = topCard(state);
        check('bad JSON degrades to a complete fallback card', () => {
            assert.equal(card.fallback, true);
            assert.ok(card.summary.length > 0);
            assert.ok(card.suggestions.length >= 2 && card.suggestions.length <= 3);
            assert.ok(card.diagram.degraded);
            assert.ok(card.explanation.position);
        });
        return { fixture: name, fallback: card.fallback, summary: card.summary, ok: true };
    }

    if (name === 'stale') {
        const dir = tmpDir('smartpi-briefer-stale-');
        const { engine } = engineFor(dir, handler);
        const first = await engine.handleTurn(makeDelta('conv-stale', 'm1'));
        const second = await engine.handleTurn(makeDelta('conv-stale', 'm2'));
        const cards = second.cards;
        const staleModel = CORE.buildCardRenderModel(cards, 'm1');
        const freshModel = CORE.buildCardRenderModel(cards, 'm2');
        check('old card is read-only; newest is active', () => {
            assert.equal(staleModel.readOnly, true);
            assert.equal(staleModel.isLatest, false);
            assert.equal(freshModel.readOnly, false);
            assert.equal(freshModel.isLatest, true);
        });
        check('stale chip click is a no-op', () => {
            const noop = CORE.applyChipClick(staleModel, 0, 'keep-me');
            assert.equal(noop.nextInput, 'keep-me');
            assert.equal(noop.applied, false);
            assert.equal(noop.shouldSubmit, false);
        });
        check('fresh chip click applies and never submits', () => {
            const applied = CORE.applyChipClick(freshModel, 1, 'old text');
            assert.equal(applied.applied, true);
            assert.equal(applied.shouldSubmit, false);
            assert.equal(applied.nextInput, freshModel.suggestions[1].text);
        });
        return { fixture: name, oldReadOnly: staleModel.readOnly, freshLatest: freshModel.isLatest, ok: true, first: topCard(first).messageId };
    }

    if (name === 'isolation') {
        const dir = tmpDir('smartpi-briefer-isolation-');
        const store = new CORE.NodeFsBrieferStore(dir);
        const base = (id, summary, cid) => ({
            conversationId: id,
            agentSessionId: id,
            briefVersion: CORE.BRIEF_VERSION,
            goal: id,
            brieferCid: cid,
            cards: [{
                turnIndex: 1, conversationId: id, messageId: 'm1', summary,
                diagram: null, explanation: null, suggestions: [],
                decisionPending: true, fallback: false, createdAt: 1, summaryAt: 1, decisionAt: null,
            }],
            lastMessageId: 'm1',
            lastChosen: null,
            settings: CORE.DEFAULT_BRIEFER_SETTINGS,
            updatedAt: 1,
        });
        await store.write('conv-A', base('conv-A', 'A。B。', 'cid-A'));
        await store.write('conv-B', base('conv-B', 'B 的摘要。第二句。', 'cid-B'));
        const readA = await store.read('conv-A');
        const readB = await store.read('conv-B');
        check('per-conversation isolation', () => {
            assert.equal(readA.cards[0].summary, 'A。B。');
            assert.equal(readB.cards[0].summary, 'B 的摘要。第二句。');
            assert.notEqual(readA.brieferCid, readB.brieferCid);
        });
        await store.write('conv-A', { ...readA, lastChosen: 'A only' });
        const bAfter = await store.read('conv-B');
        check('writing A does not touch B', () => {
            assert.equal(bAfter.lastChosen, null);
        });
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
        assert.deepEqual(files, ['conv-A.json', 'conv-B.json']);
        return { fixture: name, files, ok: true };
    }

    if (name === 'persistence') {
        const dir = tmpDir('smartpi-briefer-persist-');
        const store = new CORE.NodeFsBrieferStore(dir);
        const state = {
            conversationId: 'conv-persist',
            agentSessionId: 'conv-persist',
            briefVersion: CORE.BRIEF_VERSION,
            goal: 'g',
            brieferCid: 'cid-p',
            cards: [{
                turnIndex: 1, conversationId: 'conv-persist', messageId: 'm1', summary: '一。二。',
                diagram: null, explanation: null, suggestions: [], decisionPending: false,
                fallback: false, createdAt: 1, summaryAt: 1, decisionAt: 2,
            }],
            lastMessageId: 'm1',
            lastChosen: null,
            settings: CORE.DEFAULT_BRIEFER_SETTINGS,
            updatedAt: 1,
        };
        await store.write('conv-persist', state);
        const read = await store.read('conv-persist');
        check('read-back equals written state (migrated shape)', () => {
            assert.equal(read.conversationId, 'conv-persist');
            assert.equal(read.brieferCid, 'cid-p');
            assert.equal(read.cards.length, 1);
            assert.equal(read.cards[0].summary, '一。二。');
        });
        const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
        assert.deepEqual(leftovers, [], 'no tmp files survive');

        // Interrupted replace: rename fails → old content survives, no half JSON.
        const originalRename = fs.promises.rename;
        fs.promises.rename = async () => { throw new Error('simulated crash'); };
        let threw = false;
        try { await store.write('conv-persist', { ...state, goal: 'new' }); } catch { threw = true; }
        fs.promises.rename = originalRename;
        const afterCrash = await store.read('conv-persist');
        check('interrupted write keeps the old state', () => {
            assert.equal(threw, true);
            assert.equal(afterCrash.goal, 'g');
        });
        return { fixture: name, cards: read.cards.length, cid: read.brieferCid, ok: true };
    }

    throw new Error(`unknown fixture ${name}`);
}

const requested = process.argv[2] && process.argv[2] !== 'all' ? [process.argv[2]] : ['turn-basic', 'invalid-json', 'stale', 'isolation', 'persistence'];
const results = [];
for (const name of requested) {
    try {
        results.push(await runFixture(name));
    } catch (error) {
        failures.push(`${name}: ${error.message}`);
    }
}
if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({ ok: true, fixtures: results }));
console.log('ALL PASS');
process.exit(0);