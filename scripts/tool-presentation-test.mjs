#!/usr/bin/env node
/**
 * tool-presentation-test.mjs — deterministic harness for src/ui/toolPresentation.ts
 * (the pure tool-args → user-facing-phrase module).
 *
 * Repo tradition: no test framework — `npm run build` + script harnesses.
 * Zero network, zero Obsidian: the TS module is bundled with esbuild (it has
 * no imports at all, but bundling keeps the require path identical to the
 * other harnesses) and asserted case by case.
 *
 * Acceptance (task card 2026-09-10, item 2): exit 0, stdout ends with the
 * "cases=N" / "ALL PASS" lines; N >= 12. Covers: write/edit/read paths,
 * bash truncation, grep pattern, ipython's fixed phrase, subagent, unknown
 * fallback, degraded args (null/undefined/non-object/missing field), long
 * path middle-elision, hostile characters, and the "never render undefined
 * or [object Object]" invariant.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-toolpres-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'ui', 'toolPresentation.ts'))};\n`);
const bundlePath = path.join(tmp, 'toolPresentation.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const { toolLabel, toolDetail, truncateMiddle, formatToolElapsed } = createRequire(bundlePath)(bundlePath);

let passed = 0;
let failed = 0;
const results = [];
function check(name, cond, detail) {
    if (cond) {
        passed++;
        results.push(`PASS ${name}`);
    } else {
        failed++;
        results.push(`FAIL ${name}${detail ? ' — got: ' + JSON.stringify(detail) : ''}`);
    }
}

// ① pi write with path → 写入 …
check('write-path-label',
    toolLabel('write', { path: 'AgentOutputs/plan.md' }) === '写入 AgentOutputs/plan.md',
    toolLabel('write', { path: 'AgentOutputs/plan.md' }));

// ② edit → also 写入 family (card spec groups write/edit)
check('edit-path-label',
    toolLabel('edit', { path: 'notes/todo.md' }) === '写入 notes/todo.md',
    toolLabel('edit', { path: 'notes/todo.md' }));

// ③ read → 读取 …
check('read-path-label',
    toolLabel('read', { path: 'package.json' }) === '读取 package.json',
    toolLabel('read', { path: 'package.json' }));
check('read_note-path-label',
    toolLabel('read_note', { path: 'Inbox/x.md' }) === '读取 Inbox/x.md',
    toolLabel('read_note', { path: 'Inbox/x.md' }));

// ④ bash: first word only, long command truncated (label ≤ 40, no leak)
const longCmd = 'for f in $(find . -name "*.ts"); do grep -rn "someVeryLongSearchTerm" "$f"; done';
const bashLabel = toolLabel('bash', { command: longCmd });
check('bash-firstword-label',
    bashLabel === '执行 for' && bashLabel.length <= 40, bashLabel);
check('bash-detail-truncated',
    (() => { const d = toolDetail('bash', { command: longCmd });
        return typeof d === 'string' && d.length <= 120 && d.startsWith('for f in'); })(),
    toolDetail('bash', { command: longCmd }));

// ⑤ grep with pattern → 检索 <pattern>
check('grep-pattern-label',
    toolLabel('grep', { pattern: 'settleTimer' }) === '检索 settleTimer',
    toolLabel('grep', { pattern: 'settleTimer' }));
check('search_vault-query-label',
    toolLabel('search_vault', { query: '芯片验证' }) === '检索 芯片验证',
    toolLabel('search_vault', { query: '芯片验证' }));

// ⑥ ipython → EXACTLY 执行代码 (args are Python source — never parsed)
check('ipython-fixed-label',
    toolLabel('ipython', { code: "import os\nos.chdir('/secret/way')" }) === '执行代码',
    toolLabel('ipython', { code: "import os\nos.chdir('/secret/way')" }));
check('ipython-no-args-still-fixed',
    toolLabel('ipython', null) === '执行代码', toolLabel('ipython', null));
check('ipython-no-source-leak-in-detail',
    toolDetail('ipython', { code: 'print(1)' }) === undefined,
    toolDetail('ipython', { code: 'print(1)' }));

// ⑦ subagent / ask_user_question → Chinese phrases
check('subagent-label', toolLabel('subagent', {}) === '启动子代理', toolLabel('subagent', {}));
check('ask-user-label',
    toolLabel('ask_user_question', { question: '要哪个方案?' }) === '向用户提问',
    toolLabel('ask_user_question', { question: '要哪个方案?' }));

// ⑧ unknown tool → falls back to the tool name itself (sanitized, bounded)
check('unknown-falls-back-to-name',
    toolLabel('custom_tool', { whatever: 1 }) === 'custom_tool',
    toolLabel('custom_tool', { whatever: 1 }));

// ⑨ degraded args: null / undefined / non-object / missing field — safe, no throw
check('degraded-null-write', toolLabel('write', null) === '写入笔记', toolLabel('write', null));
check('degraded-undefined-read', toolLabel('read', undefined) === '读取笔记', toolLabel('read', undefined));
check('degraded-nonobject-bash', toolLabel('bash', 'not-an-object') === '执行命令', toolLabel('bash', 'x'));
check('degraded-missing-field-grep', toolLabel('grep', { other: 'x' }) === '检索文件', toolLabel('grep', { other: 'x' }));
check('degraded-array-args', toolLabel('edit', [1, 2]) === '写入笔记', toolLabel('edit', [1, 2]));
check('degraded-toolname-nonstring', toolLabel(undefined, {}) === '执行工具', toolLabel(undefined, {}));

// ⑩ long path: middle elided, length bounded, basename survives
const deep = 'AgentOutputs/2026-09-10-really-long-run-name/subdir/deeper/final-report.md';
const elided = toolLabel('write', { path: deep });
check('longpath-elided-bounded',
    elided.length <= '写入 '.length + 40
        && elided.includes('…')
        && elided.endsWith('final-report.md')
        && elided.startsWith('写入 AgentO'), elided);
const t = truncateMiddle('abcdefghijklmnopqrstuvwxyz', 10);
check('truncateMiddle-length-bound', t.length <= 10 && t.includes('…'), t);
check('truncateMiddle-passthrough', truncateMiddle('short.md', 40) === 'short.md');
check('truncateMiddle-empty', truncateMiddle('', 10) === '' && truncateMiddle('x', 0) === '');

// ⑪ hostile characters in the path do not break the output
const hostile = toolLabel('write', { path: 'a\nb\tc "quoted" <script>.md' });
check('hostile-path-single-line',
    !hostile.includes('\n') && !hostile.includes('\t') && hostile.startsWith('写入 '), hostile);
check('windows-path-normalized',
    toolLabel('read', { path: 'C:\\Users\\me\\note.md' }) === '读取 C:/Users/me/note.md',
    toolLabel('read', { path: 'C:\\Users\\me\\note.md' }));

// ⑫ nothing ever renders "undefined" / "[object Object]" across a sweep
const sweep = [];
const names = ['write', 'edit', 'read', 'read_note', 'grep', 'find', 'ls', 'search_vault',
    'bash', 'ipython', 'subagent', 'ask_user_question', 'mystery', '', 'IPYTHON'];
const argSets = [null, undefined, {}, 42, 'str', [], { path: {} }, { command: {} },
    { pattern: undefined }, { file: 123 }, { path: { nested: 'x' } }];
for (const n of names) {
    for (const a of argSets) {
        let l;
        try { l = toolLabel(n, a); } catch (e) { sweep.push(`THROW ${n} ${JSON.stringify(a)}: ${e.message}`); continue; }
        if (typeof l !== 'string' || !l.length) sweep.push(`EMPTY ${n} ${JSON.stringify(a)}`);
        if (l.includes('undefined') || l.includes('[object Object]')) sweep.push(`LEAK ${n} ${JSON.stringify(a)} → ${l}`);
        if (l.toLowerCase().includes('ipython')) sweep.push(`JARGON ${n} ${JSON.stringify(a)} → ${l}`);
        if (l.length > 44) sweep.push(`TOOLONG(${l.length}) ${n} ${JSON.stringify(a)} → ${l}`);
        const d = toolDetail(n, a);
        if (d !== undefined && (d.includes('undefined') || d.includes('[object Object]'))) sweep.push(`DETAIL-LEAK ${n} ${JSON.stringify(a)}`);
    }
}
check('sweep-no-throw-no-leak', sweep.length === 0, sweep.slice(0, 5));

// ⑨ long-tool elapsed (2026-11-03 session audit: a silent 2–7 min md2svg step
//    made the panel look dead; the ticker must read like a clock).
check('elapsed-zero', formatToolElapsed(0) === '0 秒', formatToolElapsed(0));
check('elapsed-negative-degrades', formatToolElapsed(-5) === '0 秒', formatToolElapsed(-5));
check('elapsed-nan-degrades', formatToolElapsed(Number.NaN) === '0 秒', formatToolElapsed(Number.NaN));
check('elapsed-59s', formatToolElapsed(59_999) === '59 秒', formatToolElapsed(59_999));
check('elapsed-60s', formatToolElapsed(60_000) === '1 分 00 秒', formatToolElapsed(60_000));
check('elapsed-119s', formatToolElapsed(119_000) === '1 分 59 秒', formatToolElapsed(119_000));
check('elapsed-7min', formatToolElapsed(7 * 60_000 + 3_000) === '7 分 03 秒', formatToolElapsed(7 * 60_000 + 3_000));
check('elapsed-1h', formatToolElapsed(3_600_000) === '1 小时 0 分', formatToolElapsed(3_600_000));

console.log(results.join('\n'));
console.log(`cases=${passed + failed} passed=${passed} failed=${failed}`);
console.log(failed === 0 ? 'ALL PASS' : 'SOME FAIL');
process.exit(failed === 0 ? 0 : 1);
