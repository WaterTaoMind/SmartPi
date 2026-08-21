import { App } from 'obsidian';
import { SendIcon, StopIcon, NewSessionIcon, HistoryIcon, EyeIcon } from '../../constants/icons';

/**
 * SmartPi input area — Pi-only.
 * Reuses the existing unified-input CSS classes for a native look.
 * The send button becomes a cancel (stop) button while a run is active.
 *
 * Run-friendly interaction (no protocol jargon visible to the user):
 * - While the agent runs, a status strip + a ⚡插话 / 📌排队 segmented
 *   control appear; the input stays enabled so the user can keep sending.
 *   ⚡插话 = steer (interrupts the current tool plan at the next safe
 *   boundary), 📌排队 = follow-up (delivered when the agent finishes).
 * - Enter sends with the selected mode; Alt+Enter is a quick-path to
 *   send as 排队 without touching the control.
 * - Idle state is identical to a plain chat box (no controls, no jargon).
 */
export class InputArea {
    public container: HTMLElement;
    private promptInput: HTMLTextAreaElement;
    private sendButton: HTMLButtonElement;
    private loading = false;
    private statusEl: HTMLElement;
    private modeToggleEl: HTMLElement;
    private insertBtn: HTMLButtonElement;
    private queueBtn: HTMLButtonElement;
    private newSessionBtn: HTMLButtonElement;
    private historyBtn: HTMLButtonElement;
    private verbosityBtn: HTMLButtonElement;
    private extStatusEl: HTMLElement;
    private extStatuses = new Map<string, string>();
    private mode: 'kick' | 'queue' = 'kick';

    public onSendMessage: () => void = () => {};
    public onSendAsQueue: () => void = () => {};
    public onCancelRequest: () => void = () => {};
    public onNewSession: () => void = () => {};
    public onToggleHistory: () => void = () => {};
    public onToggleVerbosity: () => void = () => {};

    constructor(container: HTMLElement, private app: App) {
        this.container = container;

        const unified = this.container.createDiv({ cls: 'llm-unified-input-container' });

        // Extension status strip (ctx.ui.setStatus): persistent key→text map
        // merged into one line — the Obsidian counterpart of the TUI footer.
        // Distinct from the run-status strip below, which is run-scoped.
        this.extStatusEl = unified.createDiv({ cls: 'llm-ext-status' });
        this.extStatusEl.style.display = 'none';

        // Run-status strip: only visible while the agent is processing.
        this.statusEl = unified.createDiv({ cls: 'llm-run-status' });

        const textAreaContainer = unified.createDiv({ cls: 'llm-textarea-container' });
        this.promptInput = textAreaContainer.createEl('textarea', {
            cls: 'llm-unified-prompt-input',
            attr: {
                rows: '2',
                placeholder: 'Message SmartPi…  (Enter to send · Shift+Enter for newline · @note / @clipboard)'
            }
        });

        const controls = unified.createDiv({ cls: 'llm-controls-container' });

        // Segmented control: how to deliver the next message while running.
        this.modeToggleEl = controls.createDiv({ cls: 'llm-mode-toggle' });
        this.insertBtn = this.modeToggleEl.createEl('button', {
            cls: 'llm-function-pill active',
            text: '⚡ 插话',
            attr: { title: '打断当前动作，让 Pi 立即处理你的指令' }
        });
        this.queueBtn = this.modeToggleEl.createEl('button', {
            cls: 'llm-function-pill',
            text: '📌 排队',
            attr: { title: '等 Pi 干完当前的活，再执行你的指令' }
        });
        this.modeToggleEl.style.display = 'none';

        this.insertBtn.addEventListener('click', () => this.setMode('kick'));
        this.queueBtn.addEventListener('click', () => this.setMode('queue'));

        // Concise/verbose display toggle: how much of the agent's process
        // the chat shows while a run is active. Persisted; applies to the
        // next run.
        this.verbosityBtn = controls.createEl('button', {
            cls: 'llm-new-session-button llm-verbosity-button',
            attr: { 'data-tooltip': '简洁模式：只显示最终结果' }
        });
        this.verbosityBtn.innerHTML = EyeIcon;
        this.verbosityBtn.addEventListener('click', () => this.onToggleVerbosity());

        // Conversation list (history): same low-profile affordance as the
        // new-session button. Opening the list while a run is active is fine
        // — only switching conversations is guarded.
        this.historyBtn = controls.createEl('button', {
            cls: 'llm-new-session-button llm-history-button',
            attr: { 'data-tooltip': '对话列表（查找 / 切换历史对话）' }
        });
        this.historyBtn.innerHTML = HistoryIcon;
        this.historyBtn.addEventListener('click', () => this.onToggleHistory());

        // New-session: a low-profile always-visible affordance (state change
        // is human-triggered per the "纯被动工具" positioning). Disabled while
        // a run is in flight (a session reset mid-run would orphan it).
        this.newSessionBtn = controls.createEl('button', {
            cls: 'llm-new-session-button',
            attr: { 'data-tooltip': '开启新会话（旧对话保留在对话列表，可随时切回）' }
        });
        this.newSessionBtn.innerHTML = NewSessionIcon;
        this.newSessionBtn.addEventListener('click', () => this.onNewSession());

        this.sendButton = controls.createEl('button', {
            cls: 'llm-unified-send-button',
            attr: { 'data-tooltip': 'Submit' }
        });
        this.sendButton.innerHTML = SendIcon;

        this.sendButton.addEventListener('click', () => {
            if (this.loading) {
                this.onCancelRequest();
            } else {
                this.onSendMessage();
            }
        });

        this.promptInput.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (e.altKey) {
                    // Quick-path: send as 排队 regardless of the selected mode.
                    this.onSendAsQueue();
                } else {
                    this.onSendMessage();
                }
            }
        });
    }

    /** Current delivery mode as understood by the caller: kick → 'steer', queue → 'followUp'. */
    getMode(): 'steer' | 'followUp' {
        return this.mode === 'queue' ? 'followUp' : 'steer';
    }

    /** Reflect the persisted display mode on the toggle button. */
    setVerbosity(verbose: boolean): void {
        this.verbosityBtn.toggleClass('is-active', verbose);
        this.verbosityBtn.setAttribute('data-tooltip', verbose
            ? '详细模式：显示每步工具与流式输出（点击切回简洁）'
            : '简洁模式：只显示最终结果（点击查看每步过程）');
    }

    /**
     * Extension status line (ctx.ui.setStatus): key→text map, null clears
     * the key, strip hides when empty. Insertion order is preserved.
     */
    setExtStatus(key: string, text: string | null): void {
        if (text === null) {
            this.extStatuses.delete(key);
        } else {
            this.extStatuses.set(key, text);
        }
        const texts = Array.from(this.extStatuses.values());
        if (texts.length === 0) {
            this.extStatusEl.style.display = 'none';
            this.extStatusEl.setText('');
        } else {
            this.extStatusEl.style.display = '';
            this.extStatusEl.setText(texts.join(' · '));
        }
    }

    private setMode(mode: 'kick' | 'queue') {
        this.mode = mode;
        this.insertBtn.toggleClass('active', mode === 'kick');
        this.queueBtn.toggleClass('active', mode === 'queue');
    }

    getPromptValue(): string {
        return this.promptInput.value;
    }

    setPromptValue(value: string): void {
        this.promptInput.value = value;
    }

    /** Disable ＋ while a session reset is in flight (it can take minutes). */
    setNewSessionEnabled(enabled: boolean): void {
        this.newSessionBtn.disabled = !enabled;
    }

    setLoading(loading: boolean): void {
        this.loading = loading;
        this.newSessionBtn.disabled = loading; // never reset mid-run
        if (loading) {
            this.sendButton.innerHTML = StopIcon;
            this.sendButton.setAttribute('data-tooltip', '停止当前任务');
            this.sendButton.classList.add('llm-button-processing');
            this.modeToggleEl.style.display = '';
            this.promptInput.setAttribute('placeholder', '输入指令，Enter 发送…');
            this.renderStatus();
        } else {
            this.sendButton.innerHTML = SendIcon;
            this.sendButton.setAttribute('data-tooltip', 'Submit');
            this.sendButton.classList.remove('llm-button-processing');
            this.modeToggleEl.style.display = 'none';
            this.promptInput.setAttribute('placeholder',
                'Message SmartPi…  (Enter to send · Shift+Enter for newline · @note / @clipboard)');
            this.statusEl.empty();
        }
    }

    private queueHint = { steering: 0, followUp: 0 };

    /** Queue state (from Pi queue_update events) → status strip text. */
    setQueueHint(steering: number, followUp: number): void {
        this.queueHint = { steering, followUp };
        this.renderStatus();
    }

    private renderStatus() {
        if (!this.loading) return;
        const parts: string[] = ['Pi 正在处理中 — 可继续输入指令'];
        const n = this.queueHint.steering + this.queueHint.followUp;
        if (n > 0) {
            const detail: string[] = [];
            if (this.queueHint.steering > 0) detail.push(`⚡ 插话 ${this.queueHint.steering}`);
            if (this.queueHint.followUp > 0) detail.push(`📌 排队 ${this.queueHint.followUp}`);
            parts.push(`（已 ${n} 条：${detail.join(' · ')}）`);
        }
        this.statusEl.setText(parts.join(' '));
    }

    showCancelled(): void {
        this.setLoading(false);
    }

    focus(): void {
        this.promptInput.focus();
    }
}
