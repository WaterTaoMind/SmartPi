#!/usr/bin/env node
/**
 * briefer-header-polish-test.mjs — offline assertions for the collapsed card
 * header cleanup (Render2-Polish).
 *
 * Contract:
 *  - The one-line header (`第 N 轮 · <summary 第一句>`) never shows inline
 *    Markdown markers (`**`, `*`, `_`, backticks, `[](...)`).
 *  - The readable words survive; the header is never blanked.
 *  - The stored summary is untouched — the expanded body still renders it
 *    through Obsidian's MarkdownRenderer (that path is not changed here).
 *
 * No Obsidian, no DOM, no network.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-header-polish-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src/briefer/core/index.ts'))};\n`);
const outfile = path.join(tmp, 'core.cjs');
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
const MARKER = /\*\*|`|\[[^\]]*\]\([^)]*\)/;

check('stripInlineMarkdown is exported', () => {
    assert.equal(typeof core.stripInlineMarkdown, 'function');
});

check('bold markers are removed, words kept', () => {
    assert.equal(core.stripInlineMarkdown('本轮交付了一个 **Mermaid 渲染探针**。'), '本轮交付了一个 Mermaid 渲染探针。');
});

check('inline code markers are removed, words kept', () => {
    assert.equal(core.stripInlineMarkdown('先用 `flowchart` 验证原生出图。'), '先用 flowchart 验证原生出图。');
});

check('link syntax is removed, label kept', () => {
    assert.equal(
        core.stripInlineMarkdown('再检查 [Obsidian 文档](https://help.obsidian.md) 的说明。'),
        '再检查 Obsidian 文档 的说明。',
    );
});

check('image syntax degrades to alt text', () => {
    assert.equal(core.stripInlineMarkdown('见 ![结构图](assets/a.png) 所示。'), '见 结构图 所示。');
});

check('italic markers are removed', () => {
    assert.equal(core.stripInlineMarkdown('这是一个 *斜体* 与 _另一种_ 的例子。'), '这是一个 斜体 与 另一种 的例子。');
});

check('mixed Markdown leaves no bare markers', () => {
    const out = core.stripInlineMarkdown('**加粗**、`code`、[链接](https://example.com) 混排。');
    assert.ok(!MARKER.test(out), `markers survived: ${out}`);
    assert.ok(out.includes('加粗') && out.includes('code') && out.includes('链接'), out);
});

check('snake_case identifiers are not mangled', () => {
    assert.equal(core.stripInlineMarkdown('修改 snake_case 变量，不要动。'), '修改 snake_case 变量，不要动。');
});

check('plain text passes through unchanged', () => {
    assert.equal(core.stripInlineMarkdown('普通的一句话，没有标记。'), '普通的一句话，没有标记。');
});

check('cardTitle uses the cleaned summary and keeps the turn prefix', () => {
    const title = core.cardTitle({
        turnIndex: 7,
        summary: '本轮交付了一个 **Mermaid 渲染探针**: 先用 `flowchart` 验证原生出图，再检查 [Obsidian 文档](https://help.obsidian.md)。',
    });
    assert.ok(title.startsWith('第 7 轮 · '), title);
    assert.ok(!MARKER.test(title), `markers survived: ${title}`);
    assert.ok(title.includes('Mermaid 渲染探针'), title);
    assert.ok(title.includes('flowchart'), title);
    assert.ok(title.includes('Obsidian 文档'), title);
});

check('cardTitle never blanks a marked-up summary', () => {
    const title = core.cardTitle({ turnIndex: 1, summary: '**加粗**、`code`、[链接](https://example.com)' });
    assert.ok(title.length > '第 1 轮 · '.length, title);
    assert.ok(!MARKER.test(title), title);
});

check('cardTitle copes with empty / marker-only summaries', () => {
    assert.equal(core.cardTitle({ turnIndex: 2, summary: '' }), '第 2 轮');
    assert.equal(core.cardTitle({ turnIndex: 3, summary: '**`' }), '第 3 轮');
});

check('cardTitle does not mutate the stored summary', () => {
    const card = { turnIndex: 1, summary: '**加粗**与`代码`' };
    const before = card.summary;
    core.cardTitle(card);
    assert.equal(card.summary, before);
});

check('the 80-char cap still applies after cleaning', () => {
    const summary = '**' + '这是一段很长的摘要文字，'.repeat(12) + '**';
    const title = core.cardTitle({ turnIndex: 1, summary });
    const head = title.slice('第 1 轮 · '.length);
    assert.ok(Array.from(head).length <= 80, `head length ${Array.from(head).length}`);
    assert.ok(head.endsWith('…'), head);
    assert.ok(!head.includes('**'), head);
});

if (failures.length > 0) {
    console.error(`FAIL (${failures.length})`);
    for (const failure of failures) console.error('  - ' + failure);
    process.exit(1);
}
console.log('PASS briefer-header-polish-test (14 checks)');