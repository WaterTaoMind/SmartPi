#!/usr/bin/env node
/**
 * briefer-prompt2-test.mjs — Prompt2 acceptance fixtures (范围 2/3/5).
 *
 *   node scripts/briefer-prompt2-test.mjs --fixture independent
 *   node scripts/briefer-prompt2-test.mjs --fixture prompt-files
 *
 * independent:
 *   - summary call carries no cid and is not logged
 *   - decision seeds once, then reuses the persisted cid
 *   - decision never receives summary text
 *   - summary failure does not block decision (independent failure paths)
 *   - promptVersionSummary / promptVersionDecision are the file hashes
 *
 * prompt-files:
 *   - summary.md / decision.md load from disk, hash, render variables
 *   - `$&` / `$1` in user content pass through verbatim
 *   - broken file → readable built-in fallback + error, never blank
 *   - user can edit a prompt and the next turn uses it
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
const PROMPTS_DIR = path.join(ROOT, 'src', 'briefer', 'core', 'prompts');
const require = createRequire(import.meta.url);

const fixtureArg = process.argv.indexOf('--fixture');
const FIXTURE = fixtureArg >= 0 ? process.argv[fixtureArg + 1] : '';
if (FIXTURE !== 'independent' && FIXTURE !== 'prompt-files') {
    console.error('usage: node scripts/briefer-prompt2-test.mjs --fixture independent|prompt-files');
    process.exit(2);
}

async function loadCore() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-prompt2-'));
    const entry = path.join(tmp, 'entry.ts');
    fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src', 'briefer', 'core', 'index.ts'))};\n`);
    const outfile = path.join(tmp, 'briefer.cjs');
    await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
    return { core: require(outfile), tmp };
}

const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}
async function checkAsync(name, fn) {
    try { await fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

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

const SUMMARY_JSON = JSON.stringify({
    summary: '本轮交付了一份索引，列出三章标题与链接。还缺第二章的两个小节。',
    diagram: { type: 'flowchart', code: 'flowchart TD\n A[源文件] --> B[索引]' },
});
const DECISION_JSON = JSON.stringify({
    explanation: { position: '索引已交付', tradeoff: '先验收索引能更快投入使用', ranking: '先验链接，再补缺失小节' },
    suggestions: [
        { text: '请逐条打开索引里的链接，确认都能访问' },
        { text: '请补上第二章缺失的两个小节' },
        { text: '请把索引改成一页速查表' },
    ],
});

function delta(n, finalText) {
    return {
        conversationId: 'conv-p2',
        lastMessageId: `m${n}`,
        userText: `用户请求 ${n}`,
        events: [
            { type: 'user', text: `用户请求 ${n}` },
            { type: 'tool', name: 'bash', status: 'end', outputTail: 'TOOL-SECRET' },
            { type: 'assistant', text: finalText },
        ],
        finalText,
    };
}

function makeRunner({ failSummary = false } = {}) {
    const calls = [];
    let cidSeq = 0;
    return {
        calls,
        async complete(req) {
            calls.push(req);
            if (req.system.includes('简报')) {
                if (failSummary) throw new Error('summary model down');
                return { text: SUMMARY_JSON, model: req.model, conversationId: null };
            }
            return {
                text: DECISION_JSON,
                model: req.model,
                conversationId: req.cid || `cid-${++cidSeq}`,
            };
        },
    };
}

if (FIXTURE === 'independent') {
    const { core } = await loadCore();
    const store = memoryStore();
    const runner = makeRunner();
    const engine = new core.BrieferEngine({
        store,
        runner,
        config: {},
        settings: { enabled: true, summaryModel: 'G', decisionModel: 'G', fallbackModel: 'F' },
        promptsDir: PROMPTS_DIR,
        now: () => 1000,
    });
    await engine.handleTurn(delta(1, 'FINAL-1：索引初稿'));
    await engine.handleTurn(delta(2, 'FINAL-2：索引加入第二章'));

    const summaryCalls = runner.calls.filter((c) => c.system.includes('简报'));
    const decisionCalls = runner.calls.filter((c) => c.system.includes('决策助手'));
    const state = store.files.get('conv-p2');
    const summaryTemplate = core.loadPromptTemplate('summary', PROMPTS_DIR);
    const decisionTemplate = core.loadPromptTemplate('decision', PROMPTS_DIR);

    check('two summary + two decision calls', () => {
        assert.equal(summaryCalls.length, 2);
        assert.equal(decisionCalls.length, 2);
    });
    check('summary call has no cid and is not logged', () => {
        for (const call of summaryCalls) {
            assert.equal(call.cid || null, null);
            assert.equal(!!call.log, false);
        }
    });
    check('decision seeds then reuses the persisted cid', () => {
        assert.equal(decisionCalls[0].cid || null, null);
        assert.equal(decisionCalls[0].log, true);
        assert.equal(decisionCalls[0].discoverCid, true);
        assert.equal(decisionCalls[1].cid, 'cid-1');
        assert.equal(decisionCalls[1].discoverCid, false);
        assert.equal(state.brieferCid, 'cid-1');
    });
    check('decision prompt never contains summary text', () => {
        for (const call of decisionCalls) {
            assert.ok(!call.prompt.includes('本轮交付了一份索引'), 'summary leaked into decision');
            assert.ok(!call.prompt.includes('本轮摘要'), 'summary block leaked into decision');
        }
    });
    check('decision prompt carries userModel + finalText + recentFinalTexts', () => {
        const last = decisionCalls[1].prompt;
        assert.ok(last.includes('会话目标'), 'userModel missing');
        assert.ok(last.includes('用户请求 2'), 'current user request missing');
        assert.ok(last.includes('FINAL-2'), 'current finalText missing');
        assert.ok(last.includes('FINAL-1'), 'previous finalText missing');
        assert.ok(last.includes('上次选择'), 'lastChosen block missing');
    });
    check('prompt versions are the effective file hashes', () => {
        assert.equal(state.promptVersionSummary, summaryTemplate.version);
        assert.equal(state.promptVersionDecision, decisionTemplate.version);
        assert.equal(summaryTemplate.source, 'file');
        assert.equal(decisionTemplate.source, 'file');
        assert.match(summaryTemplate.version, /^[0-9a-f]{12}$/);
    });
    check('no task-type branches in the prompt files', () => {
        for (const file of ['summary.md', 'decision.md']) {
            const text = fs.readFileSync(path.join(PROMPTS_DIR, file), 'utf8');
            assert.ok(!/任务类型\s*[:：]|if\s*\(.*(code|research)/i.test(text), `${file} has a task-type branch`);
        }
    });

    // Independent failure: summary down, decision still lands.
    const failStore = memoryStore();
    const failRunner = makeRunner({ failSummary: true });
    const failEngine = new core.BrieferEngine({
        store: failStore,
        runner: failRunner,
        config: {},
        settings: { enabled: true, summaryModel: 'G', decisionModel: 'G', fallbackModel: 'F' },
        promptsDir: PROMPTS_DIR,
        now: () => 1000,
    });
    await failEngine.handleTurn(delta(1, 'FINAL-ONLY'));
    const failedState = failStore.files.get('conv-p2');
    check('summary failure does not block decision', () => {
        assert.ok(failedState.cards[0].summary.length > 0, 'summary fallback missing');
        assert.equal(failedState.cards[0].fallback, true, 'summary fallback not flagged');
        assert.ok(failedState.cards[0].suggestions.length >= 2, 'decision did not land');
        assert.equal(failedState.cards[0].decisionPending, false);
    });
}

if (FIXTURE === 'prompt-files') {
    const { core } = await loadCore();

    check('both files load from disk with a 12-char hash', () => {
        for (const kind of ['summary', 'decision']) {
            const loaded = core.loadPromptTemplate(kind, PROMPTS_DIR);
            assert.equal(loaded.source, 'file');
            assert.equal(loaded.error, null);
            assert.match(loaded.version, /^[0-9a-f]{12}$/);
            assert.equal(loaded.version, core.promptVersion(loaded.text));
        }
    });
    check('YAML frontmatter is stripped (a leading --- breaks the llm CLI)', () => {
        const loaded = core.loadPromptTemplate('summary', PROMPTS_DIR);
        assert.ok(!loaded.text.startsWith('---'), 'frontmatter was not stripped');
        assert.ok(loaded.text.startsWith('你是'), 'prompt body not preserved');
        assert.equal(core.stripPromptFrontmatter('---\na: 1\n---\nbody'), 'body');
    });
    check('variables render and user text with $& / $1 passes through', () => {
        const tricky = '交付含 $& 与 $1 的原样文本';
        const rendered = core.renderPromptTemplate('A {{finalText}} B', { finalText: tricky });
        assert.equal(rendered, `A ${tricky} B`);
        const real = core.renderPromptTemplate(
            core.loadPromptTemplate('summary', PROMPTS_DIR).text,
            { finalText: tricky },
        );
        assert.ok(real.includes(tricky), 'tricky text was altered by replacement');
    });
    check('broken file falls back to a readable built-in template', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-broken-prompt-'));
        fs.writeFileSync(path.join(tmp, 'summary.md'), '# broken\n\n只有说明，没有变量。');
        const broken = core.loadPromptTemplate('summary', tmp);
        assert.equal(broken.source, 'builtin');
        assert.ok(broken.error && broken.error.includes('finalText'), 'error does not name the missing variable');
        assert.ok(broken.text.includes('{{finalText}}'), 'fallback template is not renderable');
        const rendered = core.renderSummaryPrompt(broken.text, { userTexts: [], finalText: '真实交付' });
        assert.ok(rendered.includes('真实交付'), 'fallback prompt is blank/unusable');
    });
    check('missing directory falls back instead of throwing', () => {
        const missing = core.loadPromptTemplate('decision', path.join(os.tmpdir(), 'does-not-exist-p2'));
        assert.equal(missing.source, 'builtin');
        assert.ok(missing.error, 'missing file has no error message');
        assert.ok(missing.text.includes('{{userModel}}'));
    });

    // User-editable: a custom file is used on the next turn.
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-custom-prompts-'));
    fs.writeFileSync(path.join(customDir, 'summary.md'),
        'CUSTOM-SUMMARY-MARKER\n<本轮最终交付>\n{{finalText}}\n</本轮最终交付>\n只输出 JSON：{"summary": string, "diagram": {"type": "flowchart", "code": string}}');
    fs.writeFileSync(path.join(customDir, 'decision.md'),
        'CUSTOM-DECISION-MARKER\n{{userModel}}\n{{finalText}}\n{{lastChosen}}\n{{recentFinalTexts}}\n只输出 JSON：{"explanation": {}, "suggestions": []}');
    const store = memoryStore();
    const runner = makeRunner();
    const engine = new core.BrieferEngine({
        store,
        runner,
        config: {},
        settings: { enabled: true, summaryModel: 'G', decisionModel: 'G', fallbackModel: 'F' },
        promptsDir: customDir,
        now: () => 1000,
    });
    await engine.handleTurn(delta(1, 'FINAL-EDITABLE'));
    const state = store.files.get('conv-p2');
    check('an edited prompt file is used by the next turn', () => {
        assert.ok(runner.calls.some((c) => c.prompt.includes('CUSTOM-SUMMARY-MARKER')), 'custom summary ignored');
        assert.ok(runner.calls.some((c) => c.prompt.includes('CUSTOM-DECISION-MARKER')), 'custom decision ignored');
        for (const file of ['summary.md', 'decision.md']) {
            const text = fs.readFileSync(path.join(customDir, file), 'utf8');
            const expected = core.promptVersion(text);
            const actual = file === 'summary.md' ? state.promptVersionSummary : state.promptVersionDecision;
            assert.equal(actual, expected, `${file} version not recorded`);
        }
    });

    // Default install (task card 2026-12-09): the HOST, not __dirname, tells
    // the engine where the plugin lives. `<pluginDir>/prompts` must win;
    // Obsidian's bundle resolves __dirname to electron.asar/renderer.
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-plugin-dir-'));
    fs.mkdirSync(path.join(pluginDir, 'prompts'));
    for (const file of ['summary.md', 'decision.md']) {
        fs.copyFileSync(path.join(PROMPTS_DIR, file), path.join(pluginDir, 'prompts', file));
    }
    const previousEnv = process.env.SMARTPI_BRIEFER_PROMPTS_DIR;
    delete process.env.SMARTPI_BRIEFER_PROMPTS_DIR;
    try {
        check('plugin dir resolution picks <plugin>/prompts', () => {
            assert.equal(core.resolvePromptsDir(pluginDir), path.join(pluginDir, 'prompts'));
        });
        check('plugin dir resolution falls back to <plugin>/src/briefer/core/prompts', () => {
            const devPlugin = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-dev-plugin-'));
            const nested = path.join(devPlugin, 'src', 'briefer', 'core', 'prompts');
            fs.mkdirSync(nested, { recursive: true });
            for (const file of ['summary.md', 'decision.md']) {
                fs.copyFileSync(path.join(PROMPTS_DIR, file), path.join(nested, file));
            }
            assert.equal(core.resolvePromptsDir(devPlugin), nested);
        });
        const hostStore = memoryStore();
        const hostEngine = new core.BrieferEngine({
            store: hostStore,
            runner: makeRunner(),
            config: {},
            settings: { enabled: true, summaryModel: 'G', decisionModel: 'G', fallbackModel: 'F' },
            pluginDir,
            now: () => 1000,
        });
        await hostEngine.handleTurn(delta(1, 'FINAL-FROM-PLUGIN-DIR'));
        const hostState = hostStore.files.get('conv-p2');
        check('default plugin-dir run records source=file and the file hash', () => {
            const summary = core.loadPromptTemplate('summary', path.join(pluginDir, 'prompts'));
            const decision = core.loadPromptTemplate('decision', path.join(pluginDir, 'prompts'));
            assert.equal(hostState.promptSourceSummary, 'file');
            assert.equal(hostState.promptSourceDecision, 'file');
            assert.equal(hostState.promptVersionSummary, summary.version);
            assert.equal(hostState.promptVersionDecision, decision.version);
            assert.equal(hostState.promptsDir, path.join(pluginDir, 'prompts'));
            assert.equal(hostState.promptFilePathSummary, path.join(pluginDir, 'prompts', 'summary.md'));
            assert.equal(hostState.promptFilePathDecision, path.join(pluginDir, 'prompts', 'decision.md'));
        });
        check('env override still wins over the plugin dir', () => {
            process.env.SMARTPI_BRIEFER_PROMPTS_DIR = PROMPTS_DIR;
            assert.equal(core.resolvePromptsDir(pluginDir), PROMPTS_DIR);
        });
    } finally {
        if (previousEnv === undefined) delete process.env.SMARTPI_BRIEFER_PROMPTS_DIR;
        else process.env.SMARTPI_BRIEFER_PROMPTS_DIR = previousEnv;
    }
}

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({ ok: true, fixture: FIXTURE }));
console.log('ALL PASS');
process.exit(0);