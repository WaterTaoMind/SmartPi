#!/usr/bin/env node
/**
 * stall-watcher-test.mjs — deterministic harness for the tool stall observer
 * (StallWatcher + PiAgentService event-pipeline wiring) and the prime
 * busy-kernel error hint.
 *
 * Repo tradition: no test framework — `npm run build` + script harnesses.
 * Zero network, zero real agents: PiAgentService is bundled with esbuild
 * (the `obsidian` import is stubbed at require time) and driven against a
 * FAKE RPC agent — a shebang node script that speaks pi's line protocol
 * (JSON events on stdout, commands recorded to a file from stdin) — with a
 * 1-second stall threshold instead of the default 300s.
 *
 * Fake-agent plumbing: the scenario is encoded in the prompt MESSAGE and all
 * child-side logging goes to one fixed file — never env vars. Env would be
 * poisoned: PiAgentService caches the login-shell env (getLoginShellEnv),
 * whose capture inherits this harness's environment, so env-provided
 * scenario/log knobs from the first spawn leak into every later one.
 *
 * Expected stdout, in this exact order (task-card acceptance):
 *   PASS stall-warn-fired
 *   PASS stall-getstate-queued
 *   PASS stall-no-auto-abort
 *   PASS tool-end-disarms
 *   PASS notify-once-per-tool
 *   PASS busy-kernel-hint
 * exit 0 only when all six hold. Total runtime is well under 30s.
 */
import { build } from 'esbuild';
import Module, { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Bundle the service under test (obsidian stubbed at require time) ---
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-stall-'));
const ioLog = '/tmp/smartpi-stall-harness-io.log';
fs.rmSync(ioLog, { force: true });
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export { PiAgentService } from ${JSON.stringify(path.join(ROOT, 'src', 'services', 'PiAgentService.ts'))};\n` +
    `export { friendlyAgentError } from ${JSON.stringify(path.join(ROOT, 'src', 'utils', 'agentErrors.ts'))};\n`);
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
const { PiAgentService, friendlyAgentError } = createRequire(bundlePath)(bundlePath);

// --- Fake RPC agent: scenario comes from the prompt message; stdin
//     commands are journaled to a fixed file tagged with the child pid. ---
const fakeAgent = path.join(tmp, 'fake-agent.cjs');
fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const readline = require('readline');
const IO = '/tmp/smartpi-stall-harness-io.log';
const record = (o) => fs.appendFileSync(IO, JSON.stringify(Object.assign({ pid: process.pid }, o)) + '\\n');
record({ ev: 'born' });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const emit = (o, ms) => setTimeout(() => out(o), ms);
// Scenario scripts are keyed off the prompt message — env is unreliable here.
const onPrompt = (message) => {
    if (message.indexOf('scenario:toolend') === 0) {
        emit({ type: 'tool_execution_start', toolName: 'ipython', args: {} }, 50);
        emit({ type: 'tool_execution_end', toolName: 'ipython', isError: false, result: 'ok' }, 250);
    } else {
        // 'scenario:stall' (default): a stuck tool emits NO events after
        // starting — the protocol silence the 2026-09-02 incident hid in
        // (ipython glob over a 17GB tree, 98% CPU, an hour, zero output).
        emit({ type: 'tool_execution_start', toolName: 'ipython',
            args: { code: 'glob.glob("/Users/demo/workspace/**", recursive=True)' } }, 50);
    }
};
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
    let cmd; try { cmd = JSON.parse(line); } catch { return; }
    record({ ev: 'got', cmd });
    if (cmd.type === 'get_state') {
        out({ type: 'response', id: cmd.id, command: 'get_state', success: true,
            data: { sessionId: 'fake-session', sessionFile: '/tmp/fake.jsonl',
                sessionActions: { queuedCount: 2, steering: ['a', 'b'], followUps: [] } } });
    } else if (cmd.type === 'prompt') {
        out({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: {} });
        out({ type: 'agent_start' });
        onPrompt(String(cmd.message || ''));
    } else if (cmd.id) {
        out({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: {} });
    }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 10000); // stay alive while the silence is observed
`);
fs.chmodSync(fakeAgent, 0o755);

function makeSettings(stallWarnSeconds) {
    return {
        piModeConfig: {
            enabled: true,
            agentBackend: 'prime',
            piPath: fakeAgent,          // absolute configured path wins over PATH lookup
            provider: 'fake',
            model: 'fake',
            sessionDir: path.join(tmp, 'sessions'),
            extensionsDir: '',
            autoApproveProjectTrust: true,
            maxSessionAgeHours: 24,
            attachCurrentNote: false,
            stallWarnSeconds,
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

let tokenSeq = 0;
async function drive(scenario, warnSeconds) {
    const token = `${scenario}#${++tokenSeq}`;
    const prompt = `scenario:${scenario}#${token}`;
    const service = new PiAgentService(makeSettings(warnSeconds));
    const warns = [];
    service.setStallHandler((info) => warns.push(info));
    service.sendRequest({ prompt }).catch((e) => console.error(`[${token}] sendRequest rejected: ${e}`));
    // Cold start (spawn + readiness probes) is async; gate the timing window
    // on the prompt actually reaching a fake agent's stdin, and pin the
    // scenario's command stream to that child's pid.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        const hit = readIo().find((r) => r.ev === 'got' && r.cmd && r.cmd.type === 'prompt'
            && String(r.cmd.message || '').includes(token));
        if (hit) {
            const pid = hit.pid;
            return {
                service, warns, pid,
                commands: () => readIo()
                    .filter((r) => r.ev === 'got' && r.pid === pid)
                    .map((r) => r.cmd),
            };
        }
        await sleep(50);
    }
    throw new Error(`fake agent (${token}) never received the prompt; io=${JSON.stringify(readIo())}`);
}

// S1: tool armed, total silence — warn at ~1s, keep observing past 3x the
// threshold (refresh ticks are per-minute, so nothing else may fire).
const s1 = await drive('stall', 1);
await sleep(3400);
const s1cmds = s1.commands();
const firstTicks = s1.warns.filter((w) => w.first);
const okFired = firstTicks.length >= 1
    && firstTicks[0].toolName === 'ipython'
    && firstTicks[0].message.includes('ipython');
const promptIdx = s1cmds.findIndex((c) => c.type === 'prompt');
const getStateAtWarn = promptIdx >= 0
    && s1cmds.some((c, i) => i > promptIdx && c.type === 'get_state');
const okQueued = s1.warns.some((w) => w.message.includes('2 条消息')) && getStateAtWarn;
const okNoAbort = !s1cmds.some((c) => c.type === 'abort');
const okOnce = firstTicks.length === 1 && s1.warns.length === 1;
s1.service.shutdown();

// S2: tool ended — renewed silence must NOT warn (disarm path).
const s2 = await drive('toolend', 1);
await sleep(2600);
const okDisarm = s2.warns.length === 0;
s2.service.shutdown();

// Busy-kernel hint: prime-only branch, actionable 🧹 guidance.
const busyRaw = 'Error executing tool: KernelBusyAfterInterruptError: '
    + 'Interrupted IPython cell is still running; the kernel is busy.';
const primeText = friendlyAgentError(new Error(busyRaw), 'prime');
const piText = friendlyAgentError(new Error(busyRaw), 'pi');
const okHint = primeText.includes('内核') && primeText.includes('新会话')
    && !piText.includes('内核');

const checks = [
    ['stall-warn-fired', okFired, `warns=${JSON.stringify(s1.warns.map((w) => ({ first: w.first, tool: w.toolName })))}`],
    ['stall-getstate-queued', okQueued, `messages=${JSON.stringify(s1.warns.map((w) => w.message))} getStateAtWarn=${getStateAtWarn}`],
    ['stall-no-auto-abort', okNoAbort, `stdin=${JSON.stringify(s1cmds.map((c) => c.type))}`],
    ['tool-end-disarms', okDisarm, `warns=${JSON.stringify(s2.warns.map((w) => w.message))}`],
    ['notify-once-per-tool', okOnce, `firstTicks=${firstTicks.length} total=${s1.warns.length}`],
    ['busy-kernel-hint', okHint, `primeText=${primeText} | piText=${piText}`],
];
let failed = 0;
for (const [name, ok, detail] of checks) {
    if (ok) {
        console.log(`PASS ${name}`);
    } else {
        console.log(`FAIL ${name}: ${detail}`);
        failed++;
    }
}
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(ioLog, { force: true });
process.exit(failed ? 1 : 0);
