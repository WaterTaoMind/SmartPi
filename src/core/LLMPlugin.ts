import { Plugin } from 'obsidian';
import { LLMPluginSettings, DEFAULT_SETTINGS } from './types';
import { LLMView } from '../ui/LLMView';
import { LLMSettingTab } from '../ui/SettingsTab';
import { StyleManager } from '../ui/styles/StyleManager';
import { LLMService } from '../services/LLMService';
import { configureLogger } from '../utils/smartLogger';

/**
 * SmartPi — Pi-only Obsidian plugin.
 * Fork of the LLM integration plugin, reduced to the single Pi mode.
 */
export class LLMPlugin extends Plugin {
    settings: LLMPluginSettings;
    llmService: LLMService;
    private styleManager: StyleManager;

    async onload() {
        await this.loadSettings();

        this.styleManager = new StyleManager();
        this.llmService = new LLMService(this.settings, this.app);

        this.addSettingTab(new LLMSettingTab(this.app, this));
        this.registerView('llm-view', (leaf) => new LLMView(leaf, this));
        this.addRibbonIcon('bot', 'SmartPi', () => this.activateView());
        this.addCommand({
            id: 'open-smartpi',
            name: 'Open SmartPi',
            callback: () => this.activateView(),
        });

        this.styleManager.applyStyles();

        if (this.app.workspace.layoutReady) {
            this.initLeaf();
        } else {
            this.app.workspace.onLayoutReady(this.initLeaf.bind(this));
        }
    }

    async onunload() {
        this.llmService.shutdown();
        this.styleManager.removeStyles();
    }

    async loadSettings() {
        const loaded = await this.loadData();
        this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
        this.settings.piModeConfig = Object.assign(
            {},
            DEFAULT_SETTINGS.piModeConfig,
            loaded?.piModeConfig
        );
        configureLogger({ debug: false });
    }

    async saveSettings() {
        await this.saveData(this.settings);
        this.llmService.updateSettings(this.settings);
    }

    public getLLMService(): LLMService {
        return this.llmService;
    }

    private initLeaf(): void {
        if (this.app.workspace.getLeavesOfType('llm-view').length) {
            return;
        }
        const leaf = this.app.workspace.getRightLeaf(false);
        if (leaf) {
            leaf.setViewState({ type: 'llm-view', active: true });
        }
    }

    async activateView() {
        this.app.workspace.detachLeavesOfType('llm-view');
        const leaf = this.app.workspace.getRightLeaf(false);
        if (leaf) {
            await leaf.setViewState({ type: 'llm-view', active: true });
            this.app.workspace.revealLeaf(
                this.app.workspace.getLeavesOfType('llm-view')[0]
            );
        }
    }
}
