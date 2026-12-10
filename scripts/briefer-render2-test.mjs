#!/usr/bin/env node
/**
 * briefer-render2-test.mjs — offline assertions for Render2's pure layer.
 *
 * Covers:
 *  - Mermaid normalization: fence stripping, one-line mindmap layout,
 *    reserved-label chars, idempotence, exactly one render-time fence.
 *  - Readable fallback outline (no raw Mermaid header in the main view).
 *  - Vault-scoped Mermaid trust helper: read/apply/off/idempotence and the
 *    unsupported-API path (must NOT pretend trust was granted).
 *  - Source contract: summary/explanation go through Obsidian's
 *    MarkdownRenderer, not textContent / a bespoke parser.
 *
 * No Obsidian, no DOM, no network. Exit 0 only when every assertion passes.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-render2-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, [
    `export * from ${JSON.stringify(path.join(ROOT, 'src/briefer/core/index.ts'))};`,
    `export * from ${JSON.stringify(path.join(ROOT, 'src/utils/mermaidTrust.ts'))};`,
].join('\n'));
const outfile = path.join(tmp, 'render2.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    target: 'node16',
    external: ['obsidian'],
});
const core = require(outfile);

const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

// ---------------------------------------------------------------------------
// Mermaid normalization
// ---------------------------------------------------------------------------
check('strips mermaid fences', () => {
    const code = core.normalizeMermaidCode('```mermaid\nflowchart TD\n  A-->B\n```');
    assert.equal(code, 'flowchart TD\n  A-->B');
    assert.ok(!code.includes('```'), 'fence leaked into the render payload');
});

check('one-line mindmap gets its own indented line', () => {
    const code = core.normalizeMermaidCode('mindmap root((Markdown笔记工具))');
    const lines = code.split('\n');
    assert.equal(lines[0], 'mindmap');
    assert.equal(lines[1], '  root((Markdown笔记工具))');
    assert.ok(!lines[0].includes('root'), 'root stayed on the header line');
});

check('one-line mindmap with children keeps the hierarchy guess', () => {
    const code = core.normalizeMermaidCode('mindmap root((A)) child-one child-two');
    assert.equal(code, 'mindmap\n  root((A))\n    child-one\n    child-two');
});

check('multi-line mindmap is untouched', () => {
    const input = 'mindmap\n  root((A))\n    B\n    C';
    assert.equal(core.normalizeMermaidCode(input), input);
});

check('reserved label chars are neutralized, shapes preserved', () => {
    const code = core.normalizeMermaidCode('flowchart TD\n  A[ls | head] --> B{ok}');
    assert.equal(code, 'flowchart TD\n  A[ls / head] --> B{ok}');
    assert.ok(!/\[[^\]\n]*\|[^\]\n]*\]/.test(code), 'pipe survived inside a label');
});

check('normalization is idempotent', () => {
    const once = core.normalizeMermaidCode('```mermaid\nmindmap root((X))\n```');
    assert.equal(core.normalizeMermaidCode(once), once);
});

check('only one fence is ever handed to the renderer', () => {
    const code = core.normalizeMermaidCode('```mermaid\nflowchart TD\n A-->B\n```');
    const wrapped = '```mermaid\n' + code + '\n```';
    assert.equal((wrapped.match(/```/g) || []).length, 2, 'exactly one opening + one closing fence');
});

check('normalizeDiagram persists the mindmap fix', () => {
    const diagram = core.normalizeDiagram('mindmap', 'mindmap root((主题))');
    assert.equal(diagram.type, 'mindmap');
    assert.equal(diagram.degraded, false);
    assert.ok(diagram.code.split('\n').length >= 2);
    assert.equal(diagram.code.split('\n')[0], 'mindmap');
});

// ---------------------------------------------------------------------------
// Readable fallback outline
// ---------------------------------------------------------------------------
check('flowchart outline is readable and header-free', () => {
    const outline = core.mermaidFallbackOutline('flowchart TD\n  U[用户目标] --> T{本轮处理}\n  T --> R[结果]');
    const joined = outline.join('\n');
    assert.ok(outline.length >= 2, 'expected at least two readable lines');
    assert.ok(joined.includes('用户目标'), joined);
    assert.ok(joined.includes('结果'), joined);
    assert.ok(!joined.includes('flowchart TD'), 'raw header leaked into the main view');
    assert.ok(!joined.includes('-->'), 'raw arrow syntax leaked into the main view');
});

check('mindmap outline keeps hierarchy bullets', () => {
    const outline = core.mermaidFallbackOutline('mindmap root((中心))\n  A\n  B');
    const joined = outline.join('\n');
    assert.ok(joined.includes('• 中心'), joined);
    assert.ok(joined.includes('• A') && joined.includes('• B'), joined);
    assert.ok(!joined.includes('(('), 'shape markers leaked into the outline');
});

check('sequence outline reads as actors and messages', () => {
    const outline = core.mermaidFallbackOutline('sequenceDiagram\n  participant A\n  A->>B: 请求\n  B-->>A: 响应');
    const joined = outline.join('\n');
    assert.ok(joined.includes('参与者'), joined);
    assert.ok(joined.includes('A → B：请求'), joined);
    assert.ok(joined.includes('B → A：响应'), joined);
});

check('empty / garbage input never throws and yields an array', () => {
    assert.deepEqual(core.mermaidFallbackOutline(''), []);
    assert.ok(Array.isArray(core.mermaidFallbackOutline('```\n```')));
    assert.ok(Array.isArray(core.mermaidFallbackOutline('flowchart TD\n  %%%% broken')));
});

// ---------------------------------------------------------------------------
// Mermaid trust (fake vault-local-storage host)
// ---------------------------------------------------------------------------
function fakeApp(initial = null) {
    const store = new Map();
    if (initial !== null) store.set('mermaid-vault-trust', initial);
    const events = [];
    return {
        store,
        events,
        loadLocalStorage(key) { return store.has(key) ? store.get(key) : null; },
        saveLocalStorage(key, data) { data ? store.set(key, data) : store.delete(key); },
        workspace: { trigger(name) { events.push(name); } },
    };
}

check('unsupported API is reported, never faked', () => {
    const bare = {};
    assert.equal(core.mermaidTrustSupported(bare), false);
    assert.equal(core.readMermaidTrust(bare), false);
    assert.equal(core.applyMermaidTrust(bare, true), false);
});

check('enabling writes the vault-scoped key and repaints', () => {
    const app = fakeApp();
    assert.equal(core.applyMermaidTrust(app, true), true);
    assert.equal(app.store.get('mermaid-vault-trust'), true);
    assert.equal(core.readMermaidTrust(app), true);
    assert.deepEqual(app.events, ['post-processor-change']);
});

check('disabling removes the key, restoring the Obsidian guard', () => {
    const app = fakeApp(true);
    assert.equal(core.applyMermaidTrust(app, false), true);
    assert.equal(app.store.has('mermaid-vault-trust'), false);
    assert.equal(core.readMermaidTrust(app), false);
    assert.deepEqual(app.events, ['post-processor-change']);
});

check('no-op when the flag already matches (no repeated repaint)', () => {
    const app = fakeApp(true);
    assert.equal(core.applyMermaidTrust(app, true), true);
    assert.deepEqual(app.events, []);
});

// Pele (Obsidian 1.15+) — capability probe, not a version string.
const peleWindow = { pele: { render() {}, enableZoom() {} } };

check('Pele is detected by capability', () => {
    assert.equal(core.detectMermaidRenderer(peleWindow), 'pele');
    assert.equal(core.hasPeleRenderer(peleWindow), true);
    assert.equal(core.detectMermaidRenderer({}), 'legacy');
    assert.equal(core.detectMermaidRenderer(undefined), 'legacy');
    assert.equal(core.hasPeleRenderer({ pele: {} }), false, 'a bare object is not the renderer');
});

check('the Pele engine script is an early capability signal (pre-window.pele)', () => {
    const doc = { querySelector: (sel) => (sel.includes('pele.min.js') ? {} : null) };
    assert.equal(core.detectMermaidRenderer({}, doc), 'pele');
    const app = fakeApp();
    assert.equal(core.applyMermaidTrust(app, true, {}, doc), true);
    assert.equal(app.store.has('mermaid-vault-trust'), false, 'onload wrote trust before Pele global landed');
});

check('1.15+ Pele never writes trust and clears a stale 1.14 flag', () => {
    const fresh = fakeApp();
    assert.equal(core.applyMermaidTrust(fresh, true, peleWindow), true);
    assert.equal(fresh.store.has('mermaid-vault-trust'), false, 'Pele path wrote trust');
    assert.deepEqual(fresh.events, [], 'Pele path repainted for nothing');

    const stale = fakeApp(true);
    assert.equal(core.applyMermaidTrust(stale, true, peleWindow), true);
    assert.equal(stale.store.has('mermaid-vault-trust'), false, 'stale trust survived on 1.15');
    assert.deepEqual(stale.events, ['post-processor-change']);
});

check('legacy path is unchanged (trust still written on 1.14)', () => {
    const app = fakeApp();
    assert.equal(core.applyMermaidTrust(app, true, {}), true);
    assert.equal(app.store.get('mermaid-vault-trust'), true);
});

// ---------------------------------------------------------------------------
// Source contract: native Markdown, no bespoke parser / new dependency
// ---------------------------------------------------------------------------
const chatSource = fs.readFileSync(path.join(ROOT, 'src/ui/components/ChatHistory.ts'), 'utf8');
check('summary + explanation use the Obsidian Markdown renderer', () => {
    assert.ok(chatSource.includes('renderCardMarkdown(summaryEl'), 'summary is not routed through markdown');
    assert.ok(chatSource.includes("row.createDiv({ cls: 'briefer-inline-explanation-text' })"), 'explanation text element missing');
    assert.ok(chatSource.includes('renderCardMarkdown(textEl'), 'explanation is not routed through markdown');
    assert.ok(chatSource.includes('MarkdownRenderer.render'), 'Obsidian renderer missing');
    assert.ok(!chatSource.includes("'briefer-inline-summary', text:"), 'summary still rendered as textContent');
});

check('diagram success is asserted by the diagram svg, not any svg', () => {
    // The parse-error UIs carry icon svgs — a bare querySelector('svg')
    // would report a broken diagram as rendered.
    assert.ok(chatSource.includes('svg.pele'), 'Pele root svg is not part of the success check');
    assert.ok(chatSource.includes(".mermaid svg, .mermaid-wrapper svg"), 'legacy success check was dropped');
    assert.ok(!chatSource.includes("el.querySelector('svg')"), 'bare svg selector would match an icon');
    assert.ok(chatSource.includes('is-guarded'), 'legacy guard state not detected');
    assert.ok(chatSource.includes('pele-error'), 'Pele parse-error UI not detected');
});

check('thin fullscreen wrapper clones the native svg (no second engine)', () => {
    assert.ok(chatSource.includes("text: '展开大图'"), 'fullscreen entry missing');
    assert.ok(chatSource.includes('cloneNode(true)'), 'native svg is not cloned into the modal');
    assert.ok(chatSource.includes('enableZoom'), 'Pele native zoom is not reused');
    assert.ok(!chatSource.includes('themeVariables'), 'custom Mermaid themeVariables are forbidden');
});

check('no new Markdown/Mermaid dependency', () => {
    const { execFileSync } = require('node:child_process');
    const deps = (text) => {
        const pkg = JSON.parse(text);
        return Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).sort();
    };
    const current = deps(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const baseline = deps(execFileSync('git', ['show', 'HEAD:package.json'], { cwd: ROOT, encoding: 'utf8' }));
    assert.deepEqual(current, baseline, 'dependency list changed');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
    console.error(`FAIL (${failures.length})`);
    for (const failure of failures) console.error('  - ' + failure);
    process.exit(1);
}
console.log('PASS briefer-render2-test (normalization, outline, trust, native markdown)');