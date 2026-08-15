import { ItemView, WorkspaceLeaf, Notice, MarkdownView, Modal, Setting, App } from 'obsidian';
import { LLMPlugin } from '../core/LLMPlugin';
import { ChatMessage, LLMRequest, RequestState, QueueState } from '../core/types';
import { LLMService } from '../services/LLMService';
import { ChatHistory } from './components/ChatHistory';
import { InputArea } from './components/InputArea';
import * as fs from 'fs';
import * as path from 'path';

/**
 * SmartPi chat surface — Pi-only.
 * Streams the Pi agent's reply into a message card and offers copy/insert/append.
 *
 * Run-based interaction (Pi queues steer/follow-up in one agent run):
 * - idle send starts a run card; while the run is active the input stays
 *   enabled — Enter sends a steer (correction), Alt+Enter a follow-up.
 * - tool trace, dialogs and notify all render into the active run card.
 * - the run card finalizes at the single 'agent_settled' point.
 */
export class LLMView extends ItemView {
    private plugin: LLMPlugin;
    private llmService: LLMService;
    private chatHistory: ChatHistory;
    private inputArea: InputArea;
    private requestState: RequestState = {
        isLoading: false,
        error: null,
        lastRequest: null
    };
    private currentAbortController?: AbortController;
    private runCardEl: HTMLElement | null = null;

    constructor(leaf: WorkspaceLeaf, plugin: LLMPlugin) {
        super(leaf);
        this.plugin = plugin;
        this.llmService = plugin.getLLMService();
    }

    getViewType(): string {
        return 'llm-view';
    }

    getDisplayText(): string {
        return 'SmartPi';
    }

    getIcon(): string {
        return 'bot';
    }

    async onOpen() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.addClass('llm-chat-view');
        this.createChatInterface(containerEl);
        this.restoreRecentTurns();
    }

    private createChatInterface(container: HTMLElement) {
        const chatContainer = container.createDiv({ cls: 'llm-chat-container' });

        const historyContainer = chatContainer.createDiv();
        this.chatHistory = new ChatHistory(historyContainer);

        const inputContainer = chatContainer.createDiv();
        this.inputArea = new InputArea(inputContainer, this.app);

        // Pending steer/follow-up queue → hint above the input
        this.llmService.setQueueHandler((q: QueueState) => {
            this.inputArea.setQueueHint(q.steering.length, q.followUp.length);
        });

        this.setupEventHandlers();
    }

    private setupEventHandlers() {
        this.inputArea.onSendMessage = async () => {
            await this.sendMessage();
        };

        // Alt+Enter quick-path: send as 排队 (follow-up) regardless of mode
        this.inputArea.onSendAsQueue = async () => {
            await this.sendMessage(true);
        };

        this.inputArea.onCancelRequest = () => {
            this.cancelCurrentRequest();
        };

        this.inputArea.onNewSession = () => {
            this.confirmAndResetSession();
        };

        // Copy / insert / prepend / append action buttons dispatched by ChatHistory
        this.chatHistory.container.addEventListener('llm-action', (event: CustomEvent) => {
            const { action, content } = event.detail;
            this.handleChatAction(action, content);
        });
    }

/**
     * Re-render a few recent conversation ROUNDS from the current session
     * jsonl, so reopening the panel never lands on a lying "blank = new chat"
     * state. Purely presentational (read-only replay): Pi's own context is
     * untouched, the session continues regardless.
     *
     * Scope is deliberately small (last 3 full user→assistant rounds) — this
     * is a "where was I" cue, not a history browser; cognitive load stays low
     * and render stays instant. An incomplete last round (user message with no
     * reply yet, e.g. right after a session-full error) is shown as-is.
     * Best-effort: any parse/IO failure just leaves the panel empty (same as
     * before this feature existed).
     */
    private restoreRecentTurns(maxRounds = 3): void {
        try {
            const file = this.latestSessionFile();
            if (!file) return;
            const raw = fs.readFileSync(file, 'utf-8');
            const lines = raw.split('\n');

            const restored: ChatMessage[] = [];
            // Walk backwards assembling full rounds: the latest prose-bearing
            // assistant message seen so far pairs with the next user message
            // we hit (in file order that assistant follows the user).
            let currentAssistant: { content: string; timestamp: number } | null = null;
            let rounds = 0;
            for (let i = lines.length - 1; i >= 0 && rounds < maxRounds; i--) {
                const line = lines[i];
                if (!line) continue;
                let e: any;
                try { e = JSON.parse(line); } catch { continue; }
                if (e?.type !== 'message') continue;
                const m = e.message;
                if (m?.role === 'assistant') {
                    const text = this.extractText(m.content);
                    // Only the FIRST (newest, since we scan backwards) prose
                    // reply of a round is kept — later scans would overwrite
                    // it with OLDER ones.
                    if (text && !currentAssistant) {
                        currentAssistant = { content: text, timestamp: m.timestamp ?? 0 };
                    }
                    // tool-only assistant turns (no prose) are skipped
                } else if (m?.role === 'user') {
                    const text = this.extractText(m.content);
                    if (!text) continue;
                    // This round: assistant (if any) then user, in file order.
                    if (currentAssistant) {
                        restored.unshift({
                            id: `restored-asst-${currentAssistant.timestamp}`,
                            type: 'assistant',
                            content: currentAssistant.content,
                            timestamp: new Date(currentAssistant.timestamp),
                        });
                        currentAssistant = null; // never pair across rounds
                    }
                    restored.unshift({
                        id: `restored-user-${m.timestamp ?? i}`,
                        type: 'user',
                        content: text,
                        timestamp: new Date(m.timestamp ?? Date.now()),
                    });
                    rounds++;
                }
            }

            if (restored.length > 0) {
                this.chatHistory.addRestoredDivider(file);
                for (const msg of restored) {
                    this.chatHistory.addMessage(msg, (c) => this.chatHistory.renderMarkdown(c));
                }
            }
        } catch {
            // degrade silently: empty panel is the pre-feature behavior
        }
    }

    /** Concatenate the text blocks of a Pi message content array. */
    private extractText(content: any): string {
        if (typeof content === 'string') return content.trim();
        if (!Array.isArray(content)) return '';
        return content
            .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
            .map((c: any) => c.text)
            .join('\n')
            .trim();
    }

    /** Most recent *.jsonl in the current backend's session dir, or null. */
    private latestSessionFile(): string | null {
        try {
            const cfg = this.plugin.settings.piModeConfig;
            let dir = cfg.sessionDir;
            if (!dir) {
                const isPrime = (cfg.agentBackend || 'pi') === 'prime';
                if (isPrime) {
                    dir = path.join(process.env.HOME || process.env.USERPROFILE || '', '.prime', 'agent', 'sessions');
                } else {
                    const adapter: any = this.app.vault.adapter;
                    const vaultPath: string = adapter?.basePath;
                    if (!vaultPath) return null;
                    dir = path.join(vaultPath, '.pi-sessions');
                }
            }
            const latest = fs.readdirSync(dir)
                .filter(f => f.endsWith('.jsonl'))
                .sort()
                .pop();
            return latest ? path.join(dir, latest) : null;
        } catch {
            return null;
        }
    }

    private async sendMessage(quickQueue = false) {
        let prompt = this.inputArea.getPromptValue().trim();
        if (!prompt) return;

        // Inline @note / @clipboard replacement (self-contained, no external service)
        if (/@note\b/i.test(prompt)) {
            const noteContent = await this.readCurrentNote();
            if (noteContent === null) {
                new Notice('No active note found for @note');
                return;
            }
            prompt = prompt.replace(/@note\b/gi, noteContent);
        }
        if (/@clipboard\b/i.test(prompt)) {
            const clipboardContent = await this.readClipboard();
            if (clipboardContent === null) {
                new Notice('No text found in clipboard for @clipboard');
                return;
            }
            prompt = prompt.replace(/@clipboard\b/gi, clipboardContent);
        }

        if (this.llmService.isBusy()) {
            // Agent running: deliver per the picker (⚡插话 / 📌排队)
            const behavior = quickQueue ? 'followUp' : this.inputArea.getMode();
            await this.enqueueMessage(prompt, behavior);
        } else {
            await this.startNewRun(prompt);
        }
    }

    /**
     * Queue a message into the running agent - ⚡插话 (steer: delivered after
     * the current tool batch, corrects course) or 📌排队 (follow-up: delivered
     * when the agent finishes). Renders a marked user bubble only; the agent's
     * streamed reply and tool trace keep flowing into the run's original card
     * via the first prompt's callbacks (PiAgentService keeps the run's
     * callbacks tied to the first request, so a queued message never
     * overwrites them).
     */
    private async enqueueMessage(prompt: string, behavior: 'steer' | 'followUp') {
        const marker = behavior === 'followUp' ? '📌 排队' : '⚡ 插话';
        this.chatHistory.addMessage({
            id: `user-${Date.now()}`,
            type: 'user',
            content: `${marker}：${prompt}`,
            timestamp: new Date()
        });
        this.inputArea.setPromptValue('');
        new Notice(behavior === 'followUp'
            ? '📌 已排队，Pi 完成当前任务后会执行'
            : '⚡ 已插话，将打断当前动作');

        this.llmService.sendRequest({
            prompt,
            streamingBehavior: behavior,
            // Stream/tool callbacks are intentionally omitted: the run's
            // callbacks belong to the first prompt and stay attached to it.
            // Dialog/notify still forwarded in case the queued message is the
            // one that triggers a decision point mid-run.
            onDialogRequest: async (req) => this.handleDialogRequest(req),
            onNotify: (req) => this.handleNotify(req),
        }).catch(() => {
            // The run's own promise (startNewRun) surfaces failures; a queued
            // message that outlives it settles silently into the run result.
        });
    }

    private async startNewRun(prompt: string) {
        let streamingEl: HTMLElement | null = null;
        try {
            this.currentAbortController = new AbortController();
            this.setLoading(true);

            // User message
            this.chatHistory.addMessage({
                id: `user-${Date.now()}`,
                type: 'user',
                content: prompt,
                timestamp: new Date()
            });
            // Clear the input immediately so the user sees the send took effect
            // and can type a follow-up (steer/followUp) while the run streams.
            this.inputArea.setPromptValue('');

            // Streaming assistant card (chat style: no mode badge)
            streamingEl = this.chatHistory.addProgressMessage('', 'chat');
            this.runCardEl = streamingEl;
            let accumulated = '';

            const request: LLMRequest = {
                prompt,
                signal: this.currentAbortController.signal,
                onStreamChunk: (chunk: string) => {
                    accumulated += chunk;
                    this.chatHistory.appendToProgressMessage(streamingEl!, chunk);
                },
                onToolStart: (toolName: string) => {
                    this.chatHistory.appendToolCall(streamingEl!, toolName, false);
                },
                onToolEnd: (toolName: string, isError: boolean, result?: string) => {
                    this.chatHistory.appendToolCall(streamingEl!, toolName, isError, result);
                },
                onDialogRequest: async (req) => this.handleDialogRequest(req),
                onNotify: (req) => this.handleNotify(req),
                // Settled completion notification: pi is driven by the
                // obsidian-vault extension (agent_settled -> ctx.ui.notify).
                // Prime-agent has no agent_settled (agent_end is per-internal-
                // run), so the plugin notifies at its own deferred settle point
                // — the single moment the whole run is truly done.
                onSettled: (this.plugin.settings.piModeConfig.agentBackend || 'pi') === 'prime'
                    ? () => this.showOsNotification('SmartPi', 'Agent finished — ready for review')
                    : undefined,
            };

            const response = await this.llmService.sendRequest(request);
            if (response.error) {
                throw new Error(response.error);
            }

            const finalText = accumulated || response.result || '_(no response)_';

            // Finalize the streaming card: render markdown + add action buttons
            streamingEl.removeClass('llm-progress-message');
            const textEl = streamingEl.querySelector('.llm-progress-text');
            if (textEl) {
                textEl.innerHTML = this.chatHistory.renderMarkdown(finalText);
            }
            this.chatHistory.addActionButtonsToMessage(streamingEl, finalText);
        } catch (error) {
            // Finalize the streaming card so it doesn't stay in the
            // spinning "running" state after a failure or cancel.
            const errMsg = error instanceof Error ? error.message : String(error);
            if (streamingEl) {
                streamingEl.removeClass('llm-progress-message');
                const textEl = streamingEl.querySelector('.llm-progress-text');
                if (textEl && !textEl.textContent) {
                    textEl.textContent = `⚠️ ${error.name === 'AbortError' ? 'Request cancelled' : `Request failed: ${errMsg}`}`;
                }
                streamingEl.addClass('llm-progress-complete');
            }
            if (error.name === 'AbortError') {
                this.inputArea.showCancelled();
                new Notice('Request cancelled');
            } else {
                console.error('SmartPi request failed:', error);
                new Notice('SmartPi request failed: ' + errMsg);
            }
        } finally {
            this.currentAbortController = undefined;
            this.setLoading(false);
            // Run is settled (or failed/cancelled): drop the reference so a
            // subsequent startNewRun starts fresh. Late stream deltas after
            // this point are impossible - settleRun/failRun already resolved
            // every pending request of this run.
            this.runCardEl = null;
        }
    }

private async handleDialogRequest(req: any): Promise<any> {
        this.showOsNotification('SmartPi needs you', `${req.method}: ${req.title || 'decision required'}`);
        const { promise } = this.chatHistory.addInteractionCard(req);
        return promise;
    }

    private handleNotify(req: any): void {
        // open_note: mobile payload → open the note in the workspace instead of notifying.
        const openPayload = this.parseOpenNotePayload(req.message);
        if (openPayload) {
            this.openNoteInWorkspace(openPayload.path);
            return;
        }
        // Pi extension fire-and-forget notify (ctx.ui.notify) → OS notification / Notice.
        this.showOsNotification(req.title || 'SmartPi', req.message || '');
    }

    private handleChatAction(action: string, content: string) {
        switch (action) {
            case 'insert':
                this.insertAtCursor(content);
                break;
            case 'prepend':
                this.prependToCurrentNote(content);
                break;
            case 'append':
                this.appendToCurrentNote(content);
                break;
        }
    }

    public async insertAtCursor(text: string): Promise<boolean> {
        let leaf = this.app.workspace.getMostRecentLeaf();
        if (!leaf) {
            new Notice('No active note found.');
            return false;
        }

        if (!(leaf.view instanceof MarkdownView)) {
            leaf = this.app.workspace.getLeaf(false);
            await leaf.setViewState({
                type: 'markdown',
                state: leaf.view.getState()
            });
        }

        if (!(leaf.view instanceof MarkdownView)) {
            new Notice('Failed to open a markdown view.');
            return false;
        }

        const editor = leaf.view.editor;
        const cursor = editor.getCursor();
        editor.replaceRange(text, cursor);
        new Notice('Inserted at cursor position');
        return true;
    }

    public async prependToCurrentNote(text: string): Promise<boolean> {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile) {
            const currentContent = await this.app.vault.read(activeFile);
            await this.app.vault.modify(activeFile, text + '\n\n' + currentContent);
            new Notice('Prepended to current note');
            return true;
        }
        new Notice('No active note to prepend to');
        return false;
    }

    public async appendToCurrentNote(text: string): Promise<boolean> {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile) {
            await this.app.vault.append(activeFile, '\n\n' + text);
            new Notice('Appended to current note');
            return true;
        }
        new Notice('No active note to append to');
        return false;
    }

    private setLoading(loading: boolean) {
        this.requestState.isLoading = loading;
        this.inputArea.setLoading(loading);
    }

    /**
     * Show an OS-level notification when the user is not focused on Obsidian,
     * so they can look away during long agent runs and be summoned back.
     * Falls back to an in-app Notice when Obsidian is focused (avoids noise).
     *
     * Uses window.require("electron").remote.Notification — Obsidian runs
     * nodeIntegration:true + contextIsolation:false for plugins and polyfills
     * `electron.remote` itself (verified working on 1.12/1.13).
     */
    private showOsNotification(title: string, body: string): void {
        if (document.hasFocus()) {
            new Notice(`${title}: ${body}`);
            return;
        }
        try {
            const w: any = window;
            const Notification = w.require?.('electron')?.remote?.Notification;
            if (Notification) {
                const n = new Notification({ title, body, timeoutType: 'default' });
                n.on('click', () => { this.app.workspace.getLeaf().setViewState({ type: 'llm-view' }); });
                n.show();
                return;
            }
        } catch {
            // fall through to Notice
        }
        new Notice(`${title}: ${body}`);
    }

    private cancelCurrentRequest() {
        if (this.currentAbortController) {
            this.currentAbortController.abort();
        }
    }

    /**
     * Human-triggered session reset ("纯被动工具": state changes are always
     * explicit user actions, never automatic). Confirms first because the
     * current context is dropped (session JSONL itself is kept on disk, and
     * the chat transcript visible in the panel can optionally be archived
     * into the vault as a note before wiping the screen).
     */
    public confirmAndResetSession() {
        if (this.llmService.isBusy()) {
            new Notice('Agent is running — stop it before starting a new session.');
            return;
        }
        new NewSessionModal(this.app, async (archive) => {
            try {
                if (archive) await this.archiveTranscript();
                await this.llmService.resetConversation();
                this.chatHistory.clear();
                new Notice('🧹 新会话已开始' + (archive ? '（旧对话已存为笔记）' : ''));
            } catch (e) {
                new Notice('Failed to start new session: ' + (e instanceof Error ? e.message : String(e)));
            }
        }).open();
    }

    /**
     * Save the visible chat transcript as a vault note before wiping it.
     * Best-effort: failures degrade to a Notice, never block the reset.
     */
    private async archiveTranscript(): Promise<void> {
        const text = this.chatHistory.getTranscriptMarkdown();
        if (!text || !text.trim()) return;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const path = `.pi-sessions/archives/chat-${stamp}.md`;
        await this.app.vault.create(path, text).catch(async () => {
            // Folder missing → create then retry once
            await this.app.vault.createFolder('.pi-sessions/archives').catch(() => {});
            await this.app.vault.create(path, text);
        });
    }

    /**
     * Parse an open_note notification payload sent by the Pi extension
     * (format: "open_note:" + JSON.stringify({ path })).
     */
    private parseOpenNotePayload(message?: string): { path: string } | null {
        if (!message || !message.startsWith('open_note:')) return null;
        try {
            return JSON.parse(message.slice('open_note:'.length));
        } catch {
            return null;
        }
    }

    /**
     * Open a vault-relative note path in the workspace. Falls back to a
     * Notice when the note doesn't exist.
     */
    private openNoteInWorkspace(notePath: string): void {
        const file = this.app.vault.getAbstractFileByPath(notePath);
        if (!file) {
            new Notice(`Note not found: ${notePath}`);
            return;
        }
        this.app.workspace.openLinkText(notePath, '');
    }

    private async readCurrentNote(): Promise<string | null> {
        try {
            const activeFile = this.app.workspace.getActiveFile();
            if (!activeFile) {
                throw new Error('No active note found');
            }
            return await this.app.vault.read(activeFile);
        } catch (error) {
            console.error('Failed to read current note:', error);
            new Notice('Failed to read current note. Please make sure a note is open.');
            return null;
        }
    }

    private async readClipboard(): Promise<string | null> {
        try {
            const text = await navigator.clipboard.readText();
            if (!text) {
                throw new Error('Clipboard is empty');
            }
            return text;
        } catch (error) {
            console.error('Failed to read clipboard:', error);
            new Notice('Failed to read clipboard. Please check clipboard permissions.');
            return null;
        }
    }
}

/**
 * Confirm-before-reset for a new session. Offers an optional one-click
 * archive of the current transcript into the vault before wiping the panel.
 */
class NewSessionModal extends Modal {
    constructor(app: App, private onConfirm: (archive: boolean) => void) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: '开启新会话？' });
        contentEl.createEl('p', {
            text: '当前对话上下文将被清空（Pi 侧的会话记录仍保留在 .pi-sessions/*.jsonl，不会删除）。'
        });
        new Setting(contentEl)
            .addButton(btn => btn
                .setButtonText('存档并开新会话')
                .setCta()
                .onClick(() => { this.close(); this.onConfirm(true); }))
            .addButton(btn => btn
                .setButtonText('直接开新会话')
                .onClick(() => { this.close(); this.onConfirm(false); }))
            .addButton(btn => btn
                .setButtonText('取消')
                .onClick(() => this.close()));
    }

    onClose() {
        this.contentEl.empty();
    }
}
