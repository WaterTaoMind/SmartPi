import { spawn, ChildProcess } from 'child_process';
import { logger } from './smartLogger';

/**
 * Capture the environment of the user's interactive login shell.
 *
 * Why this exists: a GUI-launched Obsidian inherits launchd's minimal
 * environment, so an agent spawned by the plugin runs with a different
 * environment than the same agent started from a terminal. That is a
 * structural pi/prime asymmetry: prime-agent's extensions execute inside a
 * daemon the user started from a terminal (full login env), while pi's execute
 * inside the child this plugin spawns (launchd env + a two-variable .zshrc
 * scrape). Anything an extension shells out to — proxies, PATH, tool
 * credentials — can therefore behave differently between the two backends.
 * Capturing the login shell removes the asymmetry at its source instead of
 * reconstructing it one variable at a time.
 *
 * NOTE (2026-08-20): added while investigating a missing summary widget under
 * pi. Measurement did NOT support the proxy theory (the summarizer's calls
 * succeed in ~2s with or without `https_proxy`), so this is environment
 * parity hardening, not the fix for that report.
 *
 * `-l` alone is NOT enough on zsh: a non-interactive login shell sources
 * .zprofile/.zlogin but not .zshrc, which is where most users export proxies
 * and PATH additions (verified on this machine: `-l` yields no proxy vars,
 * `-lic` yields all three). Hence the interactive login shell.
 */

/** undefined = not attempted yet; null = attempted and unavailable. */
let cached: Record<string, string> | null | undefined;

/** Shell bookkeeping that must not leak into a child with its own cwd. */
const VOLATILE = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);

const CAPTURE_TIMEOUT_MS = 5000;

/**
 * The login shell's environment, or null when it cannot be determined
 * (Windows, no shell, timeout, malformed output). Captured once per session:
 * the shell profile is not expected to change while Obsidian is running, and
 * an interactive login shell costs ~0.5s.
 */
export async function getLoginShellEnv(): Promise<Record<string, string> | null> {
    if (cached !== undefined) return cached;
    cached = await capture();
    return cached;
}

/** Test seam: drop the cached capture so the next call re-runs the shell. */
export function resetLoginShellEnvCache(): void {
    cached = undefined;
}

function capture(): Promise<Record<string, string> | null> {
    if (process.platform === 'win32') return Promise.resolve(null);
    const shell = process.env.SHELL || '/bin/zsh';

    return new Promise((resolve) => {
        let out = '';
        let settled = false;
        const done = (value: Record<string, string> | null) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };

        let child: ChildProcess;
        try {
            // stdin ignored: an interactive shell must never block waiting on it.
            // `env -0` keeps values containing newlines intact.
            child = spawn(shell, ['-lic', 'env -0'], {
                stdio: ['ignore', 'pipe', 'ignore'],
            });
        } catch (e) {
            logger.warn('⚠️', `Login shell env capture failed to spawn: ${e}`);
            return done(null);
        }

        const timer = setTimeout(() => {
            logger.warn('⚠️', `Login shell env capture timed out after ${CAPTURE_TIMEOUT_MS}ms`);
            child.kill('SIGKILL');
            done(null);
        }, CAPTURE_TIMEOUT_MS);

        child.stdout?.on('data', (d) => { out += d.toString(); });
        child.on('error', (e) => {
            clearTimeout(timer);
            logger.warn('⚠️', `Login shell env capture error: ${e.message}`);
            done(null);
        });
        child.on('close', () => {
            clearTimeout(timer);
            done(parseEnv0(out));
        });
    });
}

/** Parse `env -0` output. Returns null if it does not look like an environment. */
export function parseEnv0(raw: string): Record<string, string> | null {
    const env: Record<string, string> = {};
    for (const entry of raw.split('\0')) {
        if (!entry) continue;
        const eq = entry.indexOf('=');
        if (eq <= 0) continue;
        const key = entry.slice(0, eq);
        if (VOLATILE.has(key)) continue;
        env[key] = entry.slice(eq + 1);
    }
    // A shell environment without PATH means the profile errored out or the
    // output was truncated — better to keep process.env than to trust this.
    if (!env.PATH) return null;
    return env;
}
