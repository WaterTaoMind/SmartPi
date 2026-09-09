import type { AgentCommand } from '../../core/types';

/**
 * Inline slash-command suggestion popup for the chat textarea.
 *
 * DOM layer only — candidate computation comes from the pure functions in
 * `../commandSuggest`; this class renders, tracks selection, and reports
 * picks. It NEVER steals focus from the textarea: keyboard events are routed
 * here by InputArea while the textarea holds focus, and rows preventDefault
 * on mousedown so clicking does not blur the input either.
 *
 * Anchored to the input box: opens below the textarea, flipping above when
 * the viewport has no room (the chat dock sits at the window bottom).
 */
export class CommandSuggestPopup {
    private el: HTMLElement | null = null;
    private items: AgentCommand[] = [];
    private selectedIndex = 0;
    private listEl: HTMLElement | null = null;

    /** Fires when the user commits a row (click). Insertion itself is InputArea's job. */
    public onPick: (command: AgentCommand) => void = () => {};

    isOpen(): boolean {
        return this.el !== null;
    }

    getSelected(): AgentCommand | null {
        return this.items[this.selectedIndex] ?? null;
    }

    /**
     * Show (or re-render) the popup for `items`, anchored to `anchor` — the
     * textarea's bounding rect. Selection resets to the first candidate:
     * each keystroke re-filters, and the top hit is the intended default.
     */
    show(items: AgentCommand[], anchor: DOMRect): void {
        if (items.length === 0) {
            this.hide();
            return;
        }
        this.items = items;
        this.selectedIndex = 0;
        this.render();
        this.position(anchor);
    }

    hide(): void {
        this.el?.remove();
        this.el = null;
        this.listEl = null;
        this.items = [];
        this.selectedIndex = 0;
    }

    /** Up with wrap-around (the list is a ring, like Obsidian's switcher). */
    moveUp(): void {
        if (this.items.length === 0) return;
        this.selectedIndex = (this.selectedIndex - 1 + this.items.length) % this.items.length;
        this.render();
    }

    moveDown(): void {
        if (this.items.length === 0) return;
        this.selectedIndex = (this.selectedIndex + 1) % this.items.length;
        this.render();
    }

    destroy(): void {
        this.hide();
    }

    private render(): void {
        const isNew = this.el === null;
        if (isNew) {
            const el = document.body.createDiv({ cls: 'llm-command-suggest' });
            // Keep focus in the textarea: mousedown default would blur it.
            el.addEventListener('mousedown', (e) => e.preventDefault());
            this.el = el;
        }
        const el = this.el as HTMLElement;
        el.empty();
        this.items.forEach((command, index) => {
            const row = el.createDiv({
                cls: `llm-command-suggest-item${index === this.selectedIndex ? ' is-selected' : ''}`,
            });
            const title = row.createDiv({ cls: 'llm-command-suggest-title' });
            title.createSpan({ cls: 'llm-command-suggest-name', text: `/${command.name}` });
            title.createSpan({ cls: 'llm-command-suggest-source', text: command.source });
            if (command.description) {
                row.createDiv({ cls: 'llm-command-suggest-desc', text: command.description });
            }
            row.addEventListener('mousedown', (e) => e.preventDefault());
            row.addEventListener('click', () => this.pick(command));
            if (index === this.selectedIndex) {
                // Keep the cursor-visible row inside the scrollable list.
                row.scrollIntoView({ block: 'nearest' });
            }
        });
    }

    private pick(command: AgentCommand): void {
        this.onPick(command);
    }

    private position(anchor: DOMRect): void {
        const el = this.el;
        if (!el) return;
        el.style.display = 'block'; // ensure measurable
        el.style.left = `${anchor.left}px`;
        el.style.width = `${Math.max(anchor.width, 280)}px`;
        el.style.maxHeight = '260px';
        const below = anchor.bottom + 4;
        if (below + el.offsetHeight <= window.innerHeight) {
            el.style.top = `${below}px`;
        } else {
            // Flip above the input near the window bottom (docked chat).
            el.style.top = `${Math.max(4, anchor.top - el.offsetHeight - 4)}px`;
        }
    }
}
