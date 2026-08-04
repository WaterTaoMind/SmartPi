import { App } from 'obsidian';
import { SendIcon, StopIcon } from '../../constants/icons';

/**
 * SmartPi input area — Pi-only.
 * Reuses the existing unified-input CSS classes for a native look.
 * The send button becomes a cancel (stop) button while a request is running.
 */
export class InputArea {
    public container: HTMLElement;
    private promptInput: HTMLTextAreaElement;
    private sendButton: HTMLButtonElement;
    private loading = false;

    public onSendMessage: () => void = () => {};
    public onCancelRequest: () => void = () => {};

    constructor(container: HTMLElement, private app: App) {
        this.container = container;

        const unified = this.container.createDiv({ cls: 'llm-unified-input-container' });

        const textAreaContainer = unified.createDiv({ cls: 'llm-textarea-container' });
        this.promptInput = textAreaContainer.createEl('textarea', {
            cls: 'llm-unified-prompt-input',
            attr: {
                rows: '2',
                placeholder: 'Message SmartPi…  (Enter to send · Shift+Enter for newline · @note / @clipboard)'
            }
        });

        const controls = unified.createDiv({ cls: 'llm-controls-container' });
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
                if (!this.loading) {
                    this.onSendMessage();
                }
            }
        });
    }

    getPromptValue(): string {
        return this.promptInput.value;
    }

    setPromptValue(value: string): void {
        this.promptInput.value = value;
    }

    setLoading(loading: boolean): void {
        this.loading = loading;
        if (loading) {
            this.sendButton.innerHTML = StopIcon;
            this.sendButton.setAttribute('data-tooltip', 'Cancel');
            this.sendButton.classList.add('llm-button-processing');
        } else {
            this.sendButton.innerHTML = SendIcon;
            this.sendButton.setAttribute('data-tooltip', 'Submit');
            this.sendButton.classList.remove('llm-button-processing');
        }
    }

    showCancelled(): void {
        this.setLoading(false);
    }

    focus(): void {
        this.promptInput.focus();
    }
}
