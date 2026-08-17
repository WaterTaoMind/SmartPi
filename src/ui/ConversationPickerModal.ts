import { App, FuzzySuggestModal } from 'obsidian';
import { SessionEntry } from '../core/types';

/**
 * Quick-switcher modal for conversations — mirrors Obsidian's own quick
 * switcher grammar (Cmd+O muscle memory) instead of teaching a new picker.
 * Enter continues the selected conversation.
 */
export class ConversationPickerModal extends FuzzySuggestModal<SessionEntry> {
    constructor(app: App, private entries: SessionEntry[], private onChoose: (entry: SessionEntry) => void) {
        super(app);
        this.setPlaceholder('搜索对话…（标题 / 内容首句）');
    }

    getItems(): SessionEntry[] {
        return this.entries;
    }

    getItemText(entry: SessionEntry): string {
        const date = new Date(entry.mtimeMs).toLocaleDateString();
        return `${entry.title} ${entry.autoTitle} ${date}`;
    }

    onChooseItem(entry: SessionEntry): void {
        this.onChoose(entry);
    }
}
