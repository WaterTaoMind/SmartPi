import { App, Modal, FuzzySuggestModal, TextAreaComponent, TextComponent } from 'obsidian';
import { ExtensionUIDialogRequest, ExtensionUIDialogResponse } from '../core/types';

/**
 * Concrete FuzzySuggestModal for the select dialog.
 */
class SelectDialogModal extends FuzzySuggestModal<string> {
    private items: string[];
    private titleText: string;

    constructor(app: App, title: string, items: string[]) {
        super(app);
        this.titleText = title;
        this.items = items;
        this.setPlaceholder(title);
        this.setInstructions([{ command: '↑↓', purpose: 'navigate' }, { command: '↵', purpose: 'select' }, { command: 'esc', purpose: 'cancel' }]);
    }

    getItems(): string[] {
        return this.items;
    }

    getItemText(item: string): string {
        return item;
    }

    onChooseItem(item: string): void {
        // overridden by caller via assignment
    }
}

/**
 * Bridges Pi's extension_ui_request dialog methods to Obsidian's native Modal UI.
 *
 * - select -> FuzzySuggestModal (searchable)
 * - confirm -> Modal with Yes/No
 * - input -> Modal with single-line TextComponent
 * - editor -> Modal with multi-line TextAreaComponent
 *
 * Each dialog resolves to an ExtensionUIDialogResponse that the caller sends back
 * as extension_ui_response, unblocking the agent.
 */
export class DialogBridge {
    constructor(private app: App) {}

    async handle(request: ExtensionUIDialogRequest): Promise<ExtensionUIDialogResponse> {
        switch (request.method) {
            case 'select':
                return this.handleSelect(request);
            case 'confirm':
                return this.handleConfirm(request);
            case 'input':
                return this.handleInput(request);
            case 'editor':
                return this.handleEditor(request);
            default:
                return { cancelled: true };
        }
    }

    private handleSelect(request: ExtensionUIDialogRequest): Promise<ExtensionUIDialogResponse> {
        return new Promise((resolve) => {
            const options = request.options || [];
            const title = request.title || 'Select';
            const modal = new SelectDialogModal(this.app, title, options);

            modal.onChooseItem = (item: string) => {
                resolve({ value: item });
            };

            modal.onClose = () => {
                resolve({ cancelled: true });
            };

            modal.open();
        });
    }

    private handleConfirm(request: ExtensionUIDialogRequest): Promise<ExtensionUIDialogResponse> {
        return new Promise((resolve) => {
            const title = request.title || 'Confirm';
            const message = request.message || '';
            let resolved = false;

            const modal = new Modal(this.app);
            modal.setTitle(title);

            if (message) {
                modal.contentEl.createEl('p', { text: message, cls: 'llm-confirm-message' });
            }

            const buttonBar = modal.contentEl.createDiv({ cls: 'llm-dialog-buttons' });

            const yesBtn = buttonBar.createEl('button', { text: 'Yes', cls: 'mod-warning' });
            yesBtn.onclick = () => {
                resolved = true;
                resolve({ confirmed: true });
                modal.close();
            };

            const noBtn = buttonBar.createEl('button', { text: 'No' });
            noBtn.onclick = () => {
                resolved = true;
                resolve({ confirmed: false });
                modal.close();
            };

            modal.onClose = () => {
                if (!resolved) {
                    resolve({ cancelled: true });
                }
            };

            modal.open();
        });
    }

    private handleInput(request: ExtensionUIDialogRequest): Promise<ExtensionUIDialogResponse> {
        return this.handleTextInput(request, false);
    }

    private handleEditor(request: ExtensionUIDialogRequest): Promise<ExtensionUIDialogResponse> {
        return this.handleTextInput(request, true);
    }

    private handleTextInput(request: ExtensionUIDialogRequest, multiline: boolean): Promise<ExtensionUIDialogResponse> {
        return new Promise((resolve) => {
            const title = request.title || (multiline ? 'Editor' : 'Input');
            const placeholder = request.placeholder || '';
            const prefill = request.prefill || '';
            let resolved = false;

            const modal = new Modal(this.app);
            modal.setTitle(title);

            let value = prefill;

            if (multiline) {
                const area = new TextAreaComponent(modal.contentEl);
                area.inputEl.addClass('llm-dialog-editor');
                area.setPlaceholder(placeholder || 'Enter text...');
                area.setValue(prefill);
                area.onChange((v) => { value = v; });
            } else {
                const input = new TextComponent(modal.contentEl);
                input.inputEl.addClass('llm-dialog-input');
                input.setPlaceholder(placeholder || 'Enter text...');
                input.setValue(prefill);
                input.onChange((v) => { value = v; });
                input.inputEl.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        resolved = true;
                        resolve({ value });
                        modal.close();
                    }
                });
            }

            const buttonBar = modal.contentEl.createDiv({ cls: 'llm-dialog-buttons' });
            const submitBtn = buttonBar.createEl('button', { text: 'Submit', cls: 'mod-cta' });
            submitBtn.onclick = () => {
                resolved = true;
                resolve({ value });
                modal.close();
            };

            const cancelBtn = buttonBar.createEl('button', { text: 'Cancel' });
            cancelBtn.onclick = () => {
                resolved = true;
                resolve({ cancelled: true });
                modal.close();
            };

            modal.onClose = () => {
                if (!resolved) {
                    resolve({ cancelled: true });
                }
            };

            modal.open();
        });
    }
}
