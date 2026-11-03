import { App, Modal } from 'obsidian';
import { TaskBoardRows, TaskRow, formatTaskRow } from './taskBoard';

export interface TaskBoardModalOptions {
    /** Current projection — read on open (no live refresh, no polling). */
    getRows: () => TaskBoardRows;
    /** Click on a row: focus the originating panel / reopen its conversation. */
    onOpenRow: (row: TaskRow) => void;
}

/**
 * 「SmartPi 任务」— the one-screen answer to "谁在跑、谁在等我、谁刚结束".
 *
 * Native Obsidian Modal (P2: native first) opened from the status-bar item.
 * Deliberately NOT a sidebar view: the right sidebar already carries five
 * tabs, and adding a sixth column is negative value (task card 代决记录 2).
 * All rendering rules live in the pure taskBoard module; this file is the
 * thin native shell.
 */
export class TaskBoardModal extends Modal {
    constructor(app: App, private options: TaskBoardModalOptions) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText('SmartPi 任务');
        this.contentEl.addClass('smartpi-task-board');
        this.render();
    }

    private render(): void {
        this.contentEl.empty();
        const rows = this.options.getRows();
        const groups: Array<{ title: string; rows: TaskRow[] }> = [
            { title: '等你', rows: rows.waiting },
            { title: '运行中', rows: rows.running },
            { title: '刚结束', rows: rows.recent },
        ];
        const total = groups.reduce((n, group) => n + group.rows.length, 0);
        if (total === 0) {
            this.contentEl.createDiv({
                cls: 'smartpi-task-board-empty',
                text: '现在没有运行中的任务',
            });
            return;
        }

        for (const group of groups) {
            if (group.rows.length === 0) continue;
            const section = this.contentEl.createDiv({ cls: 'smartpi-task-board-group' });
            section.createDiv({
                cls: 'smartpi-task-board-group-title',
                text: `${group.title} · ${group.rows.length}`,
            });
            for (const row of group.rows) {
                const rowEl = section.createDiv({
                    cls: 'smartpi-task-board-row',
                    text: formatTaskRow(row),
                });
                if (row.detached) rowEl.addClass('smartpi-task-board-row-detached');
                rowEl.addEventListener('click', () => {
                    this.options.onOpenRow(row);
                    this.close();
                });
            }
        }
    }

    onClose(): void {
        this.contentEl.empty();
    }
}
