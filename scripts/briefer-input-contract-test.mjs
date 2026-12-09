#!/usr/bin/env node
/**
 * briefer-input-contract-test.mjs — task card SmartPi-Briefer-Inline-Fix1 #1/#4.
 *
 * The ONLY input a Briefer prompt may see is the final deliverable (plus the
 * user's own words for the decision call). Tool trace (names / output tails),
 * intermediate assistant messages, thinking and errors are process evidence:
 * they may live in the capture/event log, never in a prompt.
 *
 * The fixture deliberately makes deliverable and trace LOOK different:
 *   finalText  = "最终交付：…索引…"
 *   trace      = bash tail "TOOL-OUTPUT-SECRET-…", intermediate "中间助手…"
 * so a prompt that leaks either is unambiguous.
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

async function loadCore() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-input-contract-'));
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

const USER_TEXT = '用户目标：确认投递摘要是否只来自最终交付';
const STEER_TEXT = '插话：请只按最终交付总结，不要解释过程';
const FINAL_TEXT = '最终交付：已把三个源文件整理成一份索引，包含章节标题与链接，可直接用于检索。';
const TOOL_SECRET = 'TOOL-OUTPUT-SECRET-' + 'z'.repeat(180);
const INTERMEDIATE = '中间助手消息 INTERMEDIATE-ONLY-过程叙述';
const THINKING = 'THINKING-ONLY-内部推理';

const TURN_JSON = {
    summary: '本轮交付了一份包含章节标题与链接的索引。',
    diagram: { type: 'flowchart', code: 'flowchart TD\n  A[源文件] --> B[索引]' },
};
const DECISION_JSON = {
    explanation: { position: '索引已经交付', tradeoff: '继续核对更稳妥，但会延后使用', ranking: '第 1 条先验证索引，后两条补充范围' },
    suggestions: [{ text: '请验证索引里的链接是否都能打开' }, { text: '请把索引按章节重排' }, { text: '请补充缺失的两个小节' }],
};

function deliverableDelta() {
    return {
        conversationId: 'conv-contract',
        lastMessageId: 'msg-contract',
        userText: USER_TEXT,
        events: [
            { type: 'user', text: USER_TEXT },
            { type: 'user', text: STEER_TEXT },
            { type: 'tool', name: 'bash', status: 'start', outputTail: '' },
            { type: 'tool', name: 'bash', status: 'end', outputTail: TOOL_SECRET },
            { type: 'assistant', text: INTERMEDIATE },
            { type: 'assistant', text: THINKING },
            { type: 'error', message: 'ERR-TRACE-ONLY' },
            { type: 'assistant', text: FINAL_TEXT },
        ],
        finalText: FINAL_TEXT,
        error: 'ERR-TRACE-ONLY',
    };
}

class RecordingRunner {
    constructor() {
        this.calls = [];
    }
    async complete(req) {
        this.calls.push(req);
        return {
            text: JSON.stringify(req.system.includes('决策助手') ? DECISION_JSON : TURN_JSON),
            model: req.model,
            conversationId: 'cid-contract',
        };
    }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-input-contract-store-'));
const runner = new RecordingRunner();
const engine = new CORE.BrieferEngine({
    store: new CORE.NodeFsBrieferStore(tmp),
    runner,
    config: { llmPath: 'llm', userPath: tmp, dbPath: path.join(tmp, 'logs.db') },
    promptsDir: path.join(ROOT, 'src', 'briefer', 'core', 'prompts'),
    now: () => 1000,
});
await engine.handleTurn(deliverableDelta());
await engine.handleTurn({
    ...deliverableDelta(),
    lastMessageId: 'msg-contract-2',
    userText: '用户目标第二轮：仍然只看交付',
    events: [
        { type: 'user', text: '用户目标第二轮：仍然只看交付' },
        { type: 'tool', name: 'read', status: 'end', outputTail: TOOL_SECRET },
        { type: 'assistant', text: FINAL_TEXT },
    ],
    finalText: FINAL_TEXT,
    error: undefined,
});

const summaryPrompts = runner.calls.filter((c) => c.system.includes('简报')).map((c) => c.prompt);
const decisionPrompts = runner.calls.filter((c) => c.system.includes('决策助手')).map((c) => c.prompt);
const lastSummary = summaryPrompts[summaryPrompts.length - 1];
const lastDecision = decisionPrompts[decisionPrompts.length - 1];
const firstDecision = decisionPrompts[0];

function count(haystack, needle) {
    if (!needle) return 0;
    return haystack.split(needle).length - 1;
}

check('both prompt kinds were recorded', () => {
    assert.ok(summaryPrompts.length >= 2, `summary calls=${summaryPrompts.length}`);
    assert.ok(decisionPrompts.length >= 2, `decision calls=${decisionPrompts.length}`);
});

check('summary prompt contains the final deliverable', () => {
    assert.ok(lastSummary.includes(FINAL_TEXT), 'finalText missing from summary prompt');
    assert.ok(lastSummary.includes('<本轮最终交付>'), 'deliverable block missing');
});

check('summary prompt contains ZERO process narration', () => {
    assert.equal(count(lastSummary, '工具：'), 0, '工具： leaked');
    assert.equal(count(lastSummary, 'bash'), 0, 'tool name leaked');
    assert.equal(count(lastSummary, 'read'), 0, 'second tool name leaked');
    assert.equal(count(lastSummary, TOOL_SECRET.slice(0, 60)), 0, 'tool output copied');
    assert.equal(count(lastSummary, INTERMEDIATE), 0, 'intermediate assistant message leaked');
    assert.equal(count(lastSummary, THINKING), 0, 'thinking leaked');
    assert.equal(count(lastSummary, 'ERR-TRACE-ONLY'), 0, 'error trace leaked');
});

check('summary/diagram prompt carries NO user text by design', () => {
    assert.equal(count(lastSummary, USER_TEXT), 0, 'user text leaked into summary prompt');
    assert.equal(count(lastSummary, STEER_TEXT), 0, 'steer text leaked into summary prompt');
    // Turn 2 must not smuggle prior-turn summaries into a deliverable prompt.
    assert.equal(count(lastSummary, '本轮交付了一份包含章节标题与链接的索引'), 0, 'history summary leaked');
});

check('decision prompt contains session user texts + final deliverable', () => {
    // Turn 1 had a main prompt plus a steer message: both are "session user
    // texts" and both must reach the decision call.
    assert.ok(firstDecision.includes(USER_TEXT), 'user text missing');
    assert.ok(firstDecision.includes(STEER_TEXT), 'steer text missing');
    assert.ok(firstDecision.includes(FINAL_TEXT), 'finalText missing');
    assert.ok(firstDecision.includes('<用户输入>'), 'user block missing');
    assert.ok(firstDecision.includes('<本轮最终交付>'), 'deliverable block missing');
    assert.ok(lastDecision.includes('用户目标第二轮：仍然只看交付'), 'turn-2 user text missing');
    assert.ok(lastDecision.includes(FINAL_TEXT), 'turn-2 finalText missing');
});

check('decision prompt contains ZERO tool trace / intermediate assistant', () => {
    assert.equal(count(lastDecision, '工具：'), 0, '工具： leaked');
    assert.equal(count(lastDecision, 'bash'), 0, 'tool name leaked');
    assert.equal(count(lastDecision, 'read'), 0, 'tool name leaked');
    assert.equal(count(lastDecision, TOOL_SECRET.slice(0, 60)), 0, 'tool output copied');
    assert.equal(count(lastDecision, INTERMEDIATE), 0, 'intermediate assistant message leaked');
    assert.equal(count(lastDecision, THINKING), 0, 'thinking leaked');
});

check('splitTurn separates deliverable from trace', () => {
    const split = CORE.splitTurn(deliverableDelta());
    assert.deepEqual(split.deliverable.userTexts, [USER_TEXT, STEER_TEXT]);
    assert.equal(split.deliverable.finalText, FINAL_TEXT);
    assert.equal(split.trace.tools.length, 2);
    assert.ok(split.trace.tools.some((t) => t.outputTail === TOOL_SECRET));
    assert.ok(split.trace.errors.includes('ERR-TRACE-ONLY'));
    // Process-negative fixture: the trace is DIFFERENT from the deliverable,
    // so "summary only reflects the deliverable" is provable by input.
    assert.ok(!FINAL_TEXT.includes('bash') && !FINAL_TEXT.includes(INTERMEDIATE));
});

check('process-negative: summary prompt has no step narration', () => {
    // The fixture finalText names only the delivery (索引/章节/链接); any
    // "执行了 bash/read" wording could only come from trace.
    assert.ok(!/(执行了|调用了|使用了)\s*(bash|read|write)/.test(lastSummary), 'step narration present');
});

const diagnosticStream = fs.readFileSync(path.join(tmp, 'conv-contract.jsonl'), 'utf-8');
check('trace survives in the diagnostic event stream', () => {
    assert.ok(diagnosticStream.includes('TOOL-OUTPUT-SECRET-'), 'trace was not retained for debugging');
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    summaryPrompts: summaryPrompts.length,
    decisionPrompts: decisionPrompts.length,
    toolLineCount: [count(lastSummary, '工具：'), count(lastDecision, '工具：')],
    toolNameCount: [count(lastSummary, 'bash'), count(lastDecision, 'bash')],
    intermediateCount: [count(lastSummary, INTERMEDIATE), count(lastDecision, INTERMEDIATE)],
    summaryHasUserText: lastSummary.includes(USER_TEXT),
    decisionHasUserText: lastDecision.includes(USER_TEXT),
    summaryChars: lastSummary.length,
    decisionChars: lastDecision.length,
}));
console.log('ALL PASS');