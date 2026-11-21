#!/usr/bin/env node
/**
 * image-rpc-test.mjs — inline images on the RPC wire (2026-11-21).
 *
 * Same harness idiom as settle-test.mjs: PiAgentService is bundled with
 * esbuild (obsidian stubbed), driven against a FAKE agent speaking pi's
 * line protocol. Every command the service writes is journaled to a fixed
 * file; assertions read the journal, never the service's own claims.
 *
 * Scenarios (each on its own service + token-tagged messages):
 *   ① idle + images      → prompt carries [{type:'image',data,mimeType}]
 *   ② idle, no images    → no `images` key at all
 *   ③ UI fields          → name/size never reach the wire
 *   ④ busy + steer       → `steer` carries images
 *   ⑤ busy + followUp    → `follow_up` carries images
 *   ⑥ busy refusal       → auto-requeued `follow_up` still carries images
 *   ⑦ catalog mapping    → get_available_models passes `input` through and
 *                          getModelImageSupport answers allow/block/unknown
 *
 * Expected stdout: PASS lines + `ALL PASS`; exit 0 only when all hold.
 */
import { build } from 'esbuild';
import Module, { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Bundle the service (obsidian stubbed at require time) -------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-image-rpc-'));
const ioLog = path.join(tmp, 'io.log');
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export { PiAgentService } from ${JSON.stringify(path.join(ROOT, 'src', 'services', 'PiAgentService.ts'))};\n`);
const bundlePath = path.join(tmp, 'service.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    external: ['obsidian'],
    logLevel: 'silent',
});
const origLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === 'obsidian') {
        return { App: class {}, MarkdownView: class {}, Notice: class {} };
    }
    return origLoad.call(this, request, ...rest);
};
const { PiAgentService } = createRequire(bundlePath)(bundlePath);

// --- Fake RPC agent -----------------------------------------------------
const fakeAgent = path.join(tmp, 'fake-agent.cjs');
fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const readline = require('readline');
const IO = ${JSON.stringify(ioLog)};
const record = (o) => fs.appendFileSync(IO, JSON.stringify(o) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const emit = (o, ms) => setTimeout(() => out(o), ms);
// A "hold" prompt: the run starts and never ends, so the plugin stays busy
// and the NEXT sendRequest must take the steer/follow_up path.
const onPrompt = (message) => {
    if (message.indexOf('hold') === 0) {
        emit({ type: 'agent_start' }, 20);
        return;
    }
    emit({ type: 'agent_start' }, 20);
    emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }] }, 60);
};
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
    let cmd; try { cmd = JSON.parse(line); } catch { return; }
    record({ ev: 'got', cmd });
    if (cmd.type === 'get_state') {
        out({ type: 'response', id: cmd.id, command: 'get_state', success: true,
            data: { sessionId: 'fake-session', sessionFile: '/tmp/fake.jsonl',
                // Deliberately text-only and WITHOUT input (mirrors prime):
                // the live gate must use this identity + the catalog's input.
                model: { provider: 'fake', id: 'textonly' },
                sessionActions: { queuedCount: 0, steering: [], followUps: [] } } });
    } else if (cmd.type === 'get_available_models') {
        out({ type: 'response', id: cmd.id, command: 'get_available_models', success: true,
            data: { models: [
                { provider: 'fake', id: 'vision', name: 'Vision', input: ['text', 'image'], reasoning: false },
                { provider: 'fake', id: 'textonly', name: 'Text', input: ['text'], reasoning: true },
                { provider: 'fake', id: 'noinput', name: 'NoInput' }
            ] } });
    } else if (cmd.type === 'prompt') {
        if (String(cmd.message || '').indexOf('busyrefuse') === 0) {
            out({ type: 'response', id: cmd.id, command: 'prompt', success: false,
                error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
        } else {
            out({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: {} });
            onPrompt(String(cmd.message || ''));
        }
    } else if (cmd.type === 'follow_up' || cmd.type === 'steer') {
        out({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: {} });
        if (String(cmd.message || '').indexOf('busyrefuse') === 0) {
            emit({ type: 'agent_start' }, 20);
            emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'queued-ok' }] }] }, 60);
        }
    } else if (cmd.id) {
        out({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: {} });
    }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 10000);
`);
fs.chmodSync(fakeAgent, 0o755);

function makeSettings() {
    return {
        piModeConfig: {
            enabled: true,
            agentBackend: 'pi',
            piPath: fakeAgent,
            provider: 'fake',
            model: 'vision',
            sessionDir: path.join(tmp, 'sessions'),
            extensionsDir: '',
            autoApproveProjectTrust: true,
            maxSessionAgeHours: 24,
            attachCurrentNote: false,
            stallWarnSeconds: 0,
        },
        conversations: { meta: {}, lastActive: {} },
        uiPrefs: { chatDisplayMode: 'concise', chatFontScale: 1 },
    };
}

function readIo() {
    try {
        return fs.readFileSync(ioLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
        return [];
    }
}

async function waitForCommand(token, type, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const hit = readIo().find((r) => r.ev === 'got' && r.cmd && r.cmd.type === type
            && String(r.cmd.message || '').includes(token));
        if (hit) return hit.cmd;
        await sleep(40);
    }
    throw new Error(`timeout waiting for ${type} (${token})`);
}

let tokenSeq = 0;
function newService() {
    return new PiAgentService(makeSettings());
}

/** Fire-and-forget a request that may never settle (held run / shutdown). */
function fire(service, request) {
    const p = service.sendRequest(request);
    p.catch(() => {});
    return p;
}

let count = 0;
let failures = 0;
async function testCase(name, fn) {
    count++;
    try {
        await fn();
        console.log(`PASS ${name}`);
    } catch (e) {
        failures++;
        console.log(`FAIL ${name}: ${e && e.message ? e.message : e}`);
    }
}
function eq(actual, expected, label) {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${label || 'value'}: expected ${b}, got ${a}`);
}
function ok(value, label) {
    if (!value) throw new Error(label || 'expected truthy');
}

const pngImage = { type: 'image', data: 'QUJD', mimeType: 'image/png' };

// ① idle + images -------------------------------------------------------
await testCase('idle-prompt-carries-images', async () => {
    const token = `hold#${++tokenSeq}`;
    const service = newService();
    try {
        fire(service, { prompt: token, images: [pngImage, { type: 'image', data: 'WFla', mimeType: 'image/webp' }] });
        const cmd = await waitForCommand(token, 'prompt');
        eq(cmd.type, 'prompt');
        eq(cmd.images, [pngImage, { type: 'image', data: 'WFla', mimeType: 'image/webp' }]);
    } finally {
        service.shutdown();
    }
});

// ② idle without images → key absent -----------------------------------
await testCase('idle-prompt-without-images-has-no-images-key', async () => {
    const token = `hold#${++tokenSeq}`;
    const service = newService();
    try {
        fire(service, { prompt: token });
        const cmd = await waitForCommand(token, 'prompt');
        ok(!('images' in cmd), 'images key present on an image-less prompt');
    } finally {
        service.shutdown();
    }
});

// ③ UI-only fields never reach the wire --------------------------------
await testCase('ui-fields-stripped-from-wire', async () => {
    const token = `hold#${++tokenSeq}`;
    const service = newService();
    try {
        fire(service, {
            prompt: token,
            // Hostile shape: UI attachment fields + the RPC ones.
            images: [{ type: 'image', data: 'QUJD', mimeType: 'image/png', name: 'shot.png', size: 12345 }],
        });
        const cmd = await waitForCommand(token, 'prompt');
        eq(Object.keys(cmd.images[0]).sort(), ['data', 'mimeType', 'type']);
        eq(cmd.images[0], pngImage);
    } finally {
        service.shutdown();
    }
});

// ④ busy + steer --------------------------------------------------------
await testCase('busy-steer-carries-images', async () => {
    const holdToken = `hold#${++tokenSeq}`;
    const steerToken = `steer#${++tokenSeq}`;
    const service = newService();
    try {
        fire(service, { prompt: holdToken });
        await waitForCommand(holdToken, 'prompt');   // run is live → busy
        fire(service, { prompt: steerToken, streamingBehavior: 'steer', images: [pngImage] });
        const cmd = await waitForCommand(steerToken, 'steer');
        eq(cmd.images, [pngImage]);
    } finally {
        service.shutdown();
    }
});

// ⑤ busy + followUp -----------------------------------------------------
await testCase('busy-follow-up-carries-images', async () => {
    const holdToken = `hold#${++tokenSeq}`;
    const followToken = `follow#${++tokenSeq}`;
    const service = newService();
    try {
        fire(service, { prompt: holdToken });
        await waitForCommand(holdToken, 'prompt');
        fire(service, { prompt: followToken, streamingBehavior: 'followUp', images: [pngImage] });
        const cmd = await waitForCommand(followToken, 'follow_up');
        eq(cmd.images, [pngImage]);
    } finally {
        service.shutdown();
    }
});

// ⑥ busy refusal → auto requeue as follow_up WITH images ---------------
await testCase('busy-refusal-requeue-carries-images', async () => {
    const token = `busyrefuse#${++tokenSeq}`;
    const service = newService();
    try {
        fire(service, { prompt: token, images: [pngImage] });
        const cmd = await waitForCommand(token, 'follow_up');
        eq(cmd.images, [pngImage]);
    } finally {
        service.shutdown();
    }
});

// ⑦ catalog mapping + capability verdict -------------------------------
await testCase('catalog-passes-input-and-verdicts', async () => {
    const service = newService();
    try {
        const models = await service.getAvailableModels();
        const vision = models.find((m) => m.id === 'vision');
        const textOnly = models.find((m) => m.id === 'textonly');
        const noInput = models.find((m) => m.id === 'noinput');
        eq(vision.input, ['text', 'image']);
        eq(textOnly.input, ['text']);
        ok(noInput.input === undefined, 'missing input should map to undefined');

        eq(await service.getModelImageSupport('fake', 'vision'), 'allow');
        eq(await service.getModelImageSupport('fake', 'textonly'), 'block');
        eq(await service.getModelImageSupport('fake', 'noinput'), 'unknown');
        eq(await service.getModelImageSupport('fake', 'not-in-catalog'), 'unknown');

        // Live identity wins over the configured model: get_state says
        // textonly (what prime's daemon is actually running), while settings
        // say vision. The gate must block and name the LIVE model.
        eq(await service.getLiveModelImageSupport(),
            { verdict: 'block', provider: 'fake', id: 'textonly' });
    } finally {
        service.shutdown();
    }
});

console.log(`cases=${count}`);
if (failures > 0) {
    console.log(`${failures} FAILED`);
    process.exit(1);
}
console.log('ALL PASS');