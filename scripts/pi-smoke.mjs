// Optional integration check. Requires a trusted Pi executable, no model calls.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import { dirname, delimiter, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const pi = process.argv[2];
if (!pi || !isAbsolute(pi)) throw new Error('Pass the absolute path to the Pi executable.');
accessSync(pi, constants.X_OK);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), 'smartpi-rpc-'));
try {
    const file = join(temp, 'probe.cjs');
    // Bundle the actual host service. Only the desktop API is stubbed.
    await build({
        stdin: { contents: `
            const { PiAgentService } = require('./src/services/PiAgentService');
            const { DEFAULT_SETTINGS } = require('./src/core/types');
            const assert = require('node:assert/strict');
            const service = new PiAgentService({
                ...DEFAULT_SETTINGS,
                piModeConfig: {
                    ...DEFAULT_SETTINGS.piModeConfig, piPath: process.argv[2],
                    provider: 'openai', model: 'gpt-4o-mini',
                },
            });
            async function probe() {
                try {
                    await service.ensureProcess();
                    const state = await service.sendCommand({ type: 'get_state' }, 5000);
                    assert.equal(state.success, true);
                    assert.ok(state.data.sessionId);
                    assert.equal(state.data.sessionId, service.getActiveSessionId());
                    const cmds = await service.sendCommand({ type: 'get_commands' }, 5000);
                    assert.equal(cmds.success, true);
                    assert.ok(Array.isArray(cmds.data.commands));
                    console.log('PASS Pi RPC: session identity, get_state, get_commands');
                } finally {
                    service.shutdown();
                }
            }
            probe().catch(err => { console.error(err); process.exitCode = 1; });
        `, resolveDir: root },
        bundle: true, platform: 'node', outfile: file, format: 'cjs',
        plugins: [{
            name: 'stub-obsidian',
            setup(builder) {
                builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
                builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
                    contents: 'export class App {} export class MarkdownView {} export class Notice {}',
                }));
            },
        }],
    });
    const run = spawnSync(process.execPath, [file, pi], {
        cwd: temp, stdio: 'inherit', timeout: 30000,
        env: {
            PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
            HOME: temp, TMPDIR: temp, SHELL: '/bin/sh', LANG: 'en_US.UTF-8',
            PI_CODING_AGENT_DIR: join(temp, 'pi-config'), PI_OFFLINE: '1',
        },
    });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
} finally {
    rmSync(temp, { recursive: true, force: true });
}
