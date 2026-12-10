import { ChatMessage, ExtensionUIDialogRequest, ExtensionUIDialogResponse } from '../../core/types';
import { UserIcon, ChatbotIcon } from '../../constants/icons';
import { App, Component, MarkdownRenderer, Modal, Notice } from 'obsidian';
import { mimeToExtension, splitDataUrl } from '../../core/imageInput';
import { hasPeleRenderer } from '../../utils/mermaidTrust';
import { mermaidFallbackOutline, normalizeMermaidCode } from '../../briefer/core';
import type { BrieferCardRenderModel } from '../../briefer/core';

/**
 * No host-side "type your own answer" sentinel on select cards: the RPC dialog
 * contract sends the plain option list to the extension, and a value outside
 * that list is indistinguishable from a dismissal (rpiv's walker cancels the
 * whole questionnaire on it). Extensions that want free text append their own
 * "Type something." option and follow up with an input dialog.
 */

/**
 * What ChatHistory needs from its owning view to use Obsidian's markdown
 * renderer: the app instance and a Component (LLMView — an ItemView — is
 * both) that scopes the rendered elements' lifecycle.
 */
export type MarkdownHost = Component & { app: App };

export class ChatHistory {
    public container: HTMLElement;
    private messages: ChatMessage[] = [];
    private lastScrollTime = 0;
    private scrollThrottleMs = 100; // Max 10 scrolls per second
    private pendingScroll = false;
    /** Extension widgets by key (ctx.ui.setWidget) - one card per key. */
    private extWidgets = new Map<string, HTMLElement>();
    /** Inline Briefer cards keyed by the assistant message id they follow. */
    private brieferCards = new Map<string, HTMLElement>();
    private brieferRenderTokens = new Map<string, number>();
    /** Called on a chip click (LLMView filters stale/read-only + fills). */
    public onBrieferChipClick: ((model: BrieferCardRenderModel, index: number) => void) | null = null;
    /** Called when the user expands/collapses a card (LLMView re-renders). */
    public onBrieferToggle: ((messageId: string) => void) | null = null;
    /** Session output bar expansion (view state; never persisted). */
    private sessionArtifactsExpanded = false;
    /** Smart follow-scrolling (ChatGPT/Claude convention): auto-follow only
     * while the user is at/near the bottom; scrolling up pauses following
     * until the jump-to-latest button (or a new user message) resumes it. */
    private followScroll = true;
    private static readonly NEAR_BOTTOM_PX = 80;
    private jumpButton: HTMLElement | null = null;
    private emptyStateEl: HTMLElement | null = null;
    /** Called when an empty-state example chip is clicked (LLMView fills the input). */
    public onExampleClick: ((prompt: string) => void) | null = null;
    /** Called when a retry/regenerate button is clicked (LLMView resends the prompt). */
    public onRetry: ((prompt: string) => void) | null = null;
    /** Throttled progressive-markdown timers per live run card (verbose mode). */
    private progressiveTimers = new Map<HTMLElement, number>();
    private lastProgressiveRender = new Map<HTMLElement, number>();
    private static readonly PROGRESSIVE_THROTTLE_MS = 700;

    constructor(container: HTMLElement, private host: MarkdownHost) {
        this.container = container;
        this.container.addClass('llm-chat-history');
        this.container.addEventListener('scroll', () => this.onScroll());
        // Note: workflow save button styles live in styles.css (llm-workflow-save-button)
    }

    /** Distance from the bottom of the scrollable area, in px. */
    private distanceFromBottom(): number {
        return this.container.scrollHeight - this.container.scrollTop - this.container.clientHeight;
    }

    private isNearBottom(): boolean {
        return this.distanceFromBottom() <= ChatHistory.NEAR_BOTTOM_PX;
    }

    private onScroll(): void {
        if (this.isNearBottom()) {
            this.followScroll = true;
            this.updateJumpButton();
        } else if (this.followScroll) {
            // Only leaving the bottom zone flips following off - deep
            // history reads never trigger auto-scroll again on their own.
            this.followScroll = false;
            this.updateJumpButton();
        }
    }

    private updateJumpButton(): void {
        if (this.followScroll) {
            this.jumpButton?.removeClass('is-visible');
        } else {
            this.ensureJumpButton().addClass('is-visible');
        }
    }

    private ensureJumpButton(): HTMLElement {
        if (this.jumpButton) return this.jumpButton;
        // Anchor to the non-scrolling wrapper (LLMView wraps the history in
        // .llm-chat-history-wrap) so the button stays pinned while content
        // scrolls under it.
        const host = this.container.parentElement ?? this.container;
        const btn = host.createEl('button', {
            cls: 'llm-jump-to-latest',
            attr: { 'aria-label': '回到最新' },
        });
        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>`;
        btn.addEventListener('click', () => {
            this.followScroll = true;
            this.scrollToBottom();
            this.updateJumpButton();
        });
        this.jumpButton = btn;
        return btn;
    }

    /**
     * Empty state (new conversation, no messages): brand mark + example
     * prompts as click-to-fill chips - the standard onboarding pattern.
     */
    public showEmptyState(): void {
        if (this.messages.length > 0 || this.emptyStateEl) return;
        const el = this.container.createDiv({ cls: 'llm-empty-state' });
        el.createDiv({ cls: 'llm-empty-state-title', text: '开始一段对话' });
        el.createDiv({
            cls: 'llm-empty-state-sub',
            text: '与 SmartPi 讨论笔记、检索 vault，或让它帮你写作。',
        });
        const examples = el.createDiv({ cls: 'llm-empty-state-examples' });
        [
            '帮我检索 vault 里关于「系统设计」的笔记并总结',
            '把这篇笔记整理成结构化大纲',
            '根据我的读书笔记写一段评论性文字',
        ].forEach((prompt) => {
            const chip = examples.createEl('button', {
                cls: 'llm-empty-state-chip',
                text: prompt,
            });
            chip.addEventListener('click', () => this.onExampleClick?.(prompt));
        });
        this.emptyStateEl = el;
    }

    public hideEmptyState(): void {
        this.emptyStateEl?.remove();
        this.emptyStateEl = null;
    }

    addMessage(message: ChatMessage) {
        this.messages.push(message);
        this.hideEmptyState();
        this.renderMessage(message);
        // The user just acted (typed/sent) - resume following so their own
        // message and the reply that follows are immediately visible.
        if (message.type === 'user') this.followScroll = true;
        this.scrollToBottom();
    }

    /**
     * Subtle divider marking the boundary between a restored-from-disk tail
     * and anything sent after. Keeps the "where was I" replay honest about
     * what it is (a read-only echo), without shouting.
     */
    addRestoredDivider(sessionFile: string): void {
        const el = this.container.createDiv({ cls: 'llm-restored-divider' });
        const name = sessionFile.split('/').pop()?.replace(/\.jsonl$/, '') ?? '';
        el.setText(`— 接上次的对话（${name.slice(0, 10)}…）—`);
    }

    /**
     * Render an inline interaction card (question/confirm/input/editor) in the chat flow.
     * Unlike a modal, the card lives inside the conversation so the user sees the
     * surrounding context — Claude Code style. Resolves to an ExtensionUIDialogResponse
     * when the user answers/dismisses; callback `onResolve` marks the card resolved.
     */
    public addInteractionCard(
        request: ExtensionUIDialogRequest,
        onResolve?: (response: ExtensionUIDialogResponse) => void
    ): { element: HTMLElement; promise: Promise<ExtensionUIDialogResponse> } {
        const methodLabel: Record<string, string> = {
            select: 'Select',
            confirm: 'Requesting confirmation',
            input: 'Input needed',
            editor: 'Editor needed',
        };

        const card = this.container.createDiv({
            cls: 'llm-chat-message llm-chat-assistant-message llm-interaction-card',
        });

        let resolvePromise: (r: ExtensionUIDialogResponse) => void;
        const promise = new Promise<ExtensionUIDialogResponse>((resolve) => { resolvePromise = resolve; });

        let finished = false;
        const finish = (response: ExtensionUIDialogResponse) => {
            if (finished) return;
            finished = true;
            card.removeClass('llm-interaction-pending');
            card.addClass('llm-interaction-done');
            card.setAttribute('data-answer', this.formatAnswer(request.method, response));
            onResolve?.(response);
            resolvePromise(response);
        };

        const inner = card.createDiv({ cls: 'llm-interaction-header' });
        inner.createEl('span', { text: (methodLabel[request.method] || 'Request') + ' — answering on this card', cls: 'llm-interaction-label' });

        if (request.title) {
            card.createEl('div', { text: request.title, cls: 'llm-interaction-title' });
        }
        if ((request.method === 'confirm' || request.method === 'notify') && request.message) {
            card.createEl('div', { text: request.message, cls: 'llm-interaction-message' });
        }

        const controlsEl = card.createDiv({ cls: 'llm-interaction-controls' });

        // --- Select: option buttons (plain list - see note above the removed
        // free-text sentinel; extensions own the "Type something" escape) ---
        if (request.method === 'select') {
            const options = [...(request.options || [])];
            options.forEach((option) => {
                const btn = controlsEl.createEl('button', {
                    text: option,
                    cls: 'llm-interaction-option',
                });
                btn.addEventListener('click', () => {
                    finish({ value: option });
                });
            });
        }

        // --- Confirm method: Yes / No / Cancel ---
        if (request.method === 'confirm') {
            const yesBtn = controlsEl.createEl('button', { text: 'Yes', cls: 'llm-interaction-option mod-cta' });
            yesBtn.addEventListener('click', () => finish({ confirmed: true }));
            const noBtn = controlsEl.createEl('button', { text: 'No', cls: 'llm-interaction-option' });
            noBtn.addEventListener('click', () => finish({ confirmed: false }));
        }

        // --- Input / Editor methods: single-line / multi-line text field ---
        if (request.method === 'input' || request.method === 'editor') {
            const multiline = request.method === 'editor';
            const inputEl = controlsEl.createEl(multiline ? 'textarea' : 'input', {
                cls: 'llm-interaction-input',
                attr: {
                    placeholder: request.placeholder || (multiline ? 'Enter text...' : 'Type your answer…'),
                },
            });
            if (request.prefill) (inputEl as HTMLInputElement).value = request.prefill;
            if (multiline) (inputEl as HTMLTextAreaElement).rows = 4;

            const submitBtn = controlsEl.createEl('button', { text: 'Submit', cls: 'llm-interaction-btn mod-cta' });
            const submit = () => finish({ value: (inputEl as HTMLInputElement).value || '' });
            submitBtn.addEventListener('click', submit);
            (inputEl as HTMLInputElement).addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !multiline) {
                    e.preventDefault();
                    submit();
                }
            });
        }

        // --- Dismiss / cancel ---
        const dismissBtn = controlsEl.createEl('button', { text: 'Dismiss', cls: 'llm-interaction-dismiss' });
        dismissBtn.addEventListener('click', () => finish({ cancelled: true }));

        card.addClass('llm-interaction-pending');
        this.scrollToBottom();
        return { element: card, promise };
    }

    private formatAnswer(method: string, response: ExtensionUIDialogResponse): string {
        if (response.value !== undefined) return response.value;
        if (response.confirmed !== undefined) return response.confirmed ? 'Yes' : 'No';
        return 'Dismissed';
    }

    /**
     * Add message to history without rendering (for workflow detection purposes)
     */
    addMessageSilent(message: ChatMessage) {
        this.messages.push(message);
    }

    private renderMessage(message: ChatMessage) {
        this.hideEmptyState();
        // Only apply progress styling to actual progress messages, not regular assistant messages
        const isAssistant = message.type === 'assistant';
        const messageClasses = isAssistant
            ? 'llm-chat-message llm-chat-assistant-message'
            : `llm-chat-message llm-chat-${message.type}-message`;

        const messageEl = this.container.createDiv({
            cls: messageClasses
        });

        const icon = message.type === 'user' ? UserIcon : ChatbotIcon;

        // Use regular chat text styling for standard messages
        const textClass = 'llm-chat-text';

        messageEl.innerHTML = `
            <div class="llm-chat-content">
                <div class="llm-chat-icon">${icon}</div>
                <div class="${textClass}"></div>
            </div>
        `;
        const textEl = messageEl.querySelector(`.${textClass}`) as HTMLElement;
        if (isAssistant) {
            // Assistant content is markdown → Obsidian's own renderer (code
            // blocks, lists, tables, links, theme typography all inherited).
            void this.renderMarkdownInto(textEl, message.content);
        } else {
            // User content renders verbatim — textContent, never HTML.
            textEl.textContent = message.content;
        }

        // Add validation indicator if validation was applied
        if (message.type === 'assistant' && message.validationApplied) {
            this.addValidationIndicator(messageEl, message);
        }

        // Add images if present
        if (message.images && message.images.length > 0) {
            this.addImagesToMessage(messageEl, message.images);
        }

        // Add action buttons
        this.addMessageActions(messageEl, message);
    }

    /**
     * Images are stored as data URLs since 2026-11-21 (pasted screenshots
     * keep their real mime: png stays png). Rows written before that hold
     * bare base64, which was always JPEG — the fallback keeps them working.
     */
    private imageSrc(image: string): string {
        return image.indexOf('data:') === 0 ? image : `data:image/jpeg;base64,${image}`;
    }

    private addImagesToMessage(messageEl: HTMLElement, images: string[]) {
        const chatContent = messageEl.querySelector('.llm-chat-content');
        if (!chatContent) return;

        const imagesContainer = chatContent.createDiv({ cls: 'llm-chat-images' });

        images.forEach((rawImage, index) => {
            const src = this.imageSrc(rawImage);
            const imageContainer = imagesContainer.createDiv({ cls: 'llm-chat-image-container' });

            // Create image element
            const img = imageContainer.createEl('img', {
                cls: 'llm-chat-image',
                attr: {
                    src,
                    alt: `Image ${index + 1}`,
                    loading: 'lazy'
                }
            });

            // Add click handler for full-size view
            img.onclick = () => this.showImageModal(src, index + 1);
            
            // Add image actions
            const imageActions = imageContainer.createDiv({ cls: 'llm-image-actions' });
            
            // Download button
            const downloadButton = imageActions.createEl('button', { 
                cls: 'llm-image-action',
                attr: { title: 'Download image' }
            });
            downloadButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
            downloadButton.onclick = (e) => {
                e.stopPropagation();
                this.downloadImage(src, index + 1);
            };
            
            // Copy button
            const copyImageButton = imageActions.createEl('button', { 
                cls: 'llm-image-action',
                attr: { title: 'Copy image to clipboard' }
            });
            copyImageButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2 2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
            copyImageButton.onclick = (e) => {
                e.stopPropagation();
                this.copyImageToClipboard(src, copyImageButton);
            };
        });
    }

    private showImageModal(src: string, imageNumber: number) {
        // Create modal overlay
        const modal = document.body.createDiv({ cls: 'llm-image-modal' });
        
        // Modal content
        const modalContent = modal.createDiv({ cls: 'llm-image-modal-content' });
        
        // Close button
        const closeButton = modalContent.createEl('button', { 
            cls: 'llm-image-modal-close',
            text: '×'
        });
        closeButton.onclick = () => modal.remove();
        
        // Image
        const img = modalContent.createEl('img', {
            cls: 'llm-image-modal-img',
            attr: {
                src,
                alt: `Image ${imageNumber}`
            }
        });
        
        // Close on backdrop click
        modal.onclick = (e) => {
            if (e.target === modal) {
                modal.remove();
            }
        };
        
        // Close on escape key
        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                modal.remove();
                document.removeEventListener('keydown', handleEscape);
            }
        };
        document.addEventListener('keydown', handleEscape);
    }

    private downloadImage(src: string, imageNumber: number) {
        try {
            // The data URL is the source of truth for BOTH bytes and mime
            // (pasted PNGs used to be labelled jpeg — and downloaded as .jpg).
            const parsed = splitDataUrl(src);
            const mime = parsed ? parsed.mimeType : 'image/jpeg';
            const payload = parsed ? parsed.data : src;
            const byteCharacters = atob(payload);
            const byteNumbers = new Array(byteCharacters.length);
            for (let i = 0; i < byteCharacters.length; i++) {
                byteNumbers[i] = byteCharacters.charCodeAt(i);
            }
            const byteArray = new Uint8Array(byteNumbers);
            const blob = new Blob([byteArray], { type: mime });

            // Create download link
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `smartpi-image-${imageNumber}-${Date.now()}.${mimeToExtension(mime)}`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } catch (error) {
            console.error('Failed to download image:', error);
        }
    }

    private async copyImageToClipboard(src: string, button: HTMLElement) {
        try {
            const parsed = splitDataUrl(src);
            const mime = parsed ? parsed.mimeType : 'image/jpeg';
            const payload = parsed ? parsed.data : src;
            const byteCharacters = atob(payload);
            const byteNumbers = new Array(byteCharacters.length);
            for (let i = 0; i < byteCharacters.length; i++) {
                byteNumbers[i] = byteCharacters.charCodeAt(i);
            }
            const byteArray = new Uint8Array(byteNumbers);
            const blob = new Blob([byteArray], { type: mime });

            // Copy to clipboard under its real mime type.
            await navigator.clipboard.write([
                new ClipboardItem({ [mime]: blob })
            ]);

            button.classList.add('copied');
            setTimeout(() => button.classList.remove('copied'), 1000);
            new Notice('Image copied to clipboard');
        } catch (error) {
            console.error('Failed to copy image to clipboard:', error);
            // Fallback: copy as data URL
            try {
                await navigator.clipboard.writeText(src);
                button.classList.add('copied');
                setTimeout(() => button.classList.remove('copied'), 1000);
                new Notice('Image copied to clipboard');
            } catch (fallbackError) {
                console.error('Failed to copy image data URL:', fallbackError);
                new Notice('Failed to copy image to clipboard');
            }
        }
    }

    private addMessageActions(messageEl: HTMLElement, message: ChatMessage) {
        const actionContainer = messageEl.createDiv({ cls: 'llm-message-actions' });

        // Copy button
        const copyButton = actionContainer.createEl('button', { cls: 'llm-block-action' });
        copyButton.setAttribute('title', '复制到剪贴板');
        copyButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
        copyButton.onclick = () => this.copyToClipboard(message.content, copyButton);

        if (message.type === 'assistant') {
            // Insert at cursor
            const insertButton = actionContainer.createEl('button', { cls: 'llm-block-action' });
            insertButton.setAttribute('title', '插入到光标位置');
            insertButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
              <polyline points="8 12 12 12 16 12"></polyline>
            </svg>`;
            insertButton.onclick = () => this.triggerAction('insert', message.content, insertButton);

            // Prepend to note (top)
            const prependButton = actionContainer.createEl('button', { cls: 'llm-block-action' });
            prependButton.setAttribute('title', '插入到笔记顶部');
            prependButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
              <polyline points="12 12 12 6"></polyline>
              <polyline points="8 8 12 4 16 8"></polyline>
            </svg>`;
            prependButton.onclick = () => this.triggerAction('prepend', message.content, prependButton);

            // Append to note (end)
            const appendButton = actionContainer.createEl('button', { cls: 'llm-block-action' });
            appendButton.setAttribute('title', '插入到笔记结尾');
            appendButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
              <polyline points="12 12 12 18"></polyline>
              <polyline points="8 16 12 20 16 16"></polyline>
            </svg>`;
            appendButton.onclick = () => this.triggerAction('append', message.content, appendButton);
        }
    }

    private addValidationIndicator(messageEl: HTMLElement, message: ChatMessage) {
        const chatContent = messageEl.querySelector('.llm-chat-content');
        if (!chatContent || !message.validationResult) return;

        const validationContainer = chatContent.createDiv({ cls: 'llm-validation-indicator' });
        
        const result = message.validationResult;
        const fixedBlocks = result.codeBlocks?.filter(b => b.was_fixed) || [];
        
        if (result.hadErrors && fixedBlocks.length > 0) {
            // Code was fixed
            validationContainer.innerHTML = `
                <div class="llm-validation-badge llm-validation-fixed" title="Code validation applied - ${fixedBlocks.length} code block(s) fixed">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M9 12l2 2 4-4"/>
                        <circle cx="12" cy="12" r="10"/>
                    </svg>
                    <span>Code Fixed</span>
                </div>
            `;
        } else if (result.hadErrors === false) {
            // Code was validated but no errors
            validationContainer.innerHTML = `
                <div class="llm-validation-badge llm-validation-ok" title="Code validation passed - no errors detected">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M20 6L9 17l-5-5"/>
                    </svg>
                    <span>Validated</span>
                </div>
            `;
        } else {
            // Validation was applied but status unclear
            validationContainer.innerHTML = `
                <div class="llm-validation-badge llm-validation-applied" title="Code validation was applied">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="12" cy="12" r="3"/>
                        <path d="M12 1v6m0 6v6m11-7h-6m-6 0H1"/>
                    </svg>
                    <span>Validated</span>
                </div>
            `;
        }

        // Add detailed tooltip on hover showing validation stats
        if (result.validationTime) {
            const badge = validationContainer.querySelector('.llm-validation-badge');
            if (badge) {
                const originalTitle = badge.getAttribute('title') || '';
                const detailedTitle = `${originalTitle} (${result.validationTime}ms)`;
                badge.setAttribute('title', detailedTitle);
            }
        }
    }

    private copyToClipboard(content: string, button: HTMLElement) {
        navigator.clipboard.writeText(content).then(() => {
            button.classList.add('copied');
            setTimeout(() => button.classList.remove('copied'), 1000);
            new Notice('Copied to clipboard');
        }).catch(() => {
            new Notice('Failed to copy to clipboard');
        });
    }

    private triggerAction(action: string, content: string, button: HTMLElement) {
        // Dispatch custom event that the parent view can listen to
        const event = new CustomEvent('llm-action', {
            detail: { action, content }
        });
        this.container.dispatchEvent(event);

        button.classList.add('copied');
        setTimeout(() => button.classList.remove('copied'), 1000);
    }

    /** Scroll to bottom only while the user is following the latest content. */
    private scrollToBottom() {
        if (!this.followScroll) return;
        this.container.scrollTop = this.container.scrollHeight;
    }

    private throttledScrollToBottom(): void {
        if (!this.followScroll) return;
        const now = Date.now();

        if (now - this.lastScrollTime >= this.scrollThrottleMs) {
            // Enough time passed, scroll immediately
            this.scrollToBottom();
            this.lastScrollTime = now;
            this.pendingScroll = false;
        } else if (!this.pendingScroll) {
            // Schedule final scroll to ensure completion
            this.pendingScroll = true;
            const delay = this.scrollThrottleMs - (now - this.lastScrollTime);
            setTimeout(() => {
                this.scrollToBottom();
                this.lastScrollTime = Date.now();
                this.pendingScroll = false;
            }, delay);
        }
        // else: scroll already scheduled, skip
    }


    /**
     * Create a progress message for real-time updates.
     * Each run mode gets a labeled card: Agent / Council / Assistant (chat thinking).
     */
    addProgressMessage(initialContent: string, mode: 'agent' | 'council' | 'chat' = 'agent', messageId?: string): HTMLElement {
        const classes = mode === 'council'
            ? 'llm-chat-message llm-chat-assistant-message llm-progress-message llm-council-progress'
            : 'llm-chat-message llm-chat-assistant-message llm-progress-message';

        const messageEl = this.container.createDiv({
            cls: classes
        });
        if (messageId) messageEl.dataset.messageId = messageId;

        const icon = ChatbotIcon;
        const modeLabel = mode === 'council' ? 'Council' : 'Agent';

        // Store initial raw content for streaming accumulation. Initial text
        // shows verbatim; markdown rendering is deferred until finalization.
        messageEl.dataset.rawContent = initialContent;

        // Run cards (agent/council) get a labeled header; chat streaming is a
        // lightweight thinking state — card + beam + caret only, no badge.
        const headerHtml = mode === 'chat' ? '' : `
            <div class="llm-progress-header">
                <span class="llm-progress-badge">${modeLabel}</span>
            </div>`;

        // Header + same body structure as renderMessage for consistency
        messageEl.innerHTML = `
            ${headerHtml}
            <div class="llm-chat-content">
                <div class="llm-chat-icon">${icon}</div>
                <div class="llm-chat-text llm-progress-text"></div>
            </div>
        `;
        // Initial text verbatim (no HTML interpretation); markdown rendering
        // is deferred to finalization.
        const textEl = messageEl.querySelector('.llm-progress-text') as HTMLElement;
        if (initialContent) {
            textEl.textContent = initialContent;
        }

        this.scrollToBottom();
        return messageEl;
    }

    /**
     * Append content to existing progress message.
     * Verbose mode renders markdown progressively (throttled): raw text shows
     * instantly for liveness, then a scheduled pass replaces it with rendered
     * markdown (tool entries preserved on top). Concise mode never calls this
     * (status line only) — see updateRunStatus.
     */
    appendToProgressMessage(messageEl: HTMLElement, content: string): void {
        const textEl = messageEl.querySelector('.llm-progress-text');
        if (!textEl) return;
        // Store raw markdown for final + progressive rendering
        const existingRawContent = messageEl.dataset.rawContent || '';
        const newRawContent = existingRawContent + content;
        messageEl.dataset.rawContent = newRawContent;

        if (messageEl.dataset.mdMode === '1') {
            // Already switched to rendered body: just accumulate + reschedule.
            this.scheduleProgressiveRender(messageEl);
        } else {
            // First bytes: raw text node for instant liveness, then schedule
            // the switch to rendered markdown.
            const textNode = document.createTextNode(content);
            textEl.appendChild(textNode);

            // Force a repaint to ensure visibility
            messageEl.style.display = 'block';
            messageEl.offsetHeight; // Trigger reflow
            this.scheduleProgressiveRender(messageEl);
        }
        this.throttledScrollToBottom();
    }

    /**
     * Schedule a throttled progressive-markdown pass for a live run card.
     * At most one pending timer per card; skips detached/finalized cards and
     * overlapping renders (the next chunk reschedules).
     */
    private scheduleProgressiveRender(messageEl: HTMLElement): void {
        if (!messageEl.isConnected) return;
        if (!messageEl.hasClass('llm-progress-message')) return;
        if (this.progressiveTimers.has(messageEl)) return;
        const now = Date.now();
        const last = this.lastProgressiveRender.get(messageEl) ?? 0;
        const wait = now - last >= ChatHistory.PROGRESSIVE_THROTTLE_MS ? 150 : ChatHistory.PROGRESSIVE_THROTTLE_MS;
        const timer = window.setTimeout(() => {
            this.progressiveTimers.delete(messageEl);
            void this.renderProgressiveMarkdown(messageEl);
        }, wait);
        this.progressiveTimers.set(messageEl, timer);
    }

    /**
     * One progressive pass: tools stay on top, raw markdown renders below.
     * Reuses the finalize layout so the live card converges on the final card.
     */
    private async renderProgressiveMarkdown(messageEl: HTMLElement): Promise<void> {
        if (!messageEl.isConnected) return;
        if (!messageEl.hasClass('llm-progress-message')) return;
        if (messageEl.dataset.rendering === '1') {
            // Overlap: drop this pass; the next scheduled chunk re-renders.
            return;
        }
        const raw = messageEl.dataset.rawContent || '';
        if (!raw.trim()) return;
        const textEl = messageEl.querySelector('.llm-progress-text') as HTMLElement | null;
        if (!textEl) return;
        messageEl.dataset.rendering = '1';
        try {
            const toolEls = Array.from(textEl.querySelectorAll(':scope > .llm-tool-entry')) as HTMLElement[];
            for (const t of toolEls) t.detach();
            // Same park-and-restore as finalizeRunCard: textEl.empty() must
            // not eat the live output list mid-run.
            const artifactEl = textEl.querySelector(':scope > .llm-run-artifacts') as HTMLElement | null;
            if (artifactEl) artifactEl.detach();
            textEl.empty();
            for (const t of toolEls) textEl.appendChild(t);
            const bodyEl = textEl.createDiv({ cls: 'llm-stream-body' });
            messageEl.dataset.mdMode = '1';
            await this.renderMarkdownInto(bodyEl, raw);
            // A vault event may have rebuilt the list during the await —
            // restore the parked copy only if nothing newer took its place.
            if (artifactEl && !textEl.querySelector(':scope > .llm-run-artifacts')) {
                textEl.appendChild(artifactEl);
            }
            this.lastProgressiveRender.set(messageEl, Date.now());
        } finally {
            delete messageEl.dataset.rendering;
        }
        this.throttledScrollToBottom();
    }

    /**
     * Append a tool-execution entry to an in-progress streaming message.
     * Renders as a collapsible line showing tool name + result, so the user
     * sees what the agent is doing while it works.
     */
    appendToolCall(messageEl: HTMLElement, toolName: string, isError: boolean, result?: string): void {
        const textEl = messageEl.querySelector('.llm-progress-text');
        if (!textEl) return;
        this.makeToolEntry(textEl as HTMLElement, toolName, isError, result);
        this.throttledScrollToBottom();
    }

    /** One tool-trace line (shared by live run cards and replayed turns). */
    private makeToolEntry(parent: HTMLElement, toolName: string, isError: boolean, result?: string): HTMLElement {
        const entry = parent.createDiv({ cls: 'llm-tool-entry' + (isError ? ' llm-tool-error' : '') });
        const icon = isError ? '✗' : '✓';
        const summary = result ? result.substring(0, 120) + (result.length > 120 ? '...' : '') : '';
        entry.innerHTML = `<span class="llm-tool-icon">${icon}</span><span class="llm-tool-name">${this.escapeHtml(toolName)}</span>` +
            (summary ? `<span class="llm-tool-result">${this.escapeHtml(summary)}</span>` : '');
        return entry;
    }

    /**
     * Render a replayed (read-only) assistant turn from a session jsonl:
     * tool-trace lines above the markdown-rendered reply, mirroring the live
     * run-card layout — plus the same copy/insert action buttons a live
     * message gets, so replayed results are as usable as fresh ones. The
     * turn is recorded silently (addMessageSilent) by the caller when
     * transcript export should include it.
     */
    public addReplayedAssistantTurn(text: string, tools: string[], timestamp: Date, messageId?: string): HTMLElement {
        this.hideEmptyState();
        const messageEl = this.container.createDiv({
            cls: 'llm-chat-message llm-chat-assistant-message'
        });
        // Durable session message id — the anchor Briefer cards use after a
        // reload/switch (probe-inline-anchor.md).
        if (messageId) messageEl.dataset.messageId = messageId;
        messageEl.innerHTML = `
            <div class="llm-chat-content">
                <div class="llm-chat-icon">${ChatbotIcon}</div>
                <div class="llm-chat-text"></div>
            </div>
        `;
        const textEl = messageEl.querySelector('.llm-chat-text') as HTMLElement;
        for (const tool of tools) {
            this.makeToolEntry(textEl, tool, false);
        }
        if (text) {
            const bodyEl = textEl.createDiv();
            void this.renderMarkdownInto(bodyEl, text);
            this.addActionButtonsToMessage(messageEl, text);
        } else if (tools.length > 0) {
            const note = textEl.createDiv({ cls: 'llm-replayed-tools-only' });
            note.setText('（此轮只有工具调用，无文字回复）');
        }
        this.scrollToBottom();
        return messageEl;
    }

    private escapeHtml(s: string): string {
        return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    /**
     * Add hierarchical action buttons with embedded final result section
     */
    addProgressMessageActions(messageEl: HTMLElement, finalResult: string, images?: string[], onWorkflowSave?: (completeResponse: string) => Promise<void>): void {
        const textEl = messageEl.querySelector('.llm-progress-text') as HTMLElement;
        
        if (!textEl) return;
        
        // Create embedded final result section within the progress text
        const finalResultSection = textEl.createDiv({ cls: 'llm-final-result-section' });
        finalResultSection.createDiv({ cls: 'llm-final-result-header', text: 'Final Result' });
        const finalResultContent = finalResultSection.createDiv({ cls: 'llm-final-result-content' });
        void this.renderMarkdownInto(finalResultContent, finalResult);
        
        // Add images if present
        if (images && images.length > 0) {
            this.addImagesToProgressMessage(finalResultSection, images);
        }
        
        // Add action buttons under final result section - no workflow button here (just for final output)
        const finalResultActions = finalResultSection.createDiv({ cls: 'llm-message-actions' });
        this.createStandardActionButtons(finalResultActions, finalResult, 'final result');
        
        // Add action buttons under complete response (entire message) - workflow button goes here to capture full process
        // Same footer treatment as council: divider + uppercase section label
        const completeResponseActions = messageEl.createDiv({
            cls: 'llm-message-actions llm-complete-response-actions',
            attr: { 'data-label': 'Complete response' }
        });
        const completeResponse = this.formatCompleteResponse(textEl.textContent || '');
        this.createStandardActionButtonsWithWorkflow(completeResponseActions, completeResponse, 'complete response', onWorkflowSave);

        // Mark as complete (stops running animations: beam, badge pulse, caret)
        messageEl.classList.add('llm-progress-complete');
    }

    /**
     * Add hierarchical action buttons for council debate
     * Two levels: final answer buttons + complete debate buttons
     */
    addCouncilMessageActions(
        messageEl: HTMLElement,
        finalAnswer: string,
        completeDebate: string
    ): void {
        const textEl = messageEl.querySelector('.llm-progress-text') as HTMLElement;
        if (!textEl) return;

        // SECTION 1: Final Answer Section (embedded, similar to agent mode)
        const finalResultSection = textEl.createDiv({ cls: 'llm-final-result-section' });
        finalResultSection.createDiv({ cls: 'llm-final-result-header', text: 'Final Synthesized Answer' });
        const finalResultContent = finalResultSection.createDiv({ cls: 'llm-final-result-content' });
        void this.renderMarkdownInto(finalResultContent, finalAnswer);

        // Action buttons for final answer only
        const finalResultActions = finalResultSection.createDiv({ cls: 'llm-message-actions' });
        this.createStandardActionButtons(
            finalResultActions,
            finalAnswer,
            'final answer'
        );

        // SECTION 2: Complete Debate Actions (entire message)
        const completeDebateActions = messageEl.createDiv({
            cls: 'llm-message-actions llm-complete-response-actions',
            attr: { 'data-label': 'Complete debate' }
        });
        this.createStandardActionButtons(
            completeDebateActions,
            completeDebate,
            'complete debate'
        );

        // Note: visual separator handled by .llm-complete-response-actions in styles.css

        // Mark as complete (stop pulsing)
        messageEl.classList.add('llm-progress-complete');
    }

    /**
     * Create standard action buttons exactly like chat mode
     */
    private createStandardActionButtons(container: HTMLElement, content: string, contentType: string): void {
        const what = contentType === 'message' ? '' : `（${contentType}）`;
        // Copy button
        const copyButton = container.createEl('button', { cls: 'llm-block-action' });
        copyButton.setAttribute('title', `复制${what}到剪贴板`);
        copyButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
        copyButton.onclick = () => this.copyToClipboard(content, copyButton);

        // Insert at cursor
        const insertButton = container.createEl('button', { cls: 'llm-block-action' });
        insertButton.setAttribute('title', `插入${what}到光标位置`);
        insertButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
          <polyline points="8 12 12 12 16 12"></polyline>
        </svg>`;
        insertButton.onclick = () => this.triggerAction('insert', content, insertButton);

        // Prepend to note (top)
        const prependButton = container.createEl('button', { cls: 'llm-block-action' });
        prependButton.setAttribute('title', `插入${what}到笔记顶部`);
        prependButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
          <polyline points="12 12 12 6"></polyline>
          <polyline points="8 8 12 4 16 8"></polyline>
        </svg>`;
        prependButton.onclick = () => this.triggerAction('prepend', content, prependButton);

        // Append to note (end)
        const appendButton = container.createEl('button', { cls: 'llm-block-action' });
        appendButton.setAttribute('title', `插入${what}到笔记结尾`);
        appendButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
          <polyline points="12 12 12 18"></polyline>
          <polyline points="8 16 12 20 16 16"></polyline>
        </svg>`;
        appendButton.onclick = () => this.triggerAction('append', content, appendButton);
    }

    /**
     * Create standard action buttons with integrated workflow save button for agent mode
     */
    private createStandardActionButtonsWithWorkflow(container: HTMLElement, content: string, contentType: string, onWorkflowSave?: (completeResponse: string) => Promise<void>): void {
        // Create standard buttons first
        this.createStandardActionButtons(container, content, contentType);

        // Add workflow save button if callback provided
        if (onWorkflowSave) {
            this.createWorkflowSaveButton(container, content, onWorkflowSave);
        }
    }

    /**
     * Add standard action buttons to a completed streaming message
     * Used for Chat mode streaming to add buttons after message completion
     * @param messageEl - The message HTML element
     * @param content - The message content for copy/insert/prepend/append actions
     */
    public addActionButtonsToMessage(messageEl: HTMLElement, content: string): void {
        // Create action button container
        const actionContainer = messageEl.createDiv({ cls: 'llm-message-actions' });

        // Reuse existing button creation logic
        this.createStandardActionButtons(actionContainer, content, 'message');
    }

    /**
     * Retry/regenerate button (failed cards + live results): resends the prompt
     * via onRetry. Text-labeled (not icon-only) so its purpose needs no tooltip
     * guessing — writing-flow failures must be one-click recoverable.
     */
    public addRetryButton(messageEl: HTMLElement, prompt: string, label = '↻ 重试',
        onRetry?: () => void): void {
        let container = messageEl.querySelector(':scope > .llm-message-actions') as HTMLElement | null;
        if (!container) container = messageEl.createDiv({ cls: 'llm-message-actions' });
        const btn = container.createEl('button', { cls: 'llm-block-action llm-retry-action', text: label });
        btn.setAttribute('title', '重新发送上一条消息');
        // Runs that carried pasted images must be retried WITH them — the
        // plain prompt is only the canned "look at the screenshot" text.
        btn.onclick = () => onRetry ? onRetry() : this.onRetry?.(prompt);
    }

    /**
     * Create integrated workflow save button
     */
    private createWorkflowSaveButton(container: HTMLElement, completeResponse: string, onSave: (completeResponse: string) => Promise<void>): void {
        const workflowButton = container.createEl('button', { 
            cls: 'llm-block-action llm-workflow-save-button' 
        });
        
        this.setWorkflowButtonState(workflowButton, 'default');
        
        workflowButton.onclick = async () => {
            if (workflowButton.hasClass('disabled')) return;
            
            try {
                this.setWorkflowButtonState(workflowButton, 'loading');
                await onSave(completeResponse);
                this.setWorkflowButtonState(workflowButton, 'success');
                
                // Auto-revert to default after 3 seconds
                setTimeout(() => {
                    this.setWorkflowButtonState(workflowButton, 'default');
                }, 3000);
                
            } catch (error) {
                console.error('Workflow save failed:', error);
                this.setWorkflowButtonState(workflowButton, 'error');
                
                // Auto-revert to default after 3 seconds
                setTimeout(() => {
                    this.setWorkflowButtonState(workflowButton, 'default');
                }, 3000);
            }
        };
    }

    /**
     * Set workflow button state with appropriate icon and tooltip
     */
    private setWorkflowButtonState(button: HTMLElement, state: 'default' | 'loading' | 'success' | 'error'): void {
        // Remove all state classes
        button.removeClass('disabled', 'loading', 'success', 'error');
        
        switch (state) {
            case 'default':
                button.setAttribute('title', 'Save workflow as reusable command\n\nConvert this complete agent workflow into a slash command that you can reuse with different parameters\n\nCaptures: reasoning + tools + steps + results\nClick to generate: /your-command');
                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                </svg>`;
                break;
                
            case 'loading':
                button.addClass('disabled', 'loading');
                button.setAttribute('title', 'Generating command...');
                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="animate-spin">
                    <path d="M21 12a9 9 0 11-6.219-8.56"/>
                </svg>`;
                break;
                
            case 'success':
                button.addClass('success');
                button.setAttribute('title', 'Command created successfully!');
                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="20 6 9 17 4 12"/>
                </svg>`;
                break;
                
            case 'error':
                button.addClass('error');
                button.setAttribute('title', 'Failed to save workflow');
                button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <circle cx="12" cy="12" r="10"/>
                    <line x1="15" y1="9" x2="9" y2="15"/>
                    <line x1="9" y1="9" x2="15" y2="15"/>
                </svg>`;
                break;
        }
    }

    /**
     * Create a single action button (retained for modularity).
     */
    private createSingleActionButton(container: HTMLElement, content: string, action: string, tooltip: string): void {
        const button = container.createEl('button', { cls: 'llm-block-action' });
        button.setAttribute('title', tooltip);
        
        const svgMap: { [key: string]: string } = {
            'copy': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
            'insert': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
            'prepend': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/></svg>',
            'append': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/></svg>'
        };
        
        button.innerHTML = svgMap[action] || '';
        button.onclick = () => {
            if (action === 'copy') {
                this.copyToClipboard(content, button);
            } else {
                this.triggerAction(action, content, button);
            }
        };
    }



    /**
     * Format complete response text for better readability
     */
    private formatCompleteResponse(rawText: string): string {
        return rawText
            // Add line breaks after sections
            .replace(/([.!?])\s*([🤔🔧✅💭📊🎯🛠️📝])/g, '$1\n\n$2')
            // Add spacing around step indicators
            .replace(/(Step \d+)/g, '\n$1')
            // Add spacing around completion indicators
            .replace(/(Task Completed Successfully)/g, '\n$1\n')
            // Clean up excessive whitespace
            .replace(/\n{3,}/g, '\n\n')
            // Trim whitespace
            .trim();
    }

    /**
     * Add images specifically to progress message sections
     */
    private addImagesToProgressMessage(container: HTMLElement, images: string[]) {
        const imagesContainer = container.createDiv({ cls: 'llm-chat-images' });
        
        images.forEach((rawImage, index) => {
            const src = this.imageSrc(rawImage);
            const imageContainer = imagesContainer.createDiv({ cls: 'llm-chat-image-container' });

            // Create image element
            const img = imageContainer.createEl('img', {
                cls: 'llm-chat-image',
                attr: {
                    src,
                    alt: `Image ${index + 1}`,
                    loading: 'lazy'
                }
            });

            // Add click handler for full-size view
            img.onclick = () => this.showImageModal(src, index + 1);
            
            // Add image actions
            const imageActions = imageContainer.createDiv({ cls: 'llm-image-actions' });
            
            // Download button
            const downloadButton = imageActions.createEl('button', { 
                cls: 'llm-image-action',
                attr: { title: 'Download image' }
            });
            downloadButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
            downloadButton.onclick = (e) => {
                e.stopPropagation();
                this.downloadImage(src, index + 1);
            };
            
            // Copy button
            const copyImageButton = imageActions.createEl('button', { 
                cls: 'llm-image-action',
                attr: { title: 'Copy image to clipboard' }
            });
            copyImageButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
            copyImageButton.onclick = (e) => {
                e.stopPropagation();
                this.copyImageToClipboard(src, copyImageButton);
            };
        });
    }

    /**
     * Render markdown into an element via Obsidian's own renderer — code
     * blocks with syntax highlighting, lists, tables, links and the user's
     * theme typography come for free (replacing the old 4-regex mini
     * renderer, which had none of those). Clears the element first; on
     * renderer failure degrades to verbatim text.
     */
    public renderMarkdownInto(el: HTMLElement, content: string): Promise<void> {
        el.empty();
        el.addClass('markdown-rendered');
        if (!content) return Promise.resolve();
        return MarkdownRenderer.render(this.host.app, content, el, '', this.host)
            .catch((e) => {
                console.error('SmartPi markdown render failed:', e);
                el.textContent = content;
            });
    }

    /**
     * Concise mode: single muted status line inside the run card, updated in
     * place ("⚙ search_vault（第 3 个工具）…" / "✍ 正在生成回复…") so a long
     * run never looks dead without flooding the chat with process output.
     * Cleared automatically at finalization (finalizeRunCard empties the
     * text element).
     */
    public updateRunStatus(messageEl: HTMLElement, text: string): void {
        const textEl = messageEl.querySelector('.llm-progress-text');
        if (!textEl) return;
        let status = textEl.querySelector('.llm-run-status-line') as HTMLElement | null;
        if (!status) {
            status = (textEl as HTMLElement).createDiv({ cls: 'llm-run-status-line' });
        }
        status.setText(text);
        this.throttledScrollToBottom();
    }

    /**
     * Live output list for the run card (deliverable C): markdown files this
     * run created/modified so far, one clickable line each (open via the
     * caller's callback — LLMView reuses openNoteInWorkspace). The transient
     * status line dies at finalization; this block is deliberately PRESERVED
     * — finalizeRunCard re-attaches it under the final text as the closing
     * evidence of what the run produced.
     */
    public updateRunArtifacts(messageEl: HTMLElement, files: string[], overflow: number, onOpen?: (path: string) => void): void {
        const textEl = messageEl.querySelector('.llm-progress-text');
        if (!textEl) return;
        const box = textEl.querySelector(':scope > .llm-run-artifacts');
        if (files.length === 0 && overflow <= 0) {
            if (box) box.detach();
            return;
        }
        this.renderArtifactBox(textEl as HTMLElement, files, overflow, '📄 本轮产出', onOpen);
        this.throttledScrollToBottom();
    }

    /**
     * Session-level output list, mounted by LLMView in the NON-scrolling strip
     * above the input (`.llm-session-artifacts-bar`, styled in styles.css).
     * Its previous home was the TOP of the history scroller —
     * correct data in an unreachable place: a replay ends at the bottom, so
     * the user had to scroll up to find it (2026-09-11 feedback).
     *
     * Collapsed by default to a one-line header (「📄 本会话产出 · N ▸」);
     * clicking the header toggles the rows, which come from the SAME
     * renderArtifactBox the run card uses (row markup exists exactly once).
     * Empty list renders NOTHING: an orphan title on every pre-feature
     * conversation is worse than silence. Expansion is view state only —
     * never persisted (same tier as the other droppable UI metadata).
     */
    public renderSessionArtifactsBar(el: HTMLElement, files: string[], onOpen?: (path: string) => void): void {
        if (files.length === 0) {
            el.empty();
            el.removeClass('is-visible');
            this.sessionArtifactsExpanded = false;
            return;
        }
        el.addClass('is-visible');
        const chevron = this.sessionArtifactsExpanded ? '▾' : '▸';
        const label = `📄 本会话产出 · ${files.length} ${chevron}`;
        const box = this.renderArtifactBox(el, files, 0, label, onOpen);
        // The title is the box's first child and survives row rebuilds, but
        // renderArtifactBox only paints it at creation — the count changes on
        // every re-render, so set it (and the toggle) here, not there.
        const title = box.firstElementChild as HTMLElement | null;
        if (title) {
            title.setText(label);
            title.setAttribute('aria-expanded', String(this.sessionArtifactsExpanded));
            title.onclick = () => {
                this.sessionArtifactsExpanded = !this.sessionArtifactsExpanded;
                this.renderSessionArtifactsBar(el, files, onOpen);
            };
        }
        box.toggleClass('is-collapsed', !this.sessionArtifactsExpanded);
    }

    /**
     * THE single artifact-box builder: find-or-create `.llm-run-artifacts`
     * under `parent` with `title`, then rebuild the clickable file rows plus
     * a "+N" overflow line. updateRunArtifacts (live run card) and
     * renderSessionArtifactsBar (session strip) share this implementation —
     * row markup exists exactly once in this file.
     */
    private renderArtifactBox(
        parent: HTMLElement,
        files: string[],
        overflow: number,
        title: string,
        onOpen?: (path: string) => void,
    ): HTMLElement {
        let box = parent.querySelector(':scope > .llm-run-artifacts') as HTMLElement | null;
        if (!box) {
            box = parent.createDiv({ cls: 'llm-run-artifacts' });
            box.createDiv({ cls: 'llm-run-artifacts-title', text: title });
        }
        // Rebuild rows on every call: keep the title (first child), detach
        // everything painted after it (event-driven, ≤cap+1 lines). setText/
        // createDiv text keeps paths out of any HTML interpretation.
        for (const el of Array.from(box.children).slice(1)) el.detach();
        for (const f of files) {
            const row = box.createDiv({ cls: 'llm-run-artifact-file', text: f });
            row.addEventListener('click', () => { if (onOpen) onOpen(f); });
        }
        if (overflow > 0) {
            box.createDiv({ cls: 'llm-run-artifacts-more', text: `+${overflow}` });
        }
        return box;
    }

    /**
     * Finalize a streaming run card: render the final reply with the
     * markdown renderer while KEEPING the tool-trace lines collected during
     * the run (they render above the final text, matching live order).
     * The run's artifact list survives too, re-attached under the prose.
     */
    public async finalizeRunCard(messageEl: HTMLElement, finalText: string): Promise<void> {
        const timer = this.progressiveTimers.get(messageEl);
        if (timer !== undefined) {
            window.clearTimeout(timer);
            this.progressiveTimers.delete(messageEl);
        }
        this.lastProgressiveRender.delete(messageEl);
        delete messageEl.dataset.mdMode;
        delete messageEl.dataset.rendering;
        messageEl.removeClass('llm-progress-message');
        const textEl = messageEl.querySelector('.llm-progress-text') as HTMLElement | null;
        if (!textEl) return;
        const toolEls = Array.from(textEl.querySelectorAll('.llm-tool-entry')) as HTMLElement[];
        for (const t of toolEls) t.detach();
        // renderMarkdownInto empties textEl; the live output list must
        // survive finalization, so park it detached until the body is in.
        const artifactEl = textEl.querySelector(':scope > .llm-run-artifacts') as HTMLElement | null;
        if (artifactEl) artifactEl.detach();
        await this.renderMarkdownInto(textEl, finalText);
        // Tool trace belongs above the final prose (tools ran before it).
        const firstChild = textEl.firstChild;
        for (const t of toolEls) {
            textEl.insertBefore(t, firstChild);
        }
        // A late vault event could have rebuilt the list during the await —
        // keep whichever copy is current, and PRESERVE it across finalization
        // (the list is the closing evidence of what this run produced; only
        // the transient status line is dropped).
        if (artifactEl && !textEl.querySelector(':scope > .llm-run-artifacts')) {
            textEl.appendChild(artifactEl);
        }
    }

    /**
     * Extension widget card (ctx.ui.setWidget → extension_ui_request).
     * Mirrors the TUI semantics for the Obsidian host:
     * - one card per widget key; a re-set with the same key replaces the
     *   card's content in place (the TUI's "常驻、被替换" widget model);
     * - an update moves the card to the end of the chat so the newest widget
     *   state always sits under the latest turn;
     * - lines === null (setWidget(key, undefined)) removes the card.
     * First line renders as the main text, the rest as muted meta lines.
     */
    public upsertExtWidget(key: string, lines: string[] | null): void {
        if (!lines || lines.length === 0) {
            const existing = this.extWidgets.get(key);
            if (existing) {
                existing.detach();
                this.extWidgets.delete(key);
            }
            return;
        }
        const existing = this.extWidgets.get(key);
        const el = existing ?? this.container.createDiv({ cls: 'llm-ext-widget' });
        if (!existing) {
            el.setAttribute('data-widget-key', key);
            this.extWidgets.set(key, el);
        }
        el.empty();
        lines.forEach((line, i) => {
            el.createDiv({
                cls: i === 0 ? 'llm-ext-widget-main' : 'llm-ext-widget-meta',
                text: line
            });
        });
        // Re-attaching moves the node: newest widget state stays at the bottom.
        this.container.appendChild(el);
        this.scrollToBottom();
    }

    // ------------------------------------------------------------------
    // Inline Briefer cards (UI-only; anchored after the assistant message)
    // ------------------------------------------------------------------

    /**
     * Reconcile the chat with the Briefer card models. Cards are keyed by
     * the durable assistant message id and inserted AFTER that element, not
     * appended to the chat bottom (probe-inline-anchor.md). A missing anchor
     * is never a lost card: it degrades to the bottom with a console warning.
     */
    public syncBrieferCards(models: BrieferCardRenderModel[]): void {
        const seen = new Set<string>();
        for (const model of models) {
            seen.add(model.messageId);
            const signature = this.brieferSignature(model);
            const existing = this.brieferCards.get(model.messageId);
            if (existing) {
                if (existing.dataset.renderSig !== signature) {
                    existing.dataset.renderSig = signature;
                    this.renderBrieferCard(existing, model);
                }
                continue;
            }
            const el = this.container.createDiv({ cls: 'briefer-inline-card' });
            el.dataset.messageId = model.messageId;
            el.dataset.renderSig = signature;
            this.brieferCards.set(model.messageId, el);
            this.insertBrieferCard(el, model.messageId);
            this.renderBrieferCard(el, model);
        }
        // Cards that fell out of the 50-card window leave the DOM (state
        // keeps every turn; this is a render window, not data loss).
        for (const [messageId, el] of Array.from(this.brieferCards.entries())) {
            if (seen.has(messageId)) continue;
            el.remove();
            this.brieferCards.delete(messageId);
            this.brieferRenderTokens.delete(messageId);
        }
    }

    private insertBrieferCard(el: HTMLElement, messageId: string): void {
        const anchor = this.container.querySelector(
            `[data-message-id="${messageId}"]`
        ) as HTMLElement | null;
        const assistant = anchor
            ? (anchor.hasClass('llm-chat-assistant-message')
                ? anchor
                : anchor.querySelector('.llm-chat-assistant-message') as HTMLElement | null)
            : null;
        const target = assistant || anchor;
        if (target) {
            target.insertAdjacentElement('afterend', el);
            return;
        }
        console.warn('[SmartPi briefer] inline anchor not found for message', messageId, '— appending card at chat bottom');
        this.container.appendChild(el);
    }

    private brieferSignature(model: BrieferCardRenderModel): string {
        return JSON.stringify({
            t: model.title,
            s: model.summary,
            d: model.diagram ? model.diagram.code + '|' + model.diagram.degraded : '',
            e: model.explanation,
            c: model.suggestions.map((c) => c.text + (c.disabled ? '!' : '')),
            x: model.expanded,
            r: model.readOnly,
            p: model.pendingDecision,
            v: model.provisional,
            f: model.fallback,
            mt: model.mermaidTrust === true,
        });
    }

    private renderBrieferCard(el: HTMLElement, model: BrieferCardRenderModel): void {
        const token = (this.brieferRenderTokens.get(model.messageId) || 0) + 1;
        this.brieferRenderTokens.set(model.messageId, token);
        el.empty();
        el.dataset.messageId = model.messageId;
        el.dataset.turnIndex = String(model.turnIndex);
        el.dataset.state = model.expanded ? 'expanded' : 'collapsed';
        el.dataset.latest = model.isLatest ? 'true' : 'false';
        el.dataset.readonly = model.readOnly ? 'true' : 'false';
        el.toggleClass('is-expanded', model.expanded);
        el.toggleClass('is-collapsed', !model.expanded);
        el.toggleClass('is-latest', model.isLatest);
        el.toggleClass('is-readonly', model.readOnly);

        const header = el.createDiv({ cls: 'briefer-inline-header' });
        header.setAttribute('role', 'button');
        header.setAttribute('tabindex', '0');
        header.createSpan({ cls: 'briefer-inline-title', text: model.title });
        header.createSpan({ cls: 'briefer-inline-toggle', text: model.expanded ? '收起' : '展开' });
        const toggle = () => this.onBrieferToggle?.(model.messageId);
        header.addEventListener('click', toggle);
        header.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggle();
            }
        });

        if (!model.expanded) return;

        const body = el.createDiv({ cls: 'briefer-inline-body' });
        const summaryEl = body.createDiv({ cls: 'briefer-inline-summary' });
        this.renderCardMarkdown(summaryEl, model.summary, model.messageId, token);
        if (model.diagram) {
            const diagramEl = body.createDiv({ cls: 'briefer-inline-diagram' });
            void this.renderBrieferDiagram(
                diagramEl,
                normalizeMermaidCode(model.diagram.code),
                model.messageId,
                token,
            );
        }
        if (model.explanation) {
            const explain = body.createDiv({ cls: 'briefer-inline-explanation' });
            const segments: Array<[string, string]> = [
                ['当前位置', model.explanation.position],
                ['关键权衡', model.explanation.tradeoff],
                ['排序逻辑', model.explanation.ranking],
            ];
            for (const [label, text] of segments) {
                const row = explain.createDiv({ cls: 'briefer-inline-explanation-row' });
                row.createSpan({ cls: 'briefer-inline-explanation-label', text: label });
                // Native Markdown (bold / links / inline code) — no bespoke
                // parser. The row shell and chips stay untouched (验收 4).
                const textEl = row.createDiv({ cls: 'briefer-inline-explanation-text' });
                this.renderCardMarkdown(textEl, text, model.messageId, token);
            }
        }
        if (model.pendingDecision || model.provisional) {
            body.createDiv({
                cls: 'briefer-inline-pending',
                text: model.provisional ? 'Briefer 生成中：正在提炼交付摘要与决策建议…' : 'Briefer 生成中：正在生成决策建议…',
            });
        }
        if (model.suggestions.length > 0) {
            const chips = body.createDiv({ cls: 'briefer-inline-chips' });
            chips.createDiv({ cls: 'briefer-inline-chips-label', text: '下一句对 agent 说' });
            const row = chips.createDiv({ cls: 'briefer-inline-chips-row' });
            for (const chip of model.suggestions) {
                const button = row.createEl('button', {
                    cls: 'briefer-chip'
                        + (chip.primary ? ' briefer-chip-primary' : '')
                        + (chip.disabled ? ' is-disabled' : ''),
                    attr: {
                        'data-index': String(chip.index),
                        'data-chip-id': chip.id,
                        'aria-disabled': chip.disabled ? 'true' : 'false',
                    },
                });
                button.disabled = chip.disabled;
                if (chip.primary) button.createSpan({ cls: 'briefer-chip-badge', text: '推荐' });
                // Display is clamped to 2 lines by CSS; the tooltip carries
                // the full text and the click fills `fullText`, never this.
                button.setAttribute('title', chip.fullText);
                button.createSpan({ cls: 'briefer-chip-text', text: chip.displayText });
                button.addEventListener('click', (event) => {
                    event.stopPropagation();
                    if (chip.disabled) return;
                    this.onBrieferChipClick?.(model, chip.index);
                });
            }
        }
        if (model.fallback) {
            body.createDiv({ cls: 'briefer-inline-fallback', text: '本轮模型输出不可用，已显示降级简报。' });
        }
        if (this.followScroll) this.scrollToBottom();
    }

    /**
     * Obsidian renders Mermaid asynchronously through its own post-processor
     * (MarkdownRenderer). Success is a real <svg> in the card — never "no
     * error class". On failure retry the normalized code ONCE, then show a
     * readable outline + collapsed source instead of bare code (验收 2/3).
     */
    private async renderBrieferDiagram(
        el: HTMLElement,
        code: string,
        messageId: string,
        token: number,
    ): Promise<void> {
        el.empty();
        let status = await this.tryRenderMermaid(el, code, messageId, token);
        if (this.brieferRenderTokens.get(messageId) !== token) return;
        if (status === 'failed') {
            // Single retry: the post-processor can be momentarily busy right
            // after a trust flip / theme change. Guarded is not retried.
            el.empty();
            status = await this.tryRenderMermaid(el, code, messageId, token);
            if (this.brieferRenderTokens.get(messageId) !== token) return;
        }
        if (status === 'ok') {
            this.mountDiagramControls(el);
            return;
        }
        this.renderBrieferDiagramFallback(el, code, messageId, token, status);
    }

    /**
     * The diagram's own svg. Pele (Obsidian 1.15+) marks its root svg with
     * `class="pele ..."`; ≤1.14 keeps `.mermaid` / `.mermaid-wrapper`. Never a
     * bare `svg`: parse-error UIs carry a copy-button icon svg.
     */
    private diagramSvg(el: HTMLElement): SVGSVGElement | null {
        return el.querySelector(
            'svg.pele, .mermaid svg, .mermaid-wrapper svg'
        ) as SVGSVGElement | null;
    }

    /** Parse errors: Pele renders `.pele-error`; legacy keeps a <pre>. */
    private diagramHasError(el: HTMLElement): boolean {
        if (el.querySelector('.pele-error')) return true;
        const pre = el.querySelector('pre.language-mermaid');
        return !!pre && /Error parsing Mermaid diagram/i.test(pre.textContent || '');
    }

    /**
     * Native Pele controls (Obsidian 1.15+). Obsidian's own post-processor
     * enables zoom/pan for reading-view diagrams; diagrams rendered through
     * `MarkdownRenderer.render` into a plugin host do not get that wiring, so
     * the host asks Pele for its own controller (`pele.enableZoom`) instead of
     * building a second zoom engine. Pele has zoom/pan but no fullscreen
     * entry, so a thin "展开大图" wrapper clones the native svg into an
     * Obsidian Modal (fit-to-screen) — theme and zoom stay Pele's.
     */
    private mountDiagramControls(el: HTMLElement): void {
        const svg = this.diagramSvg(el);
        if (!svg || !hasPeleRenderer(window, document)) return;
        const container = (svg.closest('.mermaid') as HTMLElement | null) || el;
        const pele = (window as unknown as {
            pele?: { enableZoom?: (target: Element, options?: unknown) => unknown };
        }).pele;
        if (
            container.dataset.peleZoom !== 'on'
            && typeof pele?.enableZoom === 'function'
        ) {
            try {
                pele.enableZoom(container, { always: true });
                container.dataset.peleZoom = 'on';
            } catch (error) {
                console.warn('[SmartPi briefer] Pele zoom unavailable:', error);
            }
        }
        if (el.querySelector('.briefer-inline-diagram-expand')) return;
        const actions = el.createDiv({ cls: 'briefer-inline-diagram-actions' });
        const expand = actions.createEl('button', {
            cls: 'briefer-inline-diagram-expand',
            text: '展开大图',
        });
        expand.addEventListener('click', (event) => {
            event.stopPropagation();
            this.openDiagramFullscreen(el);
        });
    }

    /** Clone the live native svg into a Modal; Pele keeps theme + zoom. */
    private openDiagramFullscreen(cardEl: HTMLElement): void {
        const svg = this.diagramSvg(cardEl);
        if (!svg) return;
        const modal = new Modal(this.host.app);
        modal.modalEl.addClass('smartpi-diagram-modal');
        const body = modal.contentEl.createDiv({ cls: 'smartpi-diagram-modal-host' });
        const clone = svg.cloneNode(true) as SVGSVGElement;
        clone.style.width = 'auto';
        // Fit-to-screen in both directions: a tall diagram grows to the
        // modal height (aspect preserved by the viewBox), a wide one is
        // capped at 100% width. Zoom/pan remain Pele's.
        clone.style.height = '100%';
        clone.style.maxWidth = '100%';
        clone.style.maxHeight = '100%';
        clone.style.display = 'block';
        clone.style.margin = '0 auto';
        body.appendChild(clone);
        modal.open();
        // Fit-to-screen first, then hand zoom/pan back to Pele (native). The
        // timeout lets Obsidian finish laying the modal out (a 0-width host
        // would still work with `always`, but Pele measures the fitted svg).
        window.setTimeout(() => {
            const pele = (window as unknown as {
                pele?: { enableZoom?: (target: Element, options?: unknown) => unknown };
            }).pele;
            try {
                pele?.enableZoom?.(body, { always: true });
            } catch (error) {
                console.warn('[SmartPi briefer] Pele zoom unavailable in modal:', error);
            }
        });
    }

    private async tryRenderMermaid(
        el: HTMLElement,
        code: string,
        messageId: string,
        token: number,
    ): Promise<'ok' | 'guarded' | 'failed'> {
        try {
            await MarkdownRenderer.render(
                this.host.app,
                '```mermaid\n' + code + '\n```',
                el,
                '',
                this.host,
            );
        } catch (error) {
            console.error('SmartPi mermaid render failed:', error);
            return 'failed';
        }
        for (let attempt = 0; attempt < 40; attempt++) {
            if (this.brieferRenderTokens.get(messageId) !== token) return 'failed';
            // Success = the DIAGRAM's own svg. Pele (1.15+) is `svg.pele`;
            // legacy is `.mermaid` / `.mermaid-wrapper` (1.14). Never a bare
            // `svg`: parse-error UIs carry a copy-button icon svg.
            if (this.diagramSvg(el)) return 'ok';
            // Obsidian's own trust guard — do not pretend we rendered.
            if (el.querySelector('.mermaid-wrapper.is-guarded')) return 'guarded';
            // Pele paints `.pele-error` synchronously; fail fast so the one
            // automatic retry (and fallback) are not delayed by the poll.
            if (this.diagramHasError(el)) return 'failed';
            await new Promise((resolve) => window.setTimeout(resolve, 100));
        }
        if (this.diagramSvg(el)) return 'ok';
        return el.querySelector('.mermaid-wrapper.is-guarded') ? 'guarded' : 'failed';
    }

    private renderBrieferDiagramFallback(
        el: HTMLElement,
        code: string,
        messageId: string,
        token: number,
        reason: 'guarded' | 'failed',
    ): void {
        el.empty();
        el.createDiv({
            cls: 'briefer-inline-diagram-fallback-label',
            text: reason === 'guarded'
                ? 'Mermaid 渲染未授权：请在 设置 → SmartPi → Briefer 打开「Mermaid 图表渲染」。'
                : '图表暂时无法渲染，下面是可读结构：',
        });
        const outline = mermaidFallbackOutline(code);
        if (outline.length > 0) {
            const list = el.createEl('ul', { cls: 'briefer-inline-diagram-outline' });
            for (const line of outline) list.createEl('li', { text: line });
        }
        const actions = el.createDiv({ cls: 'briefer-inline-diagram-actions' });
        const retry = actions.createEl('button', {
            cls: 'briefer-inline-diagram-retry',
            text: '重试渲染',
        });
        retry.addEventListener('click', (event) => {
            event.stopPropagation();
            const next = (this.brieferRenderTokens.get(messageId) || 0) + 1;
            this.brieferRenderTokens.set(messageId, next);
            void this.renderBrieferDiagram(el, code, messageId, next);
        });
        // Raw code lives behind a collapsed disclosure — never the main view.
        const details = el.createEl('details', { cls: 'briefer-inline-diagram-source' });
        details.createEl('summary', { text: '查看源码' });
        details.createEl('pre', { cls: 'briefer-inline-diagram-code', text: code });
    }

    /** Summary/explanation via Obsidian's renderer; stale writes are dropped. */
    private renderCardMarkdown(
        el: HTMLElement,
        text: string,
        messageId: string,
        token: number,
    ): void {
        el.addClass('markdown-rendered');
        if (!text) return;
        void this.renderMarkdownInto(el, text).then(() => {
            if (this.brieferRenderTokens.get(messageId) !== token) el.empty();
        });
    }

    clear() {
        for (const timer of this.progressiveTimers.values()) window.clearTimeout(timer);
        this.progressiveTimers.clear();
        this.lastProgressiveRender.clear();
        this.messages = [];
        this.extWidgets.clear();
        this.brieferCards.clear();
        this.brieferRenderTokens.clear();
        this.container.empty();
        // The jump button lives on the wrapper (outside the scroller), so it
        // survives container.empty() - detach explicitly.
        this.jumpButton?.remove();
        this.jumpButton = null;
        this.followScroll = true;
        this.emptyStateEl = null;
    }

    getMessages(): ChatMessage[] {
        return [...this.messages];
    }

    exportToMarkdown(): string {
        return this.messages.map(msg => {
            const timestamp = msg.timestamp.toLocaleString();
            const role = msg.type === 'user' ? 'User' : 'Assistant';
            return `## ${role} (${timestamp})\n\n${msg.content}\n\n---\n`;
        }).join('\n');
    }
}
