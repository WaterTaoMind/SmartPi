/**
 * `llm` CLI adapter for the core.
 *
 * Two call shapes (task card 范围 2):
 * - summary+diagram: independent call, NO --cid, logged only when needed
 * - decision: one continuous --cid conversation per SmartPi conversation;
 *   the FIRST call seeds (no --cid), then the conversation id is discovered
 *   from `llm logs list -q <tag> -n 1 --json` and persisted.
 *
 * `llm --cid` can only continue an existing conversation ("No conversation
 * found with id=…"), so a missing/invalid cid always re-seeds — never an
 * error shown to the user.
 */
import { spawn, execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BrieferConfig, DEFAULT_BRIEFER_CONFIG } from './types';

export interface LlmCallRequest {
    model: string;
    system: string;
    prompt: string;
    /** Continue this llm conversation (decision chain only). */
    cid?: string | null;
    /** Persist this call to the llm database (required for cid discovery). */
    log?: boolean;
    /**
     * Read `llm logs list -n 1 --json` after the call. Only the SEED call
     * needs it (the cid is persisted); asking on every call added ~14s on
     * the user's 885MB logs.db (measured 2026-12-07).
     */
    discoverCid?: boolean;
    timeoutMs?: number;
    /** Unique string embedded in the prompt; diagnostics / log correlation. */
    tag?: string | null;
}

export interface LlmCallResult {
    text: string;
    model: string;
    conversationId: string | null;
}

export interface LlmRunner {
    complete(request: LlmCallRequest): Promise<LlmCallResult>;
}

function expandHome(value: string): string {
    if (!value) return value;
    if (value === '~') return os.homedir();
    if (value.indexOf('~/') === 0) return path.join(os.homedir(), value.slice(2));
    return value;
}

/** Read the final-summary extension config as a default install hint. */
function finalSummaryConfig(): { llmPath?: string; userPath?: string } {
    try {
        const file = path.join(os.homedir(), '.pi', 'agent', 'extensions', 'final-summary', 'config.json');
        const raw = fs.readFileSync(file, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            llmPath: typeof parsed.llmPath === 'string' ? parsed.llmPath : undefined,
            userPath: typeof parsed.userPath === 'string' ? parsed.userPath : undefined,
        };
    } catch {
        return {};
    }
}

function firstExisting(candidates: string[]): string {
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (candidate === 'llm') return candidate;
        if (fs.existsSync(candidate)) return candidate;
    }
    return 'llm';
}

/** Resolve runtime config (env > final-summary config > conventional paths). */
export function resolveBrieferConfig(overrides: Partial<BrieferConfig> = {}): BrieferConfig {
    const hint = finalSummaryConfig();
    const userPath = expandHome(
        overrides.userPath
        || process.env.LLM_USER_PATH
        || hint.userPath
        || path.join(os.homedir(), 'Work', 'llm', 'cfg'),
    );
    const llmPath = firstExisting([
        overrides.llmPath || '',
        process.env.SMARTPI_LLM_PATH || '',
        hint.llmPath || '',
        '/opt/homebrew/Caskroom/miniconda/base/envs/llm/bin/llm',
        '/opt/homebrew/bin/llm',
        path.join(os.homedir(), '.local', 'bin', 'llm'),
    ]);
    return {
        ...DEFAULT_BRIEFER_CONFIG,
        ...overrides,
        llmPath,
        userPath,
        // NEVER the user's shared logs.db: concurrent llm processes on the
        // 885MB file serialize behind each other (~14s stall measured
        // 2026-12-07). A dedicated, small db keeps summary+decision parallel.
        dbPath: overrides.dbPath || path.join(userPath, 'smartpi-briefer-logs.db'),
        turnModels: overrides.turnModels || DEFAULT_BRIEFER_CONFIG.turnModels,
        decisionModels: overrides.decisionModels || DEFAULT_BRIEFER_CONFIG.decisionModels,
        promptsDir: overrides.promptsDir,
    };
}

function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        // stdin MUST be ignored: the llm CLI tries to read a piped stdin,
        // which hangs forever when the pipe never closes (final-summary hit
        // this exact bug — see its summarizer.ts comment).
        const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
            reject(new Error(`llm timeout after ${timeoutMs}ms`));
        }, timeoutMs);
        child.stdout?.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
            if (stdout.length > 4 * 1024 * 1024) {
                try { child.kill('SIGKILL'); } catch { /* already gone */ }
            }
        });
        child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on('error', (error: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (code === 0) {
                const out = stdout.trim();
                if (!out) reject(new Error('llm returned empty output'));
                else resolve(out);
            } else {
                const tail = stderr.trim().split(/\r?\n/).slice(-4).join('\n');
                reject(new Error(tail || `llm exited with code ${code}`));
            }
        });
    });
}

export class CliLlmRunner implements LlmRunner {
    constructor(private config: BrieferConfig) {}

    private env(): NodeJS.ProcessEnv {
        return { ...process.env, LLM_USER_PATH: this.config.userPath };
    }

    private async discoverConversationId(): Promise<string | null> {
        // `-n 1` only: a `-q <tag>` full-text scan of the 885MB logs.db took
        // ~14s and pushed the first decision brief past 20s. Decision calls
        // are the only logged Briefer calls, so "newest entry" is ours.
        try {
            const args = ['logs', 'list', '-d', this.config.dbPath, '-n', '1', '--json'];
            const out = await runProcess(this.config.llmPath, args, this.env(), 8000);
            const parsed = JSON.parse(out);
            if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0].conversation_id === 'string') {
                return parsed[0].conversation_id;
            }
        } catch {
            // Discovery is best-effort: a missing cid only means this decision
            // chain restarts next turn, never a user-visible error.
        }
        return null;
    }

    async complete(request: LlmCallRequest): Promise<LlmCallResult> {
        // `-d` on EVERY call, not just the logs query: without it the CLI
        // opens the user's 885MB default database even with --no-log, and two
        // concurrent processes serialize on it (19s decision, 2026-12-07).
        const args = ['-m', request.model, '-s', request.system, '-d', this.config.dbPath];
        if (!request.log) args.push('--no-log');
        if (request.cid) args.push('--cid', request.cid);
        args.push(request.prompt);
        const text = await runProcess(
            this.config.llmPath,
            args,
            this.env(),
            request.timeoutMs || 25000,
        );
        const conversationId = request.log && request.discoverCid
            ? await this.discoverConversationId()
            : null;
        return { text, model: request.model, conversationId };
    }
}

/** Exposed for the fake-runner test and for deterministic unit checks. */
export function isMissingConversationError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error || '');
    return /No conversation found|conversation.*not found/i.test(message);
}

/**
 * Run a logged seed call and always return a usable cid when the CLI logged
 * it; failures surface to the caller (which falls back to a fallback brief).
 */
export async function runLoggedSeed(runner: LlmRunner, request: LlmCallRequest): Promise<LlmCallResult> {
    return runner.complete({ ...request, cid: null, log: true });
}