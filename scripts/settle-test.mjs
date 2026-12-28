#!/usr/bin/env node
/**
 * settle-test.mjs — deterministic harness for the prime deferred-settle
 * path (PiAgentService grace timer + cancel set + orphan guard) and the
 * run-silence stall coverage.
 *
 * Repo tradition: no test framework — `npm run build` + script harnesses.
 * Zero network, zero real agents: PiAgentService is bundled with esbuild
 * (the `obsidian` import is stubbed at require time) and driven against a
 * FAKE RPC agent — a shebang node script that speaks pi's line protocol
 * (JSON events on stdout, commands recorded to a file from stdin).
 *
 * Fake-agent plumbing: the scenario is encoded in the prompt MESSAGE and all
 * child-side logging goes to one per-test file — never env vars. Env would be
 * poisoned: PiAgentService caches the login-shell env (getLoginShellEnv),
 * whose capture inherits this harness's environment, so env-provided
 * scenario/log knobs from the first spawn leak into every later one.
 *
 * Scenarios run concurrently. --child-demo runs just the live-child case.
 * The no-continuation compaction probe is reported separately, never counted
 * as a passing assertion. Exit 0 only when all verified behaviors pass.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-settle-'));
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

// --- Fake RPC agent: scenario comes from the prompt message; stdin
//     commands are journaled to a per-test file tagged with the child pid. ---
const fakeAgent = path.join(tmp, 'fake-agent.cjs');
fs.writeFileSync(fakeAgent, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const readline = require('readline');
const IO = ${JSON.stringify(ioLog)};
const record = (o) => fs.appendFileSync(IO, JSON.stringify(Object.assign({ pid: process.pid }, o)) + '\\n');
record({ ev: 'born' });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const emit = (o, ms) => setTimeout(() => out(o), ms);
const delta = (text, ms) => emit({ type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: text } }, ms);
const end = (text, ms) => emit({ type: 'agent_end',
    messages: [{ role: 'assistant',
        content: text ? [{ type: 'text', text }] : [] }] }, ms);
const onPrompt = (message) => {
    if (message.indexOf('scenario:trail') === 0) {
        // Post-run trailing events that must NOT hold the settle open:
        // message_end (dropped from the cancel set 2026-09-05), turn_end,
        // empty queue cleanup, fire-and-forget setStatus.
        emit({ type: 'agent_start' }, 30);
        delta('A', 60);
        end('A', 100);
        emit({ type: 'message_end' }, 120);
        emit({ type: 'turn_end' }, 130);
        emit({ type: 'session_action_update', actions: { steering: [], followUps: [] } }, 140);
        emit({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'k', statusText: 's' }, 160);
    } else if (message.indexOf('scenario:quiet') === 0) {
        // Pure ack, never a run: the no-run watchdog must respect its minimum grace period.
    } else if (message.indexOf('scenario:slowstart') === 0) {
        // Slow hook: agent_start at 2.5s must still beat the 3s watchdog.
        emit({ type: 'agent_start' }, 2500);
        delta('B', 2560);
        end('B', 2600);
    } else if (message.indexOf('scenario:runsilence') === 0) {
        // Text turn with zero output: run-silence stall coverage.
        emit({ type: 'agent_start' }, 30);
    } else if (message.indexOf('scenario:orphan') === 0) {
        emit({ type: 'agent_start' }, 30);
        delta('A', 60);
        end('A', 100);
        // Post-settle autonomous run: must stream nowhere (callbacks
        // cleared at settle) and resolve nothing further.
        emit({ type: 'agent_start' }, 3200);
        delta('ORPHAN', 3300);
        end('ORPHAN', 3400);
    } else if (message.indexOf('scenario:busyrefuse') === 0) {
        // Never reached: this scenario's plain prompt is REFUSED before a run
        // (the plugin is idle, the agent is not — see cmd handling below).
    } else if (message.indexOf('scenario:emptyreply') === 0) {
        // A run happened and produced NO text: the documented occasional empty
        // model reply. Must be reported as a failure, not as a quiet no-op.
        emit({ type: 'agent_start' }, 30);
        end('', 80);
    } else if (message.indexOf('scenario:slate') === 0) {
        // Late start: agent_start at 5s — beyond the OLD 3s no-run grace.
        // Regression for 2026-09-12: the watchdog used to resolve this request
        // with '' while the run was still rehydrating (the panel showed the
        // empty-reply placeholder, the real reply was dropped).
        emit({ type: 'agent_start' }, 5000);
        delta('S', 5100);
        end('S-answer', 5200);
    } else if (message.indexOf('scenario:emptycontinuation') === 0) {
        // Real answer arrives ONLY via agent_end.messages (no text deltas);
        // a trailing internal run then ends with an EMPTY snapshot. Prime
        // emits one agent_end per internal run, so the empty one must not
        // overwrite the real answer (2026-12-10 reply-visibility fix).
        emit({ type: 'agent_start' }, 30);
        end('A-in-agent-end', 80);
        emit({ type: 'agent_start' }, 120);
        end('', 160);
    } else if (message.indexOf('scenario:children') === 0) {
        // Sparser than the two-second settle window. An early snapshot
        // and a later continuation belong to the same request.
        emit({ type: 'agent_start' }, 10);
        emit({ type: 'rlm_child_update', child: { id: 'worker', status: 'running' } }, 40);
        end('waiting-for-worker', 80);
        emit({ type: 'rlm_child_update', child: { id: 'worker', status: 'completed' } }, 3200);
        emit({ type: 'agent_start' }, 3300);
        end('worker-result', 3400);
    } else if (message.indexOf('scenario:compactprobe') === 0) {
        // PROBE (never asserted): does compaction_end-without-continue
        // exist? If the fork never emits it, the request hangs here by
        // design and the harness reports hung.
        emit({ type: 'agent_start' }, 30);
        delta('A', 60);
        end('A', 100);
        emit({ type: 'compaction_start' }, 150);
        emit({ type: 'compaction_end', willRetry: false }, 450);
    }
};
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
    let cmd; try { cmd = JSON.parse(line); } catch { return; }
    record({ ev: 'got', cmd });
    if (cmd.type === 'get_state') {
        out({ type: 'response', id: cmd.id, command: 'get_state', success: true,
            data: { sessionId: 'fake-session', sessionFile: '/tmp/fake.jsonl',
                sessionActions: { queuedCount: 0, steering: [], followUps: [] } } });
    } else if (cmd.type === 'prompt') {
        if (String(cmd.message || '').indexOf('scenario:busyrefuse') === 0) {
            // Plugin-side idle, agent-side busy: refuse with the backend's own
            // wording. The service must requeue this message as follow_up.
            out({ type: 'response', id: cmd.id, command: 'prompt', success: false,
                error: 'Agent is already processing. ' +
                    "Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
        } else {
            out({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: {} });
            onPrompt(String(cmd.message || ''));
        }
    } else if (cmd.type === 'follow_up') {
        // The requeued message is delivered inside the live run.
        out({ type: 'response', id: cmd.id, command: 'follow_up', success: true, data: {} });
        emit({ type: 'agent_start' }, 30);
        delta('Q', 60);
        end('Q-answer', 100);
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
async function drive(scenario, warnSeconds, extra = {}) {
    const token = `${scenario}#${++tokenSeq}`;
    const prompt = `scenario:${scenario}#${token}`;
    const service = new PiAgentService(makeSettings(warnSeconds));
    const chunks = [];
    const warns = [];
    const notifies = [];
    service.setStallHandler((info) => warns.push(info));
    const t0 = Date.now();
    let resolutions = 0;
    let lastText = null;
    let lastResponse = null;
    let resolveT = 0;
    const done = service.sendRequest({
        prompt,
        onStreamChunk: (c) => chunks.push({ t: Date.now(), c }),
        onNotify: (req) => notifies.push(req && req.message),
        ...extra,
    }).then(
        (r) => { resolutions++; lastText = r.result; lastResponse = r; resolveT = Date.now(); },
        (e) => { lastText = `REJECTED:${e && e.message}`; },
    );
    // Cold start (spawn + readiness probes) is async; gate the timing window
    // on the prompt actually reaching a fake agent's stdin, and pin the
    // scenario's command stream to that child's pid.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        const hit = readIo().find((r) => r.ev === 'got' && r.cmd && r.cmd.type === 'prompt'
            && String(r.cmd.message || '').includes(token));
        if (hit) {
            const ackAt = Date.now();
            return {
                service, chunks, warns, notifies, done, token,
                elapsed: () => Date.now() - t0,
                // Latency anchor: cold start (spawn + login-shell env +
                // readiness probes) is shared and slow under concurrency;
                // threshold assertions must measure from prompt receipt.
                ackLatency: () => resolveT > 0 ? resolveT - ackAt : Date.now() - ackAt,
                result: () => ({ resolutions, lastText, resolveT,
                    emptyReason: lastResponse ? lastResponse.emptyReason : undefined }),
                isBusy: () => service.isBusy(),
                shutdown: () => service.shutdown(),
            };
        }
        await sleep(50);
    }
    throw new Error(`fake agent (${token}) never received the prompt; io=${JSON.stringify(readIo())}`);
}

async function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

// Exercise the real PiAgentService, including process startup and JSONL framing.
async function verifyChildGate(verbose) {
    const task = await drive('children', 60);
    try {
        if (verbose) console.log('Fake Prime RPC  →  PiAgentService: child starts, parent emits agent_end');
        await sleep(2550);
        const pending = task.isBusy() && task.result().resolutions === 0;
        if (verbose) console.log('After 2.55s of silence, still waiting for the child:', pending);
        await withTimeout(task.done, 9000, 'child continuation');
        const { resolutions, lastText } = task.result();
        if (verbose) console.log('After the parent resumes:', JSON.stringify({ resolutions, lastText }));
        return pending && resolutions === 1 && lastText === 'worker-result';
    } finally {
        task.shutdown();
    }
}

if (process.argv.includes('--child-demo')) {
    const ok = await verifyChildGate(true);
    console.log(ok ? 'PASS live-child-blocks-early-settle' : 'FAIL live-child-blocks-early-settle');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(ok ? 0 : 1);
}

// Each scenario pins its own child pid.
const childGate = verifyChildGate(false);
const [trail, quiet, slow, silent, orphan, probe, busyRef, slate, emptyRep, emptyCont] = await Promise.all([
    drive('trail', 60),
    drive('quiet', 60),
    drive('slowstart', 60),
    drive('runsilence', 1),
    drive('orphan', 60),
    drive('compactprobe', 60),
    drive('busyrefuse', 60),
    drive('slate', 60),
    drive('emptyreply', 60),
    drive('emptycontinuation', 60),
]);

// T-trail: trailing message_end/turn_end/empty-queue/setStatus must not
// hold the settle open — resolves once with 'A' (~2s grace).
await withTimeout(trail.done, 6000, 'trail resolve');
const trailR = trail.result();
const okTrail = trailR.resolutions === 1 && trailR.lastText === 'A';
trail.shutdown();

// T-quiet: a pure ack (no run) still resolves '' — but only after the
// NO_RUN_MIN_TOTAL_MS floor (20s), not after the old 3s.
await withTimeout(quiet.done, 45000, 'quiet resolve');
const quietR = quiet.result();
const quietDt = quiet.ackLatency();
const okQuiet = quietR.resolutions === 1 && quietR.lastText === ''
    && quietR.emptyReason === 'no-run'          // quiet by design: no run started
    && quietDt > 15000 && quietDt < 35000;
quiet.shutdown();

// T-slowstart: agent_start at 2.5s still beats the watchdog — exactly one
// resolution, with the text (an early watchdog fire would resolve '' first).
await withTimeout(slow.done, 8000, 'slowstart resolve');
const slowR = slow.result();
const slowDt = slow.ackLatency();
const okSlow = slowR.resolutions === 1 && slowR.lastText === 'B' && slowDt > 4000 && slowDt < 7000;
slow.shutdown();

// T-runsilence: silent text turn warns once via the 'run' pseudo-tool.
await sleep(2600);
const firstTicks = silent.warns.filter((w) => w.first);
const okSilent = firstTicks.length === 1 && firstTicks[0].toolName === 'run'
    && silent.warns.length === 1;
silent.shutdown();

// T-orphan: post-settle run streams nowhere, resolves nothing further.
await sleep(6500);
const orphanR = orphan.result();
const postChunks = orphan.chunks.filter((c) => orphanR.resolveT > 0 && c.t > orphanR.resolveT);
const okOrphan = orphanR.resolutions === 1 && orphanR.lastText === 'A'
    && postChunks.length === 0 && !orphan.isBusy();
orphan.shutdown();

// T-probe: INFO only — does compaction_end-without-continue resolve or hang?
let probeOutcome = 'hung';
try {
    await withTimeout(probe.done, 5000, 'compactprobe resolve');
    probeOutcome = `resolved=${JSON.stringify(probe.result().lastText)}`;
} catch {
    probeOutcome = 'hung';
}
probe.shutdown();

// T-busyrefuse: an "already processing" refusal must be requeued as follow_up
// (the message is not lost, no failure surfaces) and still resolve with the
// run's answer — plus the user is told it was queued.
await withTimeout(busyRef.done, 6000, 'busyrefuse resolve');
const busyR = busyRef.result();
const busyIo = readIo().filter((r) => r.ev === 'got' && r.cmd
    && String(r.cmd.message || '').includes(busyRef.token));
const busyFollowUp = busyIo.find((r) => r.cmd.type === 'follow_up');
const okBusyRef = busyR.resolutions === 1 && busyR.lastText === 'Q-answer'
    && !!busyFollowUp && !busyIo.some((r) => r.cmd.type === 'prompt' && r !== busyIo[0])
    && busyRef.notifies.some((m) => typeof m === 'string' && m.includes('排队'));
busyRef.shutdown();

// T-slate: a run starting at 5s (past the old 3s grace) must still deliver its
// text — the watchdog may only conclude "no run" after the patience floor.
await withTimeout(slate.done, 25000, 'slate resolve');
const slateR = slate.result();
const okSlate = slateR.resolutions === 1 && slateR.lastText === 'S-answer';
slate.shutdown();

// T-emptyreply: a run that returned no text is a FAILURE — the reason must say
// so ('no-text'), so the UI can tell it apart from a quiet extension command.
await withTimeout(emptyRep.done, 15000, 'emptyreply resolve');
const emptyR = emptyRep.result();
const okEmptyRep = emptyR.resolutions === 1 && emptyR.lastText === ''
    && emptyR.emptyReason === 'no-text';
emptyRep.shutdown();

// T-emptycontinuation: a later EMPTY internal-run snapshot must not erase the
// answer that arrived in an earlier agent_end (Prime: one end per internal run).
await withTimeout(emptyCont.done, 15000, 'emptycontinuation resolve');
const emptyContR = emptyCont.result();
const okEmptyCont = emptyContR.resolutions === 1 && emptyContR.lastText === 'A-in-agent-end';
emptyCont.shutdown();

const checks = [
    ['live-child-blocks-early-settle', await childGate, 'parent finalized before the child returned or lost its result'],
    ['trailing-events-settle', okTrail, `result=${JSON.stringify(trailR)}`],
    ['quiet-prompt-watchdog', okQuiet, `result=${JSON.stringify(quietR)} ackDt=${quietDt}`],
    ['slow-start-no-early-fire', okSlow, `result=${JSON.stringify(slowR)} ackDt=${slowDt}`],
    ['run-silence-warns', okSilent, `warns=${JSON.stringify(silent.warns.map((w) => ({ first: w.first, tool: w.toolName, msg: w.message })))}`],
    ['orphan-drops-silently', okOrphan, `result=${JSON.stringify(orphanR)} postChunks=${postChunks.length}`],
    ['late-run-not-stolen-by-watchdog', okSlate, `result=${JSON.stringify(slateR)}`],
    ['empty-reply-reported-as-failure', okEmptyRep, `result=${JSON.stringify(emptyR)}`],
    ['empty-continuation-keeps-answer', okEmptyCont, `result=${JSON.stringify(emptyContR)}`],
    ['busy-refusal-requeues-as-follow-up', okBusyRef,
        `result=${JSON.stringify(busyR)} followUp=${!!busyFollowUp} cmds=${JSON.stringify(busyIo.map((r) => r.cmd.type))} notifies=${JSON.stringify(busyRef.notifies)}`],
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
console.log(`INFO compaction-probe=${probeOutcome}`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
