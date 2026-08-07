import { spawn, ChildProcess } from 'child_process';
import * as readline from 'readline';
import { App, MarkdownView } from 'obsidian';
import { LLMRequest, LLMResponse, LLMPluginSettings, PiModeConfig, ExtensionUIDialogRequest, ExtensionUIDialogResponse } from '../core/types';
import { logger } from '../utils/smartLogger';
import { PathResolver } from '../utils/pathUtils';
import * as path from 'path';
import * as fs from 'fs';

/**
 * Pi RPC Event types (subset relevant to our integration)
 */
interface PiRPCEvent {
    type: string;
    [key: string]: any;
}

interface PiRPCResponse {
    id?: string;
    type: 'response';
    command: string;
    success: boolean;
    data?: any;
    error?: string;
}

/**
 * PiAgentService - Drives a Pi coding agent subprocess via RPC mode.
 *
 * Design decisions:
 * - RPC over SDK: process isolation (Pi crash doesn't kill Obsidian),
 *   supply-chain (npm shrinkwrap preserved), upgrade decoupling.
 * - Long-lived session: reused across messages until reset or timeout.
 * - Events mapped to existing UI callbacks (onStreamChunk, progress).
 */
export class PiAgentService {
    private process: ChildProcess | null = null;
    private rl: readline.Interface | null = null;
    private settings: LLMPluginSettings;
    private piConfig: PiModeConfig;
    private isReady: boolean = false;
    private requestIdCounter: number = 0;
    private pendingResponses: Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }> = new Map();
    private currentStreamCallback?: (chunk: string) => void;
    private currentResolve?: (value: LLMResponse) => void;
    private currentReject?: (reason?: any) => void;
    private currentToolStartCallback?: (toolName: string) => void;
    private currentToolEndCallback?: (toolName: string, isError: boolean, result?: string) => void;
    private currentDialogCallback?: (request: ExtensionUIDialogRequest) => Promise<ExtensionUIDialogResponse>;
    private currentNotifyCallback?: (request: ExtensionUIDialogRequest) => void;
    private currentSettledCallback?: () => void;
    private accumulatedText: string = '';
    private sessionStartTime: number = 0;
    private abortController?: AbortController;
    private spawnedProvider: string | null = null;
    private spawnedModel: string | null = null;

    constructor(settings: LLMPluginSettings, private app?: App) {
        this.settings = settings;
        this.piConfig = settings.piModeConfig;
    }

    /**
     * Update settings (called when settings change)
     */
    updateSettings(settings: LLMPluginSettings): void {
        this.settings = settings;
        this.piConfig = settings.piModeConfig;
        if (this.process) {
            const configChanged = this.spawnedProvider !== this.piConfig.provider
                || this.spawnedModel !== this.piConfig.model;
            if (configChanged || this.isSessionStale()) {
                this.shutdown();
            }
        }
    }

    /**
     * Check if Pi mode is available
     */
    async isAvailable(): Promise<boolean> {
        if (!this.piConfig.enabled) {
            logger.warn('⚠️', 'Pi mode disabled in settings');
            return false;
        }

        try {
            const piPath = await this.resolvePiPath();
            const exists = fs.existsSync(piPath) || piPath === 'pi'; // 'pi' means rely on PATH
            if (!exists) {
                logger.warn('⚠️', `Pi binary not found: ${piPath}`);
            }
            return exists;
        } catch (e) {
            logger.error('❌', `Pi availability check failed: ${e}`);
            return false;
        }
    }

    private resolvedPiPath: string | null = null;

    /**
     * Resolve Pi binary path.
     * Configured absolute path wins; otherwise use PathResolver (fix-path +
     * which + login-shell + common dirs) so GUI-launched Obsidian finds it.
     */
    private async resolvePiPath(): Promise<string> {
        const configured = this.piConfig.piPath;
        if (configured && configured !== 'pi') {
            return configured;
        }
        if (this.resolvedPiPath) {
            return this.resolvedPiPath;
        }
        const found = await PathResolver.getInstance().findExecutable('pi');
        this.resolvedPiPath = found || 'pi';
        return this.resolvedPiPath;
    }

    /**
     * Map Pi provider name to its API key env var name
     */
    private providerToEnvVar(provider: string): string | null {
        const map: Record<string, string> = {
            'together': 'TOGETHER_API_KEY',
            'groq': 'GROQ_API_KEY',
            'cerebras': 'CEREBRAS_API_KEY',
            'deepseek': 'DEEPSEEK_API_KEY',
            'xai': 'XAI_API_KEY',
            'mistral': 'MISTRAL_API_KEY',
            'anthropic': 'ANTHROPIC_API_KEY',
            'openai': 'OPENAI_API_KEY',
            'google': 'GEMINI_API_KEY',
            'openrouter': 'OPENROUTER_API_KEY',
            'sambanova': 'SAMBANOVA_API_KEY',
            'omniroute': 'OMNIROUTE_API_KEY',
            'fireworks': 'FIREWORKS_API_KEY',
        };
        return map[provider] || null;
    }

    /**
     * Map Pi provider name to llm CLI keys.json field name
     */
    private providerToKeysJsonField(provider: string): string {
        // keys.json uses 'gemini' for Google's provider
        if (provider === 'google') return 'gemini';
        return provider;
    }

    /**
     * Candidate paths for llm CLI keys.json, in priority order
     */
    private keysJsonCandidates(): string[] {
        const home = process.env.HOME || process.env.USERPROFILE || '';
        const candidates: string[] = [];
        if (process.env.LLM_USER_PATH) {
            candidates.push(path.join(process.env.LLM_USER_PATH, 'keys.json'));
        }
        candidates.push(path.join(home, 'Work', 'llm', 'cfg', 'keys.json'));
        candidates.push(path.join(home, '.config', 'llm', 'keys.json'));
        return candidates;
    }

    /**
     * Read an API key for a provider from llm CLI keys.json
     */
    private readKeyFromKeysJson(provider: string): string | null {
        const field = this.providerToKeysJsonField(provider);
        for (const candidate of this.keysJsonCandidates()) {
            try {
                if (!fs.existsSync(candidate)) continue;
                const data = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
                const value = data[field];
                if (typeof value === 'string' && value.length > 0) {
                    logger.debug('🔑', `Loaded ${provider} API key from ${candidate}`);
                    return value;
                }
            } catch (e) {
                logger.warn('⚠️', `Failed to read keys.json at ${candidate}: ${e}`);
            }
        }
        return null;
    }

    /**
     * Scrape proxy env vars from ~/.zshrc (same pattern as user's launchd scripts:
     * GUI apps on macOS don't inherit shell environment)
     */
    private scrapeProxyFromZshrc(): Record<string, string> {
        const home = process.env.HOME || process.env.USERPROFILE || '';
        const zshrcPath = path.join(home, '.zshrc');
        const result: Record<string, string> = {};
        try {
            if (!fs.existsSync(zshrcPath)) return result;
            const content = fs.readFileSync(zshrcPath, 'utf-8');
            for (const varName of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) {
                // Match: export VAR=value or VAR=value (quoted or unquoted)
                const re = new RegExp(`^\\s*(?:export\\s+)?${varName}=["']?([^"'\\n]+)["']?`, 'm');
                const match = content.match(re);
                if (match && match[1]) {
                    result[varName] = match[1].trim();
                }
            }
        } catch (e) {
            logger.warn('⚠️', `Failed to scrape proxy from .zshrc: ${e}`);
        }
        return result;
    }

    /**
     * Build the environment for the Pi subprocess.
     * Handles two GUI-app gaps: API keys and proxy vars.
     */
    private buildSpawnEnv(): Record<string, string> {
        const env: Record<string, string> = {};
        // Copy process.env, filtering out undefined values
        for (const [k, v] of Object.entries(process.env)) {
            if (v !== undefined) env[k] = v;
        }

        // 1. Proxy: prefer existing env, fall back to .zshrc scrape
        if (!env.https_proxy && !env.HTTPS_PROXY) {
            const scraped = this.scrapeProxyFromZshrc();
            Object.assign(env, scraped);
            if (scraped.https_proxy || scraped.HTTPS_PROXY) {
                logger.debug('🌐', 'Proxy scraped from ~/.zshrc for Pi subprocess');
            }
        }

        // 2. API key: prefer existing env, fall back to llm CLI keys.json
        const envVar = this.providerToEnvVar(this.piConfig.provider);
        if (envVar && !env[envVar]) {
            const key = this.readKeyFromKeysJson(this.piConfig.provider);
            if (key) {
                env[envVar] = key;
            } else {
                logger.warn('⚠️', `No API key found for Pi provider "${this.piConfig.provider}" ` +
                    `(looked in env ${envVar} and llm keys.json). ` +
                    `Pi will fail with "No API key found" unless ~/.pi/agent/auth.json has one.`);
            }
        }

        // 3. Vault path for the obsidian-vault extension
        env.OBSIDIAN_VAULT_PATH = this.getVaultPath();

        return env;
    }

    /**
     * Get or create the Pi subprocess
     */
    private async ensureProcess(): Promise<void> {
        if (this.process && this.isReady && !this.isSessionStale()) {
            return;
        }

        // Shutdown stale process
        if (this.process) {
            this.shutdown();
        }

        const piPath = await this.resolvePiPath();
        const sessionDir = this.resolveSessionDir();

        // Ensure session directory exists
        if (!fs.existsSync(sessionDir)) {
            fs.mkdirSync(sessionDir, { recursive: true });
        }

        const args = [
            '--mode', 'rpc',
            '--session-dir', sessionDir,
            '--provider', this.piConfig.provider,
            '--model', this.piConfig.model,
        ];

        // Add extension if configured
        const extPath = this.resolveExtensionPath();
        if (extPath && fs.existsSync(extPath)) {
            args.push('-e', extPath);
        }

        logger.info('🚀', `Starting Pi RPC: ${piPath} ${args.join(' ')}`);

        this.process = spawn(piPath, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd: this.getVaultPath(),  // Pi's builtin tools (read/write/bash) operate in the vault
            env: this.buildSpawnEnv()
        });

        this.sessionStartTime = Date.now();
        this.spawnedProvider = this.piConfig.provider;
        this.spawnedModel = this.piConfig.model;
        this.accumulatedText = '';

        // Set up readline for JSONL parsing
        this.rl = readline.createInterface({
            input: this.process.stdout!,
            terminal: false,
            crlfDelay: Infinity
        });

        this.rl.on('line', (line) => this.handleLine(line));

        this.process.stderr?.on('data', (data) => {
            const msg = data.toString().trim();
            if (msg) {
                logger.warn('⚠️', `Pi stderr: ${msg.substring(0, 200)}`);
            }
        });

        this.process.on('error', (err) => {
            logger.error('❌', `Pi process error: ${err.message}`);
            this.handleProcessDeath(err);
        });

        this.process.on('exit', (code, signal) => {
            logger.info('🔚', `Pi process exited: code=${code} signal=${signal}`);
            this.handleProcessDeath(new Error(`Pi exited with code ${code}`));
        });

        // Wait for RPC to be ready by sending a get_state probe
        await this.waitForReady();
    }

    /**
     * Wait for Pi RPC to be ready
     */
    private async waitForReady(): Promise<void> {
        const maxWait = 10000; // 10s
        const start = Date.now();

        while (Date.now() - start < maxWait) {
            try {
                const response = await this.sendCommand({ type: 'get_state' }, 2000);
                if (response.success) {
                    this.isReady = true;
                    logger.info('✅', 'Pi RPC ready');
                    return;
                }
            } catch {
                // Not ready yet
            }
            await new Promise(r => setTimeout(r, 200));
        }

        throw new Error('Pi RPC failed to become ready within timeout');
    }

    /**
     * Check if session is stale
     */
    private isSessionStale(): boolean {
        const maxAge = this.piConfig.maxSessionAgeHours * 60 * 60 * 1000;
        return (Date.now() - this.sessionStartTime) > maxAge;
    }

    /**
     * Handle process death
     */
    private handleProcessDeath(error: Error): void {
        this.isReady = false;

        // Reject all pending responses
        for (const [id, pending] of this.pendingResponses) {
            pending.reject(error);
        }
        this.pendingResponses.clear();

        // Reject current streaming request
        if (this.currentReject) {
            this.currentReject(error);
            this.currentResolve = undefined;
            this.currentReject = undefined;
        }

        // Clear all per-request callbacks: the process is gone, so any
        // in-flight run can never produce another event. Leaving these
        // set would retain stale references and leave the UI dangling.
        this.currentStreamCallback = undefined;
        this.currentToolStartCallback = undefined;
        this.currentToolEndCallback = undefined;
        this.currentDialogCallback = undefined;
        this.currentNotifyCallback = undefined;
        this.currentSettledCallback = undefined;
        this.accumulatedText = '';

        this.cleanup();
    }

    /**
     * Clean up resources
     */
    private cleanup(): void {
        if (this.rl) {
            this.rl.close();
            this.rl = null;
        }
        this.process = null;
        this.isReady = false;
    }

    /**
     * Shutdown the Pi subprocess
     */
    shutdown(): void {
        if (this.process) {
            logger.info('🛑', 'Shutting down Pi RPC');
            this.process.kill('SIGTERM');
            this.cleanup();
        }
    }

    /**
     * Resolve session directory path
     */
    private resolveSessionDir(): string {
        if (this.piConfig.sessionDir) {
            return this.piConfig.sessionDir;
        }
        // Default: <vault>/.pi-sessions
        const vaultPath = this.getVaultPath();
        return path.join(vaultPath, '.pi-sessions');
    }

    /**
     * Resolve extension path
     */
    private resolveExtensionPath(): string | null {
        if (this.piConfig.extensionsDir) {
            return this.piConfig.extensionsDir;
        }
        // Default: ~/.pi/agent/extensions/obsidian-vault/index.ts
        const home = process.env.HOME || process.env.USERPROFILE || '';
        const extPath = path.join(home, '.pi', 'agent', 'extensions', 'obsidian-vault', 'index.ts');
        return fs.existsSync(extPath) ? extPath : null;
    }

    /**
     * Get vault path from Obsidian app
     */
    private getVaultPath(): string {
        const adapter = this.app?.vault?.adapter as any;
        if (adapter?.basePath) {
            return adapter.basePath;
        }
        // Fallback for testing outside Obsidian
        return process.cwd();
    }

    /**
     * Write the Obsidian reading-context file consumed by the
     * obsidian-vault Pi extension's before_agent_start hook.
     * Explicit opt-in: the current note (and selection) is attached ONLY when
     * piModeConfig.attachCurrentNote is enabled; otherwise the file carries no
     * note context and the extension injects nothing (no implicit injection).
     */
    private writeObsidianContextFile(): void {
        try {
            const sessionDir = this.resolveSessionDir();
            if (!fs.existsSync(sessionDir)) {
                fs.mkdirSync(sessionDir, { recursive: true });
            }

            const ctx: Record<string, any> = {
                timestamp: new Date().toISOString(),
                vaultPath: this.getVaultPath(),
                vaultName: path.basename(this.getVaultPath()),
            };

            if (this.app && this.piConfig.attachCurrentNote) {
                try {
                    const activeFile = this.app.workspace.getActiveFile();
                    if (activeFile) {
                        ctx.activeNote = {
                            path: activeFile.path,
                            basename: activeFile.basename,
                        };
                    }
                    // Current selection (if any) via the active markdown view
                    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                    const selection = view?.editor?.getSelection?.();
                    if (selection && selection.trim().length > 0) {
                        ctx.selection = selection.substring(0, 4000);
                        if (selection.length > 4000) ctx.selectionTruncated = true;
                    }
                } catch (e) {
                    logger.debug('ℹ️', `Obsidian context gather degraded: ${e}`);
                }
            }

            fs.writeFileSync(
                path.join(sessionDir, 'obsidian-context.json'),
                JSON.stringify(ctx, null, 2),
                'utf-8'
            );
            logger.debug('📝', `Pi context written${ctx.activeNote ? ` note=${ctx.activeNote.path}` : ''}${ctx.selection ? ' +selection' : ''}`);
        } catch (e) {
            logger.warn('⚠️', `Failed to write obsidian context file: ${e}`);
        }
    }

    /**
     * Generate next request ID
     */
    private nextRequestId(): string {
        return `pi-${++this.requestIdCounter}-${Date.now()}`;
    }

    /**
     * Send a command to Pi and wait for response
     */
    private sendCommand(cmd: any, timeoutMs: number = 30000): Promise<PiRPCResponse> {
        return new Promise((resolve, reject) => {
            if (!this.process?.stdin?.writable) {
                reject(new Error('Pi process not available'));
                return;
            }

            const id = cmd.id || this.nextRequestId();
            const timeout = setTimeout(() => {
                this.pendingResponses.delete(id);
                reject(new Error(`Pi command timeout: ${cmd.type}`));
            }, timeoutMs);

            this.pendingResponses.set(id, {
                resolve: (v) => { clearTimeout(timeout); resolve(v); },
                reject: (e) => { clearTimeout(timeout); reject(e); }
            });

            const line = JSON.stringify({ ...cmd, id });
            this.process.stdin.write(line + '\n');
        });
    }

    /**
     * Handle a line of output from Pi
     */
    private handleLine(line: string): void {
        if (!line.trim()) return;

        let event: PiRPCEvent | PiRPCResponse;
        try {
            event = JSON.parse(line);
        } catch (e) {
            logger.warn('⚠️', `Failed to parse Pi output: ${line.substring(0, 100)}`);
            return;
        }

        // Handle response to a command
        if (event.type === 'response' && (event as PiRPCResponse).id) {
            const response = event as PiRPCResponse;
            const pending = this.pendingResponses.get(response.id!);
            if (pending) {
                this.pendingResponses.delete(response.id!);
                if (response.success) {
                    pending.resolve(response);
                } else {
                    pending.reject(new Error(response.error || 'Pi command failed'));
                }
            }
            return;
        }

        // Handle streaming events
        this.handleEvent(event as PiRPCEvent);
    }

    /**
     * Handle Pi events
     */
    private handleEvent(event: PiRPCEvent): void {
        switch (event.type) {
            case 'message_update':
                this.handleMessageUpdate(event);
                break;

            case 'tool_execution_start':
                logger.debug('🔧', `Pi tool start: ${event.toolName}`);
                if (this.currentToolStartCallback) {
                    this.currentToolStartCallback(event.toolName);
                }
                break;

            case 'tool_execution_end':
                logger.debug('✅', `Pi tool end: ${event.toolName} isError=${event.isError}`);
                if (this.currentToolEndCallback) {
                    const resultStr = event.result ? (typeof event.result === 'string' ? event.result : JSON.stringify(event.result)) : undefined;
                    this.currentToolEndCallback(event.toolName, event.isError, resultStr);
                }
                break;

            case 'agent_end':
                this.handleAgentEnd(event);
                break;

            case 'agent_settled':
                // Agent fully done, no more retries
                if (this.currentSettledCallback) {
                    this.currentSettledCallback();
                    this.currentSettledCallback = undefined;
                }
                break;

            case 'error':
                logger.error('❌', `Pi error: ${JSON.stringify(event)}`);
                if (this.currentReject) {
                    this.currentReject(new Error(event.errorMessage || 'Pi error'));
                    this.currentResolve = undefined;
                    this.currentReject = undefined;
                }
                break;

            case 'extension_ui_request': {
                // Dialog methods (select/confirm/input/editor) block the agent
                // until the client sends extension_ui_response with matching id.
                // Fire-and-forget methods (notify/setStatus/setWidget) don't need a response.
                const method = event.method;
                const dialogMethods = ['select', 'confirm', 'input', 'editor'];
                if (dialogMethods.includes(method)) {
                    this.handleDialogRequest(event as any).catch((e) => {
                        logger.error('❌', `Dialog handler failed for ${method}: ${e}`);
                    });
                } else if (method === 'notify') {
                    if (this.currentNotifyCallback) {
                        this.currentNotifyCallback(event as unknown as ExtensionUIDialogRequest);
                    } else {
                        logger.info('📣', `Pi ext: ${event.message}`);
                    }
                } else {
                    logger.debug('ℹ️', `Pi ext UI fire-and-forget: method=${method}`);
                }
                break;
            }

            case 'extension_error':
                logger.error('❌', `Pi extension error in ${event.event}: ${event.error} (${event.extensionPath})`);
                break;
        }
    }

    /**
     * Handle message_update events (streaming)
     */
    private handleMessageUpdate(event: PiRPCEvent): void {
        const msgEvent = event.assistantMessageEvent;
        if (!msgEvent) return;

        if (msgEvent.type === 'text_delta' && msgEvent.delta) {
            this.accumulatedText += msgEvent.delta;
            if (this.currentStreamCallback) {
                this.currentStreamCallback(msgEvent.delta);
            }
        }
    }

    /**
     * Handle a dialog-type extension_ui_request by delegating to the UI layer
     * and sending the user's response back as extension_ui_response.
     * RPC protocol: agent blocks until we respond with matching id.
     */
    private async handleDialogRequest(event: PiRPCEvent): Promise<void> {
        const id = event.id as string;
        const method = event.method as string;

        if (!this.currentDialogCallback) {
            logger.warn('⚠️', `Dialog request ${method} but no handler registered; cancelling`);
            this.sendUIResponse(id, { cancelled: true });
            return;
        }

        const request: ExtensionUIDialogRequest = {
            id,
            method: method as ExtensionUIDialogRequest['method'],
            title: event.title,
            message: event.message,
            options: event.options,
            placeholder: event.placeholder,
            prefill: event.prefill,
        };

        try {
            const response = await this.currentDialogCallback(request);
            this.sendUIResponse(id, response);
        } catch (e) {
            logger.error('❌', `Dialog ${method} threw: ${e}`);
            this.sendUIResponse(id, { cancelled: true });
        }
    }

    /**
     * Send an extension_ui_response back to Pi (unblocks the agent).
     */
    private sendUIResponse(id: string, response: ExtensionUIDialogResponse): void {
        if (!this.process?.stdin?.writable) {
            logger.warn('⚠️', `Cannot send UI response: Pi stdin closed (id=${id})`);
            return;
        }
        const line = JSON.stringify({ type: 'extension_ui_response', id, ...response });
        this.process.stdin.write(line + '\n');
        logger.debug('↩️', `UI response sent: id=${id} method=${response.value !== undefined ? 'value' : response.confirmed !== undefined ? 'confirmed' : 'cancelled'}`);
    }

    /**
     * Handle agent_end event
     */
    private handleAgentEnd(event: PiRPCEvent): void {
        if (this.currentResolve && this.currentReject) {
            // Extract final text + detect provider-level errors from messages
            const messages = event.messages || [];
            let finalText = '';
            let runError: string | null = null;

            for (const msg of messages) {
                if (msg.role === 'assistant' && msg.content) {
                    for (const block of msg.content) {
                        if (block.type === 'text' && block.text) {
                            finalText += block.text;
                        }
                    }
                }
                if (msg.role === 'assistant' && msg.stopReason === 'error' && msg.errorMessage) {
                    runError = msg.errorMessage;
                }
            }

            // If no text found in messages, use accumulated
            if (!finalText && this.accumulatedText) {
                finalText = this.accumulatedText;
            }

            // Fail loudly when the run produced nothing but a provider error —
            // an empty assistant reply is a silent failure (surface the cause instead)
            if (!finalText && runError) {
                logger.error('❌', `Pi agent run failed: ${runError.substring(0, 200)}`);
                this.currentReject(new Error(`Pi agent run failed: ${runError}`));
            } else {
                this.currentResolve({
                    result: finalText,
                    conversationId: event.sessionId,
                });
            }

            this.currentResolve = undefined;
            this.currentReject = undefined;
            this.currentStreamCallback = undefined;
            this.currentToolStartCallback = undefined;
            this.currentToolEndCallback = undefined;
            this.currentDialogCallback = undefined;
            // currentNotifyCallback intentionally NOT cleared: agent_settled fires after
            // agent_end, and the extension emits its completion notify during settled.
            // notify is a fire-and-forget render channel; sendRequest rebinds it anyway.
            this.accumulatedText = '';
        }
    }

    /**
     * Send a request to Pi mode
     */
    async sendRequest(request: LLMRequest): Promise<LLMResponse> {
        await this.ensureProcess();

        // Refresh reading-context file for the extension's before_agent_start hook
        this.writeObsidianContextFile();

        // Handle abort signal
        if (request.signal) {
            this.abortController = { signal: request.signal } as AbortController;
            request.signal.addEventListener('abort', () => {
                this.sendCommand({ type: 'abort' }).catch(() => {});
            });
        }

        this.accumulatedText = '';
        this.currentStreamCallback = request.onStreamChunk;
        this.currentToolStartCallback = request.onToolStart;
        this.currentToolEndCallback = request.onToolEnd;
        this.currentDialogCallback = request.onDialogRequest;
        this.currentNotifyCallback = request.onNotify;
        this.currentSettledCallback = request.onSettled;

        return new Promise<LLMResponse>(async (resolve, reject) => {
            this.currentResolve = resolve;
            this.currentReject = reject;

            try {
                // Send the prompt
                const response = await this.sendCommand({
                    type: 'prompt',
                    message: request.prompt,
                }, 60000);

                if (!response.success) {
                    reject(new Error(response.error || 'Pi prompt failed'));
                }
                // Response will come via events (agent_end)
            } catch (error) {
                this.currentResolve = undefined;
                this.currentReject = undefined;
                reject(error);
            }
        });
    }

    /**
     * Reset conversation (start new session)
     */
    async resetConversation(): Promise<void> {
        if (this.process && this.isReady) {
            try {
                await this.sendCommand({ type: 'new_session' });
                logger.info('🧹', 'Pi session reset');
            } catch (e) {
                logger.warn('⚠️', `Failed to reset Pi session: ${e}`);
                // Force restart
                this.shutdown();
            }
        }
        this.accumulatedText = '';
    }
}
