import { ChatMessage, ExtensionUIDialogRequest, ExtensionUIDialogResponse } from '../../core/types';
import { UserIcon, ChatbotIcon } from '../../constants/icons';
import { Notice } from 'obsidian';

/** Sentinel option appended to every select card: opens inline free-text input. */
const OTHER_OPTION = '✎ Type your own answer…';

export class ChatHistory {
    public container: HTMLElement;
    private messages: ChatMessage[] = [];
    private lastScrollTime = 0;
    private scrollThrottleMs = 100; // Max 10 scrolls per second
    private pendingScroll = false;

    constructor(container: HTMLElement) {
        this.container = container;
        this.container.addClass('llm-chat-history');
        // Note: workflow save button styles live in styles.css (llm-workflow-save-button)
    }

    addMessage(message: ChatMessage, markdownRenderer?: (content: string) => string) {
        this.messages.push(message);
        this.renderMessage(message, markdownRenderer || ((content) => content));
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

        // --- Select: option buttons + free-text slot ---
        if (request.method === 'select') {
            const options = [...(request.options || []), OTHER_OPTION];
            options.forEach((option, idx) => {
                const btn = controlsEl.createEl('button', {
                    text: option,
                    cls: 'llm-interaction-option' + (idx === options.length - 1 ? ' llm-interaction-other' : ''),
                });
                btn.addEventListener('click', async () => {
                    if (option === OTHER_OPTION) {
                        const answer = await this.promptFreeText(card, request.title || 'Your answer');
                        if (answer !== null) finish({ value: answer });
                    } else {
                        finish({ value: option });
                    }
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

    /** Open an inline free-text input inside an existing select card. */
    private promptFreeText(card: HTMLElement, title?: string, placeholder?: string): Promise<string | null> {
        return new Promise((resolve) => {
            const controlsEl = card.querySelector('.llm-interaction-controls') as HTMLElement;
            if (!controlsEl) return resolve(null);
            // Replace the option buttons with a text field + submit
            controlsEl.empty();

            const wrap = controlsEl.createDiv({ cls: 'llm-interaction-free-text' });
            if (title) wrap.createEl('div', { text: title, cls: 'llm-interaction-title' });
            const input = wrap.createEl('input', {
                cls: 'llm-interaction-input',
                attr: { placeholder: placeholder || 'Type your answer…' },
            });
            input.focus();
            const submitBtn = wrap.createEl('button', { text: 'Submit', cls: 'llm-interaction-btn mod-cta' });
            const done = (value: string) => { resolve(value); };
            const submit = () => done((input as HTMLInputElement).value || '');
            submitBtn.addEventListener('click', submit);
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                }
            });
            controlsEl.appendChild(wrap);
        });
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

    private renderMessage(message: ChatMessage, markdownRenderer: (content: string) => string) {
        // Only apply progress styling to actual progress messages, not regular assistant messages
        const isAssistant = message.type === 'assistant';
        const messageClasses = isAssistant 
            ? 'llm-chat-message llm-chat-assistant-message'
            : `llm-chat-message llm-chat-${message.type}-message`;
            
        const messageEl = this.container.createDiv({
            cls: messageClasses
        });

        const icon = message.type === 'user' ? UserIcon : ChatbotIcon;
        const content = message.type === 'assistant'
            ? markdownRenderer(message.content)
            : message.content;

        // Use regular chat text styling for standard messages
        const textClass = 'llm-chat-text';

        messageEl.innerHTML = `
            <div class="llm-chat-content">
                <div class="llm-chat-icon">${icon}</div>
                <div class="${textClass}">${content}</div>
            </div>
        `;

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

    private addImagesToMessage(messageEl: HTMLElement, images: string[]) {
        const chatContent = messageEl.querySelector('.llm-chat-content');
        if (!chatContent) return;

        const imagesContainer = chatContent.createDiv({ cls: 'llm-chat-images' });
        
        images.forEach((imageData, index) => {
            const imageContainer = imagesContainer.createDiv({ cls: 'llm-chat-image-container' });
            
            // Create image element
            const img = imageContainer.createEl('img', { 
                cls: 'llm-chat-image',
                attr: {
                    src: `data:image/jpeg;base64,${imageData}`,
                    alt: `Generated image ${index + 1}`,
                    loading: 'lazy'
                }
            });
            
            // Add click handler for full-size view
            img.onclick = () => this.showImageModal(imageData, index + 1);
            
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
                this.downloadImage(imageData, index + 1);
            };
            
            // Copy button
            const copyImageButton = imageActions.createEl('button', { 
                cls: 'llm-image-action',
                attr: { title: 'Copy image to clipboard' }
            });
            copyImageButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2 2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
            copyImageButton.onclick = (e) => {
                e.stopPropagation();
                this.copyImageToClipboard(imageData, copyImageButton);
            };
        });
    }

    private showImageModal(imageData: string, imageNumber: number) {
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
                src: `data:image/jpeg;base64,${imageData}`,
                alt: `Generated image ${imageNumber}`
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

    private downloadImage(imageData: string, imageNumber: number) {
        try {
            // Convert base64 to blob
            const byteCharacters = atob(imageData);
            const byteNumbers = new Array(byteCharacters.length);
            for (let i = 0; i < byteCharacters.length; i++) {
                byteNumbers[i] = byteCharacters.charCodeAt(i);
            }
            const byteArray = new Uint8Array(byteNumbers);
            const blob = new Blob([byteArray], { type: 'image/jpeg' });
            
            // Create download link
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `generated-image-${imageNumber}-${Date.now()}.jpg`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } catch (error) {
            console.error('Failed to download image:', error);
        }
    }

    private async copyImageToClipboard(imageData: string, button: HTMLElement) {
        try {
            // Convert base64 to blob
            const byteCharacters = atob(imageData);
            const byteNumbers = new Array(byteCharacters.length);
            for (let i = 0; i < byteCharacters.length; i++) {
                byteNumbers[i] = byteCharacters.charCodeAt(i);
            }
            const byteArray = new Uint8Array(byteNumbers);
            const blob = new Blob([byteArray], { type: 'image/jpeg' });
            
            // Copy to clipboard
            await navigator.clipboard.write([
                new ClipboardItem({ 'image/jpeg': blob })
            ]);
            
            button.classList.add('copied');
            setTimeout(() => button.classList.remove('copied'), 1000);
            new Notice('Image copied to clipboard');
        } catch (error) {
            console.error('Failed to copy image to clipboard:', error);
            // Fallback: copy as data URL
            try {
                await navigator.clipboard.writeText(`data:image/jpeg;base64,${imageData}`);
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
        copyButton.setAttribute('title', 'Copy to clipboard');
        copyButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
        copyButton.onclick = () => this.copyToClipboard(message.content, copyButton);

        if (message.type === 'assistant') {
            // Insert button
            const insertButton = actionContainer.createEl('button', { cls: 'llm-block-action' });
            insertButton.setAttribute('title', 'Insert at cursor');
            insertButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
              <polyline points="8 12 12 12 16 12"></polyline>
            </svg>`;
            insertButton.onclick = () => this.triggerAction('insert', message.content, insertButton);

            // Prepend button
            const prependButton = actionContainer.createEl('button', { cls: 'llm-block-action' });
            prependButton.setAttribute('title', 'Prepend to note');
            prependButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
              <polyline points="12 12 12 6"></polyline>
              <polyline points="8 8 12 4 16 8"></polyline>
            </svg>`;
            prependButton.onclick = () => this.triggerAction('prepend', message.content, prependButton);

            // Append button
            const appendButton = actionContainer.createEl('button', { cls: 'llm-block-action' });
            appendButton.setAttribute('title', 'Append to note');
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

    private scrollToBottom() {
        this.container.scrollTop = this.container.scrollHeight;
    }

    private throttledScrollToBottom(): void {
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
    addProgressMessage(initialContent: string, mode: 'agent' | 'council' | 'chat' = 'agent'): HTMLElement {
        const classes = mode === 'council'
            ? 'llm-chat-message llm-chat-assistant-message llm-progress-message llm-council-progress'
            : 'llm-chat-message llm-chat-assistant-message llm-progress-message';

        const messageEl = this.container.createDiv({
            cls: classes
        });

        const icon = ChatbotIcon;
        const content = this.renderMarkdown(initialContent);
        const modeLabel = mode === 'council' ? 'Council' : 'Agent';

        // Store initial raw content for streaming accumulation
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
                <div class="llm-chat-text llm-progress-text">${content}</div>
            </div>
        `;

        this.scrollToBottom();
        return messageEl;
    }

    /**
     * Append content to existing progress message
     * Streams raw text transparently, deferring markdown rendering until completion
     */
    appendToProgressMessage(messageEl: HTMLElement, content: string): void {
        const textEl = messageEl.querySelector('.llm-progress-text');
        if (textEl) {
            // Store raw markdown for final rendering
            const existingRawContent = messageEl.dataset.rawContent || '';
            const newRawContent = existingRawContent + content;
            messageEl.dataset.rawContent = newRawContent;

            // Append raw text as text node (no HTML interpretation)
            // This is safe and shows streaming progress without formatting
            const textNode = document.createTextNode(content);
            textEl.appendChild(textNode);

            // Force a repaint to ensure visibility
            messageEl.style.display = 'block';
            messageEl.offsetHeight; // Trigger reflow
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

        const entry = textEl.createDiv({ cls: 'llm-tool-entry' + (isError ? ' llm-tool-error' : '') });

        const icon = isError ? '✗' : '✓';
        const summary = result ? result.substring(0, 120) + (result.length > 120 ? '...' : '') : '';
        entry.innerHTML = `<span class="llm-tool-icon">${icon}</span><span class="llm-tool-name">${toolName}</span>` +
            (summary ? `<span class="llm-tool-result">${this.escapeHtml(summary)}</span>` : '');

        this.throttledScrollToBottom();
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
        finalResultSection.innerHTML = `
            <div class="llm-final-result-header">Final Result</div>
            <div class="llm-final-result-content">${this.renderMarkdown(finalResult)}</div>
        `;
        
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
        finalResultSection.innerHTML = `
            <div class="llm-final-result-header">Final Synthesized Answer</div>
            <div class="llm-final-result-content">${this.renderMarkdown(finalAnswer)}</div>
        `;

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
        // Copy button
        const copyButton = container.createEl('button', { cls: 'llm-block-action' });
        copyButton.setAttribute('title', `Copy ${contentType} to clipboard`);
        copyButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
        copyButton.onclick = () => this.copyToClipboard(content, copyButton);

        // Insert button
        const insertButton = container.createEl('button', { cls: 'llm-block-action' });
        insertButton.setAttribute('title', `Insert ${contentType} at cursor`);
        insertButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
          <polyline points="8 12 12 12 16 12"></polyline>
        </svg>`;
        insertButton.onclick = () => this.triggerAction('insert', content, insertButton);

        // Prepend button
        const prependButton = container.createEl('button', { cls: 'llm-block-action' });
        prependButton.setAttribute('title', `Prepend ${contentType} to note`);
        prependButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
          <polyline points="12 12 12 6"></polyline>
          <polyline points="8 8 12 4 16 8"></polyline>
        </svg>`;
        prependButton.onclick = () => this.triggerAction('prepend', content, prependButton);

        // Append button
        const appendButton = container.createEl('button', { cls: 'llm-block-action' });
        appendButton.setAttribute('title', `Append ${contentType} to note`);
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
        
        images.forEach((imageData, index) => {
            const imageContainer = imagesContainer.createDiv({ cls: 'llm-chat-image-container' });
            
            // Create image element
            const img = imageContainer.createEl('img', { 
                cls: 'llm-chat-image',
                attr: {
                    src: `data:image/jpeg;base64,${imageData}`,
                    alt: `Generated image ${index + 1}`,
                    loading: 'lazy'
                }
            });
            
            // Add click handler for full-size view
            img.onclick = () => this.showImageModal(imageData, index + 1);
            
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
                this.downloadImage(imageData, index + 1);
            };
            
            // Copy button
            const copyImageButton = imageActions.createEl('button', { 
                cls: 'llm-image-action',
                attr: { title: 'Copy image to clipboard' }
            });
            copyImageButton.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
            copyImageButton.onclick = (e) => {
                e.stopPropagation();
                this.copyImageToClipboard(imageData, copyImageButton);
            };
        });
    }

    /**
     * Simple markdown rendering for progress messages
     */
    public renderMarkdown(content: string): string {
        return content
            .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
            .replace(/\*(.*?)\*/g, '<em>$1</em>')
            .replace(/`(.*?)`/g, '<code>$1</code>')
            .replace(/\n/g, '<br>')
            .replace(/<details><summary>(.*?)<\/summary>\n\n(.*?)\n<\/details>/gs, 
                '<details><summary>$1</summary><div style="margin-top: 8px;">$2</div></details>');
    }

    clear() {
        this.messages = [];
        this.container.empty();
    }

    /**
     * Flat markdown transcript of the visible conversation, for archiving a
     * session into a vault note before starting a fresh one.
     */
    public getTranscriptMarkdown(): string {
        const lines: string[] = [
            '---',
            `date: ${new Date().toISOString().split('T')[0]}`,
            'type: smartpi-chat-archive',
            'source: smartpi',
            '---',
            '',
            '# SmartPi 会话存档',
            ''
        ];
        for (const m of this.messages) {
            const who = m.type === 'user' ? '**我**' : '**SmartPi**';
            const ts = m.timestamp instanceof Date ? m.timestamp.toLocaleString() : String(m.timestamp);
            lines.push(`### ${who} · ${ts}`, '', m.content, '');
        }
        return lines.join('\n');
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
