#!/usr/bin/env node
/**
 * durable-reply-test.mjs — offline tests for the JSONL durable-reply
 * fallback (src/core/durableReply.ts). Zero Obsidian, zero vault.
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-durable-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export { extractLastAssistantTextSince } from ${JSON.stringify(path.join(ROOT, 'src', 'core', 'durableReply.ts'))};\n`);
const outfile = path.join(tmp, 'mod.mjs');
await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'silent' });
const { extractLastAssistantTextSince } = await import(outfile);

const msg = (id, role, content, ts) => JSON.stringify({ type: 'message', id, timestamp: new Date(ts).toISOString(), message: { role, content, timestamp: ts } });
const cases = [];
const check = (name, got, want) => cases.push([name, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`]);

const T0 = 1_000_000;
const raw = [
    msg('u1', 'user', [{ type: 'text', text: 'q' }], T0 - 500),
    msg('a0', 'assistant', [{ type: 'text', text: 'OLD reply' }], T0 - 100),
    msg('t1', 'toolResult', [{ type: 'text', text: 'tool' }], T0 + 50),
    msg('a1', 'assistant', [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'REAL reply' }], T0 + 100),
].join('\n');

check('adopts-assistant-writen-this-run', extractLastAssistantTextSince(raw, T0), 'REAL reply');
check('ignores-turn-before-run-start', extractLastAssistantTextSince(raw, T0 + 200), null);
check('content-string-shape', extractLastAssistantTextSince(JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'string reply', timestamp: T0 + 10 } }), T0), 'string reply');
check('skips-thinking-only', extractLastAssistantTextSince(JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }], timestamp: T0 + 10 } }), T0), null);
check('skips-non-message-entries', extractLastAssistantTextSince(JSON.stringify({ type: 'tool_started', toolName: 'x', at: T0 + 10 }), T0), null);
check('malformed-lines-skipped', extractLastAssistantTextSince('not json\n' + raw, T0), 'REAL reply');
check('empty-input', extractLastAssistantTextSince('', T0), null);
// No timestamp → cannot be attributed to this run; never recycled.
check('missing-timestamp-not-adopted', extractLastAssistantTextSince(JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'no ts' }] } }), T0), null);

let failed = 0;
for (const [name, ok, detail] of cases) {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + detail}`);
    if (!ok) failed++;
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);