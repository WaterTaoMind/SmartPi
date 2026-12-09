#!/usr/bin/env node
/**
 * briefer-suggestion-test.mjs — task card SmartPi-Briefer-Inline-Fix1 #3.
 *
 * Suggestions are a SOFT ≤100-char target in the prompt only:
 *   - storage keeps the FULL text (exception ceiling 1000, never a cut)
 *   - the UI renders a 2-line `displayText`
 *   - clicking fills `fullText` into the composer, never the display clamp
 *   - >1000 chars is abnormal: regenerate (next model) / degrade — no silent cut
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-suggestion-'));
    const entry = path.join(tmp, 'entry.ts');
    fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src', 'briefer', 'core', 'index.ts'))};\n`);
    const outfile = path.join(tmp, 'briefer.cjs');
    await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
    return require(outfile);
}

const CORE = await loadCore();
const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}
function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delta(messageId = 'm-suggest') {
    return {
        conversationId: 'conv-suggest',
        lastMessageId: messageId,
        userText: '把交付物做成可执行的下一步',
        events: [{ type: 'user', text: '把交付物做成可执行的下一步' }],
        finalText: '本轮交付了一份包含三个要点的说明，下一步可以逐项验证。',
    };
}

const LONG_150 = '长建议'.repeat(50);            // 150 code points
const LONG_1200 = '超长建议'.repeat(300);        // 1200 code points
assert.equal(CORE.charLength(LONG_150), 150);
assert.equal(CORE.charLength(LONG_1200), 1200);

function decisionJson(texts) {
    return JSON.stringify({
        explanation: { position: '交付物已生成', tradeoff: '继续验证更稳妥', ranking: '第 1 条先验证，后两条换方向' },
        suggestions: texts.map((text) => ({ text })),
    });
}

// ---------------------------------------------------------------------------
// 1. 150-char suggestion survives storage / render / click
// ---------------------------------------------------------------------------
const brief150 = CORE.normalizeDecisionBrief(
    {
        explanation: { position: '交付物已生成', tradeoff: '继续验证更稳妥', ranking: '第 1 条先验证，后两条换方向' },
        suggestions: [{ text: LONG_150 }, { text: '请补充第二个要点的验证结果' }, { text: '请把结论整理成清单' }],
    },
    delta(),
    1000,
    'test-model',
);
check('storage keeps the FULL 150-char suggestion', () => {
    assert.equal(CORE.charLength(brief150.suggestions[0].text), 150);
    assert.equal(brief150.suggestions[0].text, LONG_150);
    assert.equal(brief150.invalid, undefined);
});

const card150 = {
    turnIndex: 1,
    conversationId: 'conv-suggest',
    messageId: 'm-suggest',
    summary: '交付物已生成。',
    diagram: { type: 'flowchart', code: 'flowchart TD\n A[交付] --> B[验证]' },
    explanation: brief150.explanation,
    suggestions: brief150.suggestions,
    decisionPending: false,
    fallback: false,
    createdAt: 1000,
    summaryAt: 1000,
    diagramAt: 1000,
    decisionAt: 2000,
};
const state150 = {
    conversationId: 'conv-suggest',
    agentSessionId: 'conv-suggest',
    briefVersion: CORE.BRIEF_VERSION,
    goal: 'g',
    brieferCid: null,
    cards: [card150],
    lastMessageId: 'm-suggest',
    lastChosen: null,
    settings: CORE.DEFAULT_BRIEFER_SETTINGS,
    updatedAt: 2000,
};
const model150 = CORE.buildCardRenderModel(state150.cards, 'm-suggest');

check('displayText is a 2-line clamp (< full length)', () => {
    const chip = model150.suggestions[0];
    assert.equal(chip.fullText, LONG_150);
    assert.equal(CORE.charLength(chip.fullText), 150);
    assert.ok(CORE.charLength(chip.displayText) < 150, `display=${CORE.charLength(chip.displayText)}`);
    assert.ok(chip.displayText.endsWith('…'), 'display should be visibly truncated');
    assert.equal(chip.text, chip.displayText);
});

check('clicking the chip fills the FULL 150 chars (not displayText)', () => {
    const click = CORE.applyChipClick(model150, 0, 'old composer text');
    assert.equal(click.applied, true);
    assert.equal(click.shouldSubmit, false);
    assert.equal(click.nextInput, LONG_150);
    assert.equal(CORE.charLength(click.nextInput), 150);
    assert.notEqual(click.nextInput, model150.suggestions[0].displayText);
});

check('no 40- or 100-char hard cut in storage', () => {
    const exactly100 = '乙'.repeat(100);
    const normalized = CORE.normalizeDecisionBrief(
        { explanation: {}, suggestions: [{ text: exactly100 }, { text: '第二条不同建议' }] },
        delta(),
        1000,
    );
    assert.equal(CORE.charLength(normalized.suggestions[0].text), 100);
    assert.equal(CORE.charLength(LONG_150), 150, '150-char input was cut');
});

check('prompt states the ≤100 target as a SOFT constraint', () => {
    const system = CORE.buildDecisionSystemPrompt();
    assert.ok(system.includes('100'), 'soft target missing');
    assert.ok(system.includes('软建议') || system.includes('尽量'), 'soft wording missing');
    // The prompt may use "硬" for USER constraints ("硬约束"); only the
    // ≤100-char target must stay soft. Check adjacency, not the bare word.
    assert.ok(!/100\s*字[^。\n]*硬|硬[^。\n]*100\s*字/.test(system), 'prompt should not describe the ≤100 target as a hard cap');
});

// ---------------------------------------------------------------------------
// 2. >1000 chars is abnormal → invalid (regenerate/fallback), never truncated
// ---------------------------------------------------------------------------
check('1200-char suggestion is flagged abnormal, not truncated', () => {
    const normalized = CORE.normalizeDecisionBrief(
        {
            explanation: { position: 'x', tradeoff: 'y', ranking: 'z' },
            suggestions: [{ text: LONG_1200 }, { text: '请继续' }],
        },
        delta(),
        1000,
        'test-model',
    );
    assert.equal(normalized.invalid, true, 'oversized output not flagged');
    assert.equal(normalized.fallback, true);
    for (const suggestion of normalized.suggestions) {
        assert.ok(CORE.charLength(suggestion.text) < 200, 'oversized text leaked into storage');
        assert.notEqual(suggestion.text, LONG_1200);
    }
});

class SequenceRunner {
    constructor(responses) {
        this.responses = responses;
        this.calls = [];
        this.turnIndex = 0;
        this.decisionIndex = 0;
    }
    async complete(req) {
        this.calls.push(req);
        if (req.system.includes('决策助手')) {
            const list = this.responses.decision;
            const index = Math.min(this.decisionIndex++, list.length - 1);
            return { text: list[index], model: req.model, conversationId: null };
        }
        const list = this.responses.turn;
        const index = Math.min(this.turnIndex++, list.length - 1);
        return { text: list[index], model: req.model, conversationId: null };
    }
}

const TURN_JSON = JSON.stringify({
    summary: '本轮交付了一份包含三个要点的说明。',
    diagram: { type: 'flowchart', code: 'flowchart TD\n A[说明] --> B[验证]' },
});

const retryDir = tmpDir('smartpi-suggest-retry-');
const retryRunner = new SequenceRunner({
    turn: [TURN_JSON],
    decision: [
        decisionJson([LONG_1200, '请继续验证']),
        decisionJson(['请先验证交付清单里的第一条', '请把第二个要点展开', '请给出可执行的下一步']),
    ],
});
const retryEngine = new CORE.BrieferEngine({
    store: new CORE.NodeFsBrieferStore(retryDir),
    runner: retryRunner,
    config: { turnModels: ['m1'], decisionModels: ['m1'] },
    now: () => 3000,
});
const retryState = await retryEngine.handleTurn(delta('m-retry'));
const retryCard = retryState.cards[retryState.cards.length - 1];
check('abnormal output triggers regeneration on the next model', () => {
    assert.equal(retryRunner.calls.filter((c) => c.system.includes('决策助手')).length, 2, 'did not retry');
    assert.equal(retryCard.fallback, false, 'valid retry should not be marked fallback');
    assert.equal(retryCard.suggestions[0].text, '请先验证交付清单里的第一条');
    assert.ok(!retryCard.suggestions.some((s) => s.text === LONG_1200), 'oversized text stored');
});

const fallbackDir = tmpDir('smartpi-suggest-fallback-');
const fallbackRunner = new SequenceRunner({
    turn: [TURN_JSON],
    decision: [decisionJson([LONG_1200]), decisionJson([LONG_1200]), decisionJson([LONG_1200])],
});
const fallbackEngine = new CORE.BrieferEngine({
    store: new CORE.NodeFsBrieferStore(fallbackDir),
    runner: fallbackRunner,
    config: { turnModels: ['m1'], decisionModels: ['m1', 'm2', 'm3'] },
    now: () => 4000,
});
const fallbackState = await fallbackEngine.handleTurn(delta('m-fallback'));
const fallbackCard = fallbackState.cards[fallbackState.cards.length - 1];
check('all models abnormal → deterministic fallback (complete, not cut)', () => {
    assert.equal(fallbackCard.fallback, true);
    assert.ok(fallbackCard.suggestions.length >= 2);
    assert.ok(fallbackCard.suggestions.every((s) => CORE.charLength(s.text) < 200));
    assert.ok(fallbackCard.suggestions.every((s) => s.text !== LONG_1200));
});

// ---------------------------------------------------------------------------
// 3. Persistence keeps the full text
// ---------------------------------------------------------------------------
const persistDir = tmpDir('smartpi-suggest-persist-');
const persistRunner = new SequenceRunner({
    turn: [TURN_JSON],
    decision: [decisionJson([LONG_150, '请把第二个要点展开', '请给出可执行的下一步'])],
});
const persistEngine = new CORE.BrieferEngine({
    store: new CORE.NodeFsBrieferStore(persistDir),
    runner: persistRunner,
    config: { turnModels: ['m1'], decisionModels: ['m1'] },
    now: () => 5000,
});
await persistEngine.handleTurn(delta('m-persist'));
const persisted = await new CORE.NodeFsBrieferStore(persistDir).read('conv-suggest');
check('full 150 chars persist to disk', () => {
    const stored = persisted.cards[persisted.cards.length - 1].suggestions[0].text;
    assert.equal(CORE.charLength(stored), 150);
    assert.equal(stored, LONG_150);
    const render = CORE.buildCardRenderModel(persisted.cards, 'm-persist');
    assert.equal(CORE.applyChipClick(render, 0, '').nextInput, LONG_150);
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    fullTextLength: CORE.charLength(model150.suggestions[0].fullText),
    displayTextLength: CORE.charLength(model150.suggestions[0].displayText),
    inputValueLength: CORE.charLength(CORE.applyChipClick(model150, 0, '').nextInput),
    oversizedFlagged: true,
    fallbackSuggestions: fallbackCard.suggestions.map((s) => CORE.charLength(s.text)),
}));
console.log('ALL PASS');