import { App, Modal, Setting } from 'obsidian';
import { SessionEntry } from '../core/types';
import { CloseIcon, PinIcon, PlusIcon, RenameIcon, SaveAsNoteIcon, TrashIcon } from '../constants/icons';

/**
 * ConversationPanel — the conversation list, as a sheet over the chat view.
 *
 * Design notes (product decision): this is a ChatGPT-style "对话列表", not a
 * developer-facing session explorer. Vocabulary is "对话" everywhere; the
 * jsonl/session plumbing never surfaces. Click = continue that conversation
 * (context intact), ＋ = new conversation (opens directly, no confirm —
 * the list is the undo), hover actions = pin / rename / archive-as-note /
 * delete (trash, recoverable). Grouped by recency; pinned on top.
 */
export interface ConversationPanelHandlers {
    getEntries: () => SessionEntry[];
    isActive: (entry: SessionEntry) => boolean;
    isBusy: () => boolean;
    onOpen: (entry: SessionEntry) => void;
    onNew: () => void;
    onRename: (entry: SessionEntry) => void;
    onTogglePin: (entry: SessionEntry) => void;
    onArchive: (entry: SessionEntry) => void;
    onDelete: (entry: SessionEntry) => void;
}

export class ConversationPanel {
    public visible = false;
    private el: HTMLElement;
    private listEl: HTMLElement;
    private escapeHandler = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && this.visible) {
            this.hide();
        }
    };

    constructor(parent: HTMLElement, private handlers: ConversationPanelHandlers) {
        this.el = parent.createDiv({ cls: 'llm-conversation-panel' });
        this.el.style.display = 'none';

        const header = this.el.createDiv({ cls: 'llm-conversation-panel-header' });
        header.createEl('span', { text: '对话', cls: 'llm-conversation-panel-title' });

        const newBtn = header.createEl('button', {
            cls: 'llm-conversation-panel-button',
            attr: { title: '开启新对话（旧对话保留）' }
        });
        newBtn.innerHTML = PlusIcon;
        newBtn.addEventListener('click', () => {
            // Dismiss the sheet like onOpen does: otherwise the list stays
            // draped over the new empty chat it just created.
            this.hide();
            this.handlers.onNew();
        });

        const closeBtn = header.createEl('button', {
            cls: 'llm-conversation-panel-button',
            attr: { title: '关闭列表 (Esc)' }
        });
        closeBtn.innerHTML = CloseIcon;
        closeBtn.addEventListener('click', () => this.hide());

        this.listEl = this.el.createDiv({ cls: 'llm-conversation-list' });
    }

    toggle(): void {
        this.visible ? this.hide() : this.show();
    }

    show(): void {
        this.refresh();
        this.el.style.display = '';
        this.visible = true;
        document.addEventListener('keydown', this.escapeHandler);
    }

    hide(): void {
        this.el.style.display = 'none';
        this.visible = false;
        document.removeEventListener('keydown', this.escapeHandler);
    }

    /** Rebuild the list (call after pin/rename/delete/switch). */
    refresh(): void {
        const entries = this.handlers.getEntries();
        this.listEl.empty();

        if (entries.length === 0) {
            const empty = this.listEl.createDiv({ cls: 'llm-conversation-empty' });
            empty.createDiv({ text: '还没有对话', cls: 'llm-conversation-empty-title' });
            empty.createDiv({
                text: '在下方输入框发一条消息，或点右上角 ＋ 开启新对话。',
                cls: 'llm-conversation-empty-hint'
            });
            return;
        }

        const pinned = entries.filter(e => e.pinned);
        if (pinned.length > 0) {
            this.renderGroup('置顶', pinned);
        }
        this.renderRecencyGroups(entries.filter(e => !e.pinned));
    }

    private renderRecencyGroups(entries: SessionEntry[]): void {
        const buckets: Array<{ label: string; test: (ts: number) => boolean }> = [
            { label: '今天', test: ts => isSameDay(ts, Date.now()) },
            { label: '昨天', test: ts => isSameDay(ts, Date.now() - 86400000) },
            { label: '最近 7 天', test: ts => Date.now() - ts < 7 * 86400000 },
            { label: '更早', test: () => true },
        ];
        let start = 0;
        for (const bucket of buckets) {
            // entries are sorted newest-first, so each bucket is a prefix run
            const items: SessionEntry[] = [];
            for (let i = start; i < entries.length; i++) {
                if (bucket.test(entries[i].mtimeMs)) {
                    items.push(entries[i]);
                }
            }
            if (items.length === 0) continue;
            start += items.length;
            this.renderGroup(bucket.label, items);
        }
    }

    private renderGroup(label: string, items: SessionEntry[]): void {
        this.listEl.createDiv({ cls: 'llm-conversation-group-label', text: label });
        for (const entry of items) {
            this.renderItem(entry);
        }
    }

    private renderItem(entry: SessionEntry): void {
        const active = this.handlers.isActive(entry);
        const item = this.listEl.createDiv({
            cls: 'llm-conversation-item' + (active ? ' llm-conversation-item-active' : '')
        });
        item.createDiv({ cls: 'llm-conversation-item-title', text: entry.title });
        const meta = item.createDiv({ cls: 'llm-conversation-item-meta' });
        meta.setText(formatRelativeTime(entry.mtimeMs));

        const actions = item.createDiv({ cls: 'llm-conversation-item-actions' });

        const pinBtn = actions.createEl('button', {
            cls: 'llm-conversation-item-action' + (entry.pinned ? ' is-pinned' : ''),
            attr: { title: entry.pinned ? '取消置顶' : '置顶' }
        });
        pinBtn.innerHTML = PinIcon;
        pinBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.handlers.onTogglePin(entry);
        });

        const renameBtn = actions.createEl('button', {
            cls: 'llm-conversation-item-action',
            attr: { title: '重命名' }
        });
        renameBtn.innerHTML = RenameIcon;
        renameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.handlers.onRename(entry);
        });

        const archiveBtn = actions.createEl('button', {
            cls: 'llm-conversation-item-action',
            attr: { title: '存档为笔记（完整对话写入 vault）' }
        });
        archiveBtn.innerHTML = SaveAsNoteIcon;
        archiveBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.handlers.onArchive(entry);
        });

        const deleteBtn = actions.createEl('button', {
            cls: 'llm-conversation-item-action llm-conversation-item-delete',
            attr: { title: '删除（移入 .trash，可恢复）' }
        });
        deleteBtn.innerHTML = TrashIcon;
        deleteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.handlers.onDelete(entry);
        });

        item.addEventListener('click', () => this.handlers.onOpen(entry));
    }
}

