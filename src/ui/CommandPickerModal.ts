import { App, FuzzySuggestModal } from 'obsidian';
import { AgentCommand } from '../core/types';

/**
 * Quick-switcher modal for agent commands (get_commands RPC: extension
 * commands, prompt templates, skill commands) - the same fuzzy-picker
 * grammar as the conversation picker and Obsidian's own switcher.
 *
 * Choosing a command PRE-FILLS the chat input with "/<name> " instead of
 * sending: several commands take arguments, and previewing the invocation
 * in the editor keeps the user in control of what gets sent.
 */
export class CommandPickerModal extends FuzzySuggestModal<AgentCommand> {
    constructor(app: App, private commands: AgentCommand[], private onChoose: (command: AgentCommand) => void) {
        super(app);
        this.setPlaceholder('运行 agent 命令…（输入名称或描述过滤）');
    }

    getItems(): AgentCommand[] {
        return this.commands;
    }

    getItemText(command: AgentCommand): string {
        return `${command.name} ${command.description ?? ''}`;
    }

    onChooseItem(command: AgentCommand): void {
        this.onChoose(command);
    }

    /** One block per suggestion item: "/name" + muted description. */
    renderSuggestion(match: { item: AgentCommand }, el: HTMLElement): void {
        const command = match.item;
        const item = el.createDiv({ cls: 'llm-command-picker-item' });
        const title = item.createDiv({ cls: 'llm-command-picker-name' });
        title.createSpan({ text: `/${command.name}` });
        if (command.description) {
            item.createDiv({
                cls: 'llm-command-picker-desc',
                text: command.description,
            });
        }
    }
}
