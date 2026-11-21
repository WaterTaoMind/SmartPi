import { App, FuzzySuggestModal, Notice } from 'obsidian';
import { AgentModelInfo, AgentThinkingLevel } from '../core/types';

/**
 * Model switcher over the agent's LIVE catalog (get_available_models RPC)
 * - same fuzzy-picker grammar as the other pickers. Choosing a model calls
 * set_model on the live process (no respawn; takes effect on the next
 * turn) and hands the choice back for persistence.
 *
 * Reasoning models additionally offer a thinking-tier follow-up prompt
 * (set_thinking_level); non-reasoning models skip it.
 */
export class ModelPickerModal extends FuzzySuggestModal<AgentModelInfo> {
    constructor(
        app: App,
        private models: AgentModelInfo[],
        private currentProvider: string,
        private currentModel: string,
        private onChoose: (model: AgentModelInfo) => void,
    ) {
        super(app);
        this.setPlaceholder('切换模型…（输入名称过滤）');
    }

    getItems(): AgentModelInfo[] {
        return this.models;
    }

    getItemText(m: AgentModelInfo): string {
        const ctx = m.contextWindow ? ` ${Math.round(m.contextWindow / 1000)}k` : '';
        const r = m.reasoning ? ' reasoning' : '';
        const vision = this.supportsImages(m) ? ' 图片' : '';
        return `${m.provider}/${m.id} ${m.name ?? ''}${ctx}${r}${vision}`;
    }

    /** Catalog says this model accepts image input. */
    private supportsImages(m: AgentModelInfo): boolean {
        return Array.isArray(m.input) && m.input.indexOf('image') >= 0;
    }

    onChooseItem(m: AgentModelInfo): void {
        this.onChoose(m);
    }

    renderSuggestion(match: { item: AgentModelInfo }, el: HTMLElement): void {
        const m = match.item;
        const isCurrent = m.provider === this.currentProvider && m.id === this.currentModel;
        const item = el.createDiv({ cls: 'llm-model-picker-item' });
        const title = item.createDiv({ cls: 'llm-model-picker-name' });
        if (isCurrent) {
            title.createSpan({ cls: 'llm-model-picker-current', text: '● ' });
        }
        title.createSpan({ text: `${m.provider}/${m.id}` });
        const desc: string[] = [];
        if (m.name) desc.push(m.name);
        if (m.contextWindow) desc.push(`${Math.round(m.contextWindow / 1000)}k ctx`);
        if (m.reasoning) desc.push('reasoning');
        // The image gate points here ("换一个支持图片的模型") — make vision
        // capability readable without opening each model.
        if (this.supportsImages(m)) desc.push('图片');
        if (desc.length) {
            item.createDiv({ cls: 'llm-model-picker-desc', text: desc.join(' · ') });
        }
    }
}

/**
 * Thinking-tier picker (set_thinking_level RPC) - shown after switching to
 * a reasoning model. Simple FuzzySuggestModal over the tier list.
 */
export class ThinkingLevelPickerModal extends FuzzySuggestModal<AgentThinkingLevel> {
    constructor(
        app: App,
        levels: AgentThinkingLevel[],
        private onChoose: (level: AgentThinkingLevel) => void,
    ) {
        super(app);
        this.setPlaceholder('选择思考强度…');
        // FuzzySuggestModal needs an item list; tiers are few so no extra state.
        this.levels = levels;
    }

    private levels: AgentThinkingLevel[];

    getItems(): AgentThinkingLevel[] {
        return this.levels;
    }

    getItemText(level: AgentThinkingLevel): string {
        return level;
    }

    onChooseItem(level: AgentThinkingLevel): void {
        this.onChoose(level);
    }
}

/** Convenience: notice for a completed model switch. */
export function noticeModelSwitched(m: AgentModelInfo): void {
    new Notice(`已切换模型：${m.provider}/${m.id}（下一轮生效）`);
}
