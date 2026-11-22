import { App, Notice } from 'obsidian';
import { SendIcon, StopIcon, NewSessionIcon, HistoryIcon, EyeIcon } from '../../constants/icons';
import { AgentCommand } from '../../core/types';
import { CommandSuggestPopup } from './CommandSuggestPopup';
import { applyCommand, filterCommands, findSlashTrigger, SlashTrigger } from '../commandSuggest';
import {
    bytesToBase64, clampImageAttachments, ClipboardFileLike, extractClipboardImages,
    firstUnsupportedImageMime, ImageAttachment, ImageReject, isSupportedImageMime, MAX_IMAGES_PER_MESSAGE,
    MAX_IMAGE_BYTES, normalizeImageMime, toDataUrl,
} from '../../core/imageInput';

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
    /** In-memory pasted images for the NEXT message (never persisted). */
    private images: ImageAttachment[] = [];
    private imagePreviewsEl: HTMLElement;
    /** dragenter depth counter (child transitions must not clear the cue). */
    private dragDepth = 0;

    // Inline "/" command suggestions (pure logic in ../commandSuggest).
    private slashPopup = new CommandSuggestPopup();
    private slashCommands: AgentCommand[] = [];
    private slashTrigger: SlashTrigger | null = null;
    // Token the user Esc'd on — stays closed until the token changes.
    private slashDismissedKey: string | null = null;

    public onSendMessage: () => void = () => {};
    /** Fires when a slash trigger appears but no commands are loaded yet. */
    public onNeedSlashCommands: () => void = () => {};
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

        // Pasted-image tray, directly above the textarea. Reuses the existing
        // attachment-preview styles; hidden while empty. Images live ONLY in
        // memory here (this.images) — never written to the vault.
        this.imagePreviewsEl = unified.createDiv({ cls: 'llm-image-previews' });

        const textAreaContainer = unified.createDiv({ cls: 'llm-textarea-container' });
        this.promptInput = textAreaContainer.createEl('textarea', {
            cls: 'llm-unified-prompt-input',
            attr: {
                rows: '2',
                placeholder: 'Message SmartPi…  (Enter to send · Shift+Enter for newline · 可粘贴/拖入截图 · @note 引用 / @note:full 全文 · /命令)'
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

        // No "new panel" button here (user decision 2026-09-12): a ＋ next to
        // 🧹 (new session) put two different "new" meanings in one row. Panels
        // are opened from the ribbon or the command palette instead.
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

        // Inline "/" suggestions: while the popup is open its keys take
        // precedence over the plain-chat behaviors (Enter INSERTS, never
        // sends). e.isComposing guard keeps CJK IME candidate keys ours.
        this.promptInput.addEventListener('keydown', (e: KeyboardEvent) => {
            if (this.slashPopup.isOpen() && !e.isComposing) {
                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    this.slashPopup.moveDown();
                    return;
                }
                if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    this.slashPopup.moveUp();
                    return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.altKey)) {
                    e.preventDefault();
                    const command = this.slashPopup.getSelected();
                    if (command) this.acceptSlashCommand(command);
                    return;
                }
                if (e.key === 'Escape') {
                    // Close only — the text is untouched. Remember the token
                    // so the keyup refresh below does not instantly re-open.
                    e.preventDefault();
                    e.stopPropagation();
                    if (this.slashTrigger) {
                        const t = this.slashTrigger;
                        this.slashDismissedKey = `${t.start}:${t.end}:${t.query}`;
                    }
                    this.slashPopup.hide();
                    this.slashTrigger = null;
                    return;
                }
            }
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

        // Caret/text movement that does NOT fire 'input' (arrows, Home/End,
        // clicks) must re-evaluate the trigger too.
        this.promptInput.addEventListener('input', () => this.refreshSlashSuggest());
        this.promptInput.addEventListener('keyup', () => this.refreshSlashSuggest());
        this.promptInput.addEventListener('click', () => this.refreshSlashSuggest());
        // Clicks outside the textarea close the popup; row clicks never blur
        // here because the popup prevents mousedown default.
        this.promptInput.addEventListener('focusout', () => this.closeSlashPopup());
        this.slashPopup.onPick = (command) => this.acceptSlashCommand(command);

        // Screenshot paste — the primary image entry point (no button, no
        // file picker). An event carrying no supported image is not touched,
        // so plain-text paste keeps working unchanged.
        this.promptInput.addEventListener('paste', (e: ClipboardEvent) => {
            const data = e.clipboardData;
            if (!data) return;
            const files = extractClipboardImages(
                Array.prototype.slice.call(data.items || []) as any,
                Array.prototype.slice.call(data.files || []) as any
            );
            if (files.length > 0) {
                e.preventDefault();
                void this.addImageFiles(files);
                return;
            }
            const types = Array.prototype.slice.call(data.types || []) as string[];
            const payloadHasText = types.indexOf('text/plain') >= 0 || types.indexOf('text/html') >= 0;
            // An image of an unsupported type (svg/tiff/…) is not silently
            // dropped: when the payload carries no text either, the paste is
            // ours to explain. A rich copy that ALSO has text is left alone
            // so its text part still pastes.
            const unsupported = firstUnsupportedImageMime(
                Array.prototype.slice.call(data.items || []) as any,
                Array.prototype.slice.call(data.files || []) as any
            );
            if (unsupported && !payloadHasText) {
                e.preventDefault();
                new Notice(`不支持的图片格式（${unsupported}）。支持 png / jpeg / gif / webp / bmp`);
                return;
            }
            // A clearly text-only payload never touches Electron's clipboard
            // API (reading it from the renderer logs a deprecation warning on
            // every plain-text paste; see the 2026-11-21 GUI run).
            const mayCarryFiles = types.some((t) => t === 'Files' || t.indexOf('image/') === 0);
            if (!mayCarryFiles && types.length > 0) return;
            // Electron fallback: some paste payloads expose no image item
            // even though the clipboard holds one. Same user gesture, so
            // reading it here is legitimate; when there is no image we let
            // the event through untouched.
            const fromClipboard = this.readElectronClipboardImage();
            if (fromClipboard) {
                e.preventDefault();
                this.addImages([fromClipboard]);
            }
        });

        // Image files dropped onto the input area. Same admission gate as
        // paste (mime / 25MB / 4 images); non-image drops are left to
        // Obsidian's default handling. Dragenter/leave use a depth counter so
        // moving across the tray/controls does not flicker the cue.
        this.container.addEventListener('dragenter', (e: DragEvent) => {
            if (!this.isFileDrag(e)) return;
            e.preventDefault();
            this.dragDepth++;
            this.promptInput.addClass('drag-over');
        });
        this.container.addEventListener('dragover', (e: DragEvent) => {
            if (!this.isFileDrag(e)) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        });
        this.container.addEventListener('dragleave', () => {
            if (this.dragDepth === 0) return;
            this.dragDepth--;
            if (this.dragDepth === 0) this.promptInput.removeClass('drag-over');
        });
        this.container.addEventListener('drop', (e: DragEvent) => this.handleImageDrop(e));
    }

    /** A drag that carries files (the only kind we can inspect on dragover). */
    private isFileDrag(e: DragEvent): boolean {
        const types = e.dataTransfer?.types;
        if (!types) return false;
        return Array.prototype.indexOf.call(types, 'Files') >= 0;
    }

    /**
     * Drop = file-based convenience path. Reuses the paste admission rules;
     * an unsupported IMAGE is explained, while non-image files are not
     * intercepted at all.
     */
    private handleImageDrop(e: DragEvent): void {
        this.dragDepth = 0;
        this.promptInput.removeClass('drag-over');
        const dt = e.dataTransfer;
        if (!dt) return;
        const files = Array.prototype.slice.call(dt.files || []) as ClipboardFileLike[];
        if (files.length === 0) return;
        const images = extractClipboardImages([], files);
        const unsupported = firstUnsupportedImageMime([], files);
        if (images.length === 0) {
            if (unsupported) {
                e.preventDefault();
                new Notice(`不支持的图片格式（${unsupported}）。支持 png / jpeg / gif / webp / bmp`);
            }
            return; // no image: leave the drop to Obsidian's default
        }
        e.preventDefault();
        if (unsupported) {
            new Notice(`不支持的图片格式（${unsupported}），只添加了支持的图片`);
        }
        void this.addImageFiles(images);
    }

    /** Inject the command list (getAgentCommands) for inline "/" suggestions. */
    setCommands(commands: AgentCommand[]): void {
        this.slashCommands = commands;
        // A popup may already be pending (user typed "/" before the load
        // resolved); re-evaluate so it appears without another keystroke.
        this.refreshSlashSuggest();
    }

    /** Decide open/close/refresh from the caret position. Cheap, called on every trigger point. */
    private refreshSlashSuggest(): void {
        const text = this.promptInput.value;
        const caret = this.promptInput.selectionStart ?? text.length;
        const trigger = findSlashTrigger(text, caret);
        if (!trigger) {
            this.closeSlashPopup();
            return;
        }
        if (this.slashCommands.length === 0) {
            // First "/" of the session: ask the host for the list (lazy, so
            // no agent spawn happens just because the panel opened). Until
            // it arrives there is simply no popup — never an error.
            this.closeSlashPopup();
            this.onNeedSlashCommands();
            return;
        }
        if (this.slashDismissedKey === `${trigger.start}:${caret}:${trigger.query}`) {
            return; // user Esc'd this exact token — stay closed
        }
        const current = this.slashTrigger;
        if (this.slashPopup.isOpen() && current
            && current.start === trigger.start && current.end === trigger.end
            && current.query === trigger.query) {
            return; // unchanged state — keep selection (arrows moved it)
        }
        const items = filterCommands(this.slashCommands, trigger.query);
        if (items.length === 0) {
            this.slashPopup.hide();
            this.slashTrigger = null;
            return;
        }
        this.slashTrigger = trigger;
        this.slashPopup.show(items, this.promptInput.getBoundingClientRect());
    }

    /** Replace the trigger token with "/<name> " and park the caret after the space. */
    private acceptSlashCommand(command: AgentCommand): void {
        const trigger = this.slashTrigger;
        if (!trigger) {
            this.closeSlashPopup();
            return;
        }
        const text = this.promptInput.value;
        const caret = this.promptInput.selectionStart ?? text.length;
        const result = applyCommand(text, caret, trigger, command.name);
        this.promptInput.value = result.text;
        this.promptInput.focus();
        this.promptInput.setSelectionRange(result.caret, result.caret);
        this.slashDismissedKey = null;
        this.closeSlashPopup();
    }

    private closeSlashPopup(): void {
        this.slashPopup.hide();
        this.slashTrigger = null;
        this.slashDismissedKey = null;
    }

    /** Release the body-level popup element (view teardown). */
    destroy(): void {
        this.slashPopup.destroy();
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
        // Programmatic rewrites (send-clear, prefill, example click) bypass
        // 'input' — drop any stale popup.
        this.closeSlashPopup();
    }

    // ------------------------------------------------------------------
    // Pasted images (memory only — never a vault file, never a temp path)
    // ------------------------------------------------------------------

    /** Images attached to the NEXT message (copy: callers may re-send them). */
    getImages(): ImageAttachment[] {
        return this.images.slice();
    }

    hasImages(): boolean {
        return this.images.length > 0;
    }

    /**
     * Admit attachments through the shared gate (mime / 25MB / 4 images),
     * report every rejection as a Notice, then repaint the tray. Never throws.
     */
    addImages(incoming: ImageAttachment[]): void {
        const result = clampImageAttachments(this.images, incoming);
        const had = this.images.length;
        this.images = result.images;
        if (this.images.length !== had) this.renderImagePreviews();
        this.reportImageRejects(result.rejected);
    }

    clearImages(): void {
        this.images = [];
        this.renderImagePreviews();
    }

    /** Read pasted clipboard files into base64 attachments. */
    private async addImageFiles(files: ClipboardFileLike[]): Promise<void> {
        const attachments: ImageAttachment[] = [];
        let readFailures = 0;
        for (const file of files) {
            const mimeType = normalizeImageMime(file.type);
            if (!isSupportedImageMime(mimeType)) continue;
            // Oversize images are reported without reading their bytes.
            if (typeof file.size === 'number' && file.size > MAX_IMAGE_BYTES) {
                attachments.push({ data: '', mimeType, name: file.name, size: file.size });
                continue;
            }
            try {
                const buffer = await file.arrayBuffer();
                attachments.push({
                    data: bytesToBase64(new Uint8Array(buffer)),
                    mimeType,
                    name: file.name,
                    size: buffer.byteLength,
                });
            } catch {
                readFailures++;
            }
        }
        if (readFailures > 0) {
            new Notice(`读取剪贴板图片失败（${readFailures} 张），请重试`);
        }
        this.addImages(attachments);
    }

    /**
     * Electron fallback for paste payloads that expose no image item. Runs in
     * the same user gesture; returns null whenever the clipboard has no image
     * (then the paste event is left alone and text pastes normally).
     */
    private readElectronClipboardImage(): ImageAttachment | null {
        try {
            const requireFn = (window as any).require;
            if (typeof requireFn !== 'function') return null;
            const electron = requireFn('electron');
            const image = electron?.clipboard?.readImage?.();
            if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) return null;
            const png = image.toPNG();
            if (!png || !png.length) return null;
            const bytes = new Uint8Array(png);
            return { data: bytesToBase64(bytes), mimeType: 'image/png', name: 'screenshot.png', size: bytes.length };
        } catch {
            return null;
        }
    }

    private reportImageRejects(rejected: ImageReject[]): void {
        if (rejected.length === 0) return;
        let tooMany = 0, tooLarge = 0, badMime = 0;
        for (const r of rejected) {
            if (r.reason === 'too-many') tooMany++;
            else if (r.reason === 'too-large') tooLarge++;
            else badMime++;
        }
        if (tooMany > 0) {
            new Notice(`最多只能附 ${MAX_IMAGES_PER_MESSAGE} 张图片，多出的 ${tooMany} 张未添加`);
        }
        if (tooLarge > 0) {
            new Notice(`图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB，${tooLarge} 张未添加`);
        }
        if (badMime > 0) {
            new Notice(`不支持的图片格式（支持 png / jpeg / gif / webp / bmp），${badMime} 张未添加`);
        }
    }

    private renderImagePreviews(): void {
        this.imagePreviewsEl.empty();
        this.imagePreviewsEl.style.display = this.images.length > 0 ? 'flex' : 'none';
        this.images.forEach((image, index) => {
            const wrapper = this.imagePreviewsEl.createDiv({ cls: 'llm-image-preview-wrapper' });
            wrapper.createEl('img', {
                cls: 'llm-image-thumbnail',
                attr: {
                    src: toDataUrl(image),
                    alt: image.name || `图片 ${index + 1}`,
                },
            });
            wrapper.createDiv({
                cls: 'llm-image-label',
                text: image.name || `图片 ${index + 1}`,
            });
            const remove = wrapper.createEl('button', {
                cls: 'llm-image-delete-btn',
                text: '×',
                attr: { title: '移除这张图片' },
            });
            remove.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.images.splice(index, 1);
                this.renderImagePreviews();
            });
        });
    }

    /** Disable ＋ while a session reset is in flight (it can take minutes). */
    setNewSessionEnabled(enabled: boolean): void {
        this.newSessionBtn.disabled = !enabled;
    }

    setLoading(loading: boolean): void {
        this.loading = loading;
        this.closeSlashPopup();
        this.newSessionBtn.disabled = loading; // never reset mid-run
        if (loading) {
            this.sendButton.innerHTML = StopIcon;
            this.sendButton.setAttribute('data-tooltip', '停止当前任务');
            this.sendButton.classList.add('llm-button-processing');
            this.modeToggleEl.style.display = '';
            this.promptInput.setAttribute('placeholder', '输入指令，Enter 发送…（可粘贴/拖入截图）');
            this.renderStatus();
        } else {
            this.sendButton.innerHTML = SendIcon;
            this.sendButton.setAttribute('data-tooltip', 'Submit');
            this.sendButton.classList.remove('llm-button-processing');
            this.modeToggleEl.style.display = 'none';
            this.promptInput.setAttribute('placeholder',
                'Message SmartPi…  (Enter to send · Shift+Enter for newline · 可粘贴/拖入截图 · @note 引用 / @note:full 全文 · /命令)');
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
