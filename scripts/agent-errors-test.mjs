#!/usr/bin/env node
/**
 * agent-errors-test.mjs — deterministic harness for src/utils/agentErrors.ts
 * (the raw-error → actionable-guidance classifier behind every UI failure
 * message).
 *
 * Repo tradition: no test framework — `npm run build` + script harnesses.
 * Everything is synthetic; nothing touches the vault or the network.
 *
 * The cases that matter most are the NEGATIVE ones: the classifier runs on
 * EVERY un-prefixed failure, so a loose keyword match would relabel tool
 * errors ("ENOENT: open x.md") as model problems. Each PASS below pins one of
 * those boundaries, plus the 2026-09-11 regression that motivated the model
 * branch (a revoked deepseek key surfaced as a bare "401 … Run /login",
 * leaving the user no hint that the fix was to pick another model).
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-agenterrors-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'utils', 'agentErrors.ts'))};\n`);
const bundlePath = path.join(tmp, 'agentErrors.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const { friendlyAgentError } = createRequire(bundlePath)(bundlePath);

const LABEL = 'agent-plan/glm-5.3-flash';
const MODEL_GUIDANCE = '不可用（key 失效';

let passed = 0;
let failed = 0;
const results = [];
function check(name, cond, detail) {
    if (cond) { passed++; results.push(`PASS ${name}`); }
    else { failed++; results.push(`FAIL ${name}${detail !== undefined ? ' — got: ' + JSON.stringify(detail) : ''}`); }
}

/** Classify one raw provider/tool error the way the UI does. */
const classify = (raw, label = LABEL) => friendlyAgentError(new Error(raw), 'prime', label);

// ① Revoked key (2026-09-11 live repro) → names the model + the way out.
const revoked = classify('401 Authentication Fails, Your api key: ****a9c9 is invalid\n\nRun /login to update credentials.');
check('revoked-key-is-model-problem', revoked.includes(MODEL_GUIDANCE) && revoked.includes(LABEL), revoked);

// ② Expired plan/quota (zai 429) → same branch.
const expired = classify('429 Your GLM Coding Plan package has expired and is temporarily unavailable.');
check('expired-plan-is-model-problem', expired.includes(MODEL_GUIDANCE) && expired.includes(LABEL), expired);

// ③ Retired upstream model → same branch (not a transient retry).
const retired = classify('Model x-preview-f-free is not supported');
check('retired-model-is-model-problem', retired.includes(MODEL_GUIDANCE), retired);

// ④ A plain rate limit is TRANSIENT — the classifier must leave it alone.
const rateLimit = classify('429 Rate limit reached for requests, please retry later');
check('rate-limit-stays-raw', rateLimit === '429 Rate limit reached for requests, please retry later', rateLimit);

// ⑤ Tool errors keep their own wording (no digit/keyword false positives).
const toolErr = classify("ENOENT: no such file or directory, open '/vault/notes/x.md'");
check('tool-error-untouched', toolErr.startsWith('ENOENT:'), toolErr);
const toolErr2 = classify('grep: no such file — 401 lines scanned in 403 files');
check('tool-error-with-numbers-untouched', toolErr2.startsWith('grep:'), toolErr2);
const permErr = classify("EACCES: permission denied, open '/vault/notes/x.md'");
check('filesystem-permission-untouched', permErr.startsWith('EACCES:'), permErr);

// ⑥ The older spawn guidance still wins its own errors (no branch overreach).
const spawnErr = classify('spawn prime-agent ENOENT');
check('spawn-guidance-preserved', spawnErr.includes('未找到 prime-agent 命令') && !spawnErr.includes(MODEL_GUIDANCE), spawnErr);

// ⑦ An already-translated (prefixed) error passes through verbatim.
const prefixed = classify('SmartPi: 未找到 API key：请在 ~/.pi/agent/auth.json 配置');
check('prefixed-error-verbatim', prefixed === 'SmartPi: 未找到 API key：请在 ~/.pi/agent/auth.json 配置', prefixed);

// ⑧ No model label available → still actionable, just unnamed.
// (Call the exported function directly: the `classify` helper's default
// parameter would swallow an explicit `undefined`.)
const unnamed = friendlyAgentError(new Error('401 invalid api key'), 'prime');
check('guidance-without-label', unnamed.includes('当前配置的模型'), unnamed);

// ⑨ Guidance never hides the original error (the UI prints both).
check('raw-error-preserved', revoked.includes('原始报错：') && revoked.includes('****a9c9'), revoked);

// ⑩ Image refusals name the model and point at the model picker — and must
// beat the model-unavailable bucket ("is not supported" would match it).
const imageRefused = classify('Model fake/textonly does not accept image input.');
check('image-refusal-actionable',
    imageRefused.includes('不支持图片输入') && imageRefused.includes('切换模型') && imageRefused.includes(LABEL),
    imageRefused);
check('image-refusal-not-model-unavailable', !imageRefused.includes(MODEL_GUIDANCE), imageRefused);
const piImageRefused = classify('Images are not supported by the current model');
check('pi-image-wording-actionable', piImageRefused.includes('不支持图片输入'), piImageRefused);

// ⑪ Unrelated image errors keep their own wording (no keyword overreach).
const imageToolErr = classify('error: could not decode image /vault/pic.png');
check('image-tool-error-untouched', imageToolErr === 'error: could not decode image /vault/pic.png', imageToolErr);

console.log(results.join('\n'));
console.log(`cases=${passed + failed}`);
if (failed > 0) {
    console.log(`FAILED ${failed}`);
    process.exit(1);
}
console.log('ALL PASS');
