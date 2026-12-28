// Run every standalone harness in a clean process. Never pass live model
// credentials or the developer's login profile into a simulated RPC session.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = dirname(fileURLToPath(import.meta.url));
const tests = readdirSync(scripts).filter(name => name.endsWith('-test.mjs')).sort();
if (!tests.length) throw new Error('No test scripts found');
const demo = process.argv.includes('--demo');
const cases = demo ? [['settle-test.mjs', '--child-demo']] : tests.flatMap(name =>
    name === 'briefer-prompt2-test.mjs'
        ? ['independent', 'prompt-files'].map(id => [name, '--fixture', id])
        : [[name]]);
const failures = [];
for (const [script, ...args] of cases) {
    const name = [script, ...args].join(' ');
    const home = mkdtempSync(join(tmpdir(), 'smartpi-test-home-'));
    try {
        const run = spawnSync(process.execPath, [join(scripts, script), ...args], {
            cwd: dirname(scripts),
            env: {
                PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
                HOME: home, SHELL: '/bin/sh', TMPDIR: home, LANG: 'en_US.UTF-8',
                GIT_CONFIG_NOSYSTEM: '1',
            },
            encoding: 'utf8', timeout: 90000,
        });
        if (run.status !== 0) {
            failures.push(name);
            console.error('FAIL', name, run.error || run.signal || '', run.stdout, run.stderr);
        } else if (demo) {
            process.stdout.write(run.stdout);
        } else {
            console.log('PASS', name);
            for (const line of run.stdout.split('\n')) {
                if (/^INFO /.test(line)) console.log('    ', line);
            }
        }
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}
if (!demo) console.log(cases.length - failures.length + '/' + cases.length + ' checks passed');
if (failures.length) {
    console.error('Failed suites:', failures.join(', '));
    process.exitCode = 1;
}