function isSameDay(tsA: number, tsB: number): boolean {
    const a = new Date(tsA), b = new Date(tsB);
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatRelativeTime(ts: number): string {
    const d = new Date(ts);
    const now = new Date();
    if (isSameDay(ts, now.getTime())) {
        return `今天 ${d.toTimeString().slice(0, 5)}`;
    }
    if (isSameDay(ts, now.getTime() - 86400000)) {
        return `昨天 ${d.toTimeString().slice(0, 5)}`;
    }
    if (now.getFullYear() === d.getFullYear()) {
        return `${d.getMonth() + 1}月${d.getDate()}日`;
    }
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** Rename modal: prefill with the current title, empty = revert to auto-title. */
export class RenameConversationModal extends Modal {
    constructor(app: App, private currentTitle: string, private onConfirm: (title: string | null) => void) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: '重命名对话' });
        let value = this.currentTitle;
        new Setting(contentEl)
            .setName('标题')
            .setDesc('留空则恢复为自动标题（取对话第一句话）')
            .addText(text => {
                text.setValue(this.currentTitle);
                text.onChange(v => { value = v; });
                text.inputEl.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { this.close(); this.onConfirm(value); }
                });
            });
        new Setting(contentEl)
            .addButton(btn => btn
                .setButtonText('保存')
                .setCta()
                .onClick(() => { this.close(); this.onConfirm(value); }))
            .addButton(btn => btn
                .setButtonText('取消')
                .onClick(() => this.close()));
    }

    onClose() {
        this.contentEl.empty();
    }
}

/** Delete confirm modal — deletion moves the jsonl to <sessionDir>/.trash/. */
export class DeleteConversationModal extends Modal {
    constructor(app: App, private entry: SessionEntry, private isActive: boolean, private onConfirm: () => void) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: '删除对话？' });
        contentEl.createEl('p', {
            text: `「${this.entry.title}」的完整记录将从列表中消失（文件移入 .trash 目录，可手动恢复）。`
                + (this.isActive ? ' 这是当前对话，删除后将开启一个空白对话。' : '')
        });
        new Setting(contentEl)
            .addButton(btn => btn
                .setButtonText('删除')
                .setCta()
                .onClick(() => { this.close(); this.onConfirm(); }))
            .addButton(btn => btn
                .setButtonText('取消')
                .onClick(() => this.close()));
    }

    onClose() {
        this.contentEl.empty();
    }
}
