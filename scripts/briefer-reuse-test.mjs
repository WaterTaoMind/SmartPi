#!/usr/bin/env node
/**
 * briefer-reuse-test.mjs — Prompt2 验收 7 (core reusable).
 *
 * Proves, without Obsidian:
 * 1. `src/briefer/core` has zero `obsidian` / DOM imports.
 * 2. A plain Node script can import the bundled core, load the real prompt
 *    files, run summary + decision through a fake llm runner, and get a
 *    renderable state.
 * 3. The minimal BrieferAdapter contract (capture → summary/decision →
 *    render) is documented and the SmartPi adapter is not required.
 *
 * exit 0 only when every assertion passes.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_DIR = path.join(ROOT, 'src', 'briefer', 'core');
const PROMPTS_DIR = path.join(CORE_DIR, 'prompts');
const require = createRequire(import.meta.url);

const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

// 1) Static purity check -----------------------------------------------------
check('core has no obsidian / DOM imports', () => {
    const output = execFileSync(
        'bash',
        ['-lc', `grep -rnE "from ['\\"]obsidian['\\"]|document\\.|window\\." ${JSON.stringify(CORE_DIR)} | wc -l | tr -d ' '`],
        { cwd: ROOT, encoding: 'utf8' },
    ).trim();
    assert.equal(output, '0', `grep found ${output} host-specific references`);
});

// 2) Node import + real prompt files ----------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-reuse-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(CORE_DIR, 'index.ts'))};\n`);
const outfile = path.join(tmp, 'briefer.cjs');
await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
const core = require(outfile);

const store = {
    files: new Map(),
    async read(id) { return this.files.get(id) || null; },
    async write(id, state) { this.files.set(id, JSON.parse(JSON.stringify(state))); },
    async appendEvent() {},
    async listConversationIds() { return [...this.files.keys()]; },
};
const calls = [];
let cid = 0;
const runner = {
    async complete(req) {
        calls.push(req);
        if (req.system.includes('简报')) {
            return {
                text: JSON.stringify({
                    summary: '本轮交付了一份可复用的 Node 示例。示例读取真实 prompt 文件并产出卡片。',
                    diagram: { type: 'flowchart', code: 'flowchart TD\n A[输入] --> B[卡片]' },
                }),
                model: req.model,
                conversationId: null,
            };
        }
        return {
            text: JSON.stringify({
                explanation: { position: '示例已跑通', tradeoff: '先验证接口，再写适配器', ranking: '先测 core，再接渲染' },
                suggestions: [{ text: '请把示例扩成 OpenCode 适配器骨架' }, { text: '请列出 render 需要的最小字段' }],
            }),
            model: req.model,
            conversationId: req.cid || `cid-${++cid}`,
        };
    },
};

const engine = new core.BrieferEngine({
    store,
    runner,
    config: {},
    settings: { enabled: true, summaryModel: 'G', decisionModel: 'G', fallbackModel: 'F' },
    promptsDir: PROMPTS_DIR,
    now: () => 42,
});
await engine.handleTurn({
    conversationId: 'adapter-conv',
    lastMessageId: 'adapter-msg',
    userText: '验证 core 能否在 Obsidian 之外复用',
    events: [
        { type: 'user', text: '验证 core 能否在 Obsidian 之外复用' },
        { type: 'tool', name: 'bash', status: 'end', outputTail: 'TOOL-TRACE' },
        { type: 'assistant', text: '示例已跑通：summary 与 decision 都由 core 生成。' },
    ],
    finalText: '示例已跑通：summary 与 decision 都由 core 生成。',
});
const state = store.files.get('adapter-conv');
const card = state && state.cards[0];

check('Node import generated summary + decision state', () => {
    assert.ok(state, 'no state persisted');
    assert.ok(card, 'no card persisted');
    assert.ok(card.summary.includes('可复用'), 'summary missing');
    assert.ok(card.diagram && card.diagram.code.includes('flowchart'), 'diagram missing');
    assert.ok(card.suggestions.length >= 2, 'decision suggestions missing');
    assert.equal(card.decisionPending, false);
});
check('real prompt files were used (versions recorded)', () => {
    assert.equal(state.promptVersionSummary, core.loadPromptTemplate('summary', PROMPTS_DIR).version);
    assert.equal(state.promptVersionDecision, core.loadPromptTemplate('decision', PROMPTS_DIR).version);
});
check('render model needs no host adapter to build', () => {
    const models = core.buildVisibleCardModels(state.cards, { allowNone: true });
    assert.equal(models.length, 1);
    assert.equal(models[0].suggestions.length, 2);
    assert.equal(models[0].suggestions[0].primary, true);
    assert.ok(Array.isArray(models[0].summary) === false);
});
check('BrieferAdapter contract is documented', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'src', 'briefer', 'README.md'), 'utf8');
    for (const token of ['captureTurn', 'summary()', 'decision()', 'render(state)']) {
        assert.ok(doc.includes(token), `README missing ${token}`);
    }
    const types = fs.readFileSync(path.join(CORE_DIR, 'types.ts'), 'utf8');
    assert.ok(types.includes('interface BrieferAdapter'), 'BrieferAdapter type missing');
    assert.ok(types.includes('captureTurn'), 'captureTurn missing from type');
    assert.ok(types.includes('render(state'), 'render contract missing from type');
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    adapterInterface: {
        capture: 'BrieferAdapterCapture { conversationId, messageId, goal, userTexts, finalText, lastChosen, recentFinalTexts }',
        run: 'engine.handleTurn(delta) -> BrieferConversationState',
        render: 'BrieferAdapter.render(state) via buildVisibleCardModels()',
    },
    calls: calls.map((c) => ({ cid: c.cid || null, log: !!c.log })),
}));
console.log('ALL PASS');
process.exit(0);