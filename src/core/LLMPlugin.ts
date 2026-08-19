import { Plugin } from 'obsidian';
import { LLMPluginSettings, DEFAULT_SETTINGS } from './types';
import { LLMView } from '../ui/LLMView';
import { LLMSettingTab } from '../ui/SettingsTab';
import { StyleManager } from '../ui/styles/StyleManager';
import { LLMService } from '../services/LLMService';
import { SessionStore } from '../sessions/SessionStore';
import { configureLogger } from '../utils/smartLogger';

/**
 * SmartPi — Pi-only Obsidian plugin.
 * Fork of the LLM integration plugin, reduced to the single Pi mode.
 */
export class LLMPlugin extends Plugin {
    settings: LLMPluginSettings;
    llmService: LLMService;
    sessionStore: SessionStore;
    private styleManager: StyleManager;

    async onload() {
        await this.loadSettings();

        this.styleManager = new StyleManager();
        this.llmService = new LLMService(this.settings, this.app);
        this.sessionStore = new SessionStore(this);

        // Reattach to the conversation the user was in (per backend), so a
        // restart continues it instead of whichever jsonl is newest on disk.
        const lastActive = this.sessionStore.getLastActive(
            this.settings.piModeConfig.agentBackend || 'pi'
        );
        if (lastActive) {
            this.llmService.seedSessionId(lastActive);
        }

        this.addSettingTab(new LLMSettingTab(this.app, this));
        this.registerView('llm-view', (leaf) => new LLMView(leaf, this));
        this.addRibbonIcon('bot', 'SmartPi', () => this.activateView());
        this.addCommand({
            id: 'open-smartpi',
            name: 'Open SmartPi',
            callback: () => this.activateView(),
        });
        this.addCommand({
            id: 'open-conversation',
            name: '打开对话…',
            callback: () => this.openConversationPicker(),
        });
        // Command bridge (get_commands RPC): every extension command, prompt
        // template and skill command the agent exposes becomes reachable from
        // the Obsidian palette - zero per-command registration.
        this.addCommand({
            id: 'run-agent-command',
            name: '运行 agent 命令…',
            callback: () => this.openCommandPicker(),
        });
        // Model switcher (set_model RPC): live switch, no respawn.
        this.addCommand({
            id: 'switch-model',
            name: '切换模型…',
            callback: () => this.openModelPicker(),
        });
        this.addCommand({
            id: 'new-session',
            name: 'SmartPi: New session (clear conversation context)',
            callback: () => {
                const leaf = this.app.workspace.getLeavesOfType('llm-view')[0];
                const view = leaf?.view;
                if (view instanceof LLMView) {
                    view.confirmAndResetSession();
                } else {
                    // Panel not open: reveal it first so the confirm modal has context.
                    this.activateView().then(() => {
                        const v = this.app.workspace.getLeavesOfType('llm-view')[0]?.view;
                        if (v instanceof LLMView) v.confirmAndResetSession();
                    });
                }
            },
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
        this.settings.conversations = Object.assign(
            {},
            DEFAULT_SETTINGS.conversations,
            loaded?.conversations
        );
        this.settings.uiPrefs = Object.assign(
            {},
            DEFAULT_SETTINGS.uiPrefs,
            loaded?.uiPrefs
        );
        configureLogger({ debug: false });
    }

    async saveSettings() {
        await this.saveData(this.settings);
        this.llmService.updateSettings(this.settings);
        // Live-apply UI prefs (font scale) to any open chat view - no reload.
        this.app.workspace.getLeavesOfType('llm-view').forEach((leaf) => {
            const view = leaf.view;
            if (view instanceof LLMView) {
                view.applyChatFontScale();
            }
        });
    }

    public getLLMService(): LLMService {
        return this.llmService;
    }

    /**
     * Open the conversation quick-switcher. Reveals an existing view instead
     * of recreating it (activateView detaches leaves, which would wipe the
     * visible chat for no reason).
     */
    private async openConversationPicker() {
        let view = this.app.workspace.getLeavesOfType('llm-view')[0]?.view;
        if (!(view instanceof LLMView)) {
            await this.activateView();
            view = this.app.workspace.getLeavesOfType('llm-view')[0]?.view;
        }
        if (view instanceof LLMView) {
            view.openConversationPicker();
        }
    }

    /** Open the agent-command picker (same reveal-not-recreate pattern). */
    private async openCommandPicker() {
        let view = this.app.workspace.getLeavesOfType('llm-view')[0]?.view;
        if (!(view instanceof LLMView)) {
            await this.activateView();
            view = this.app.workspace.getLeavesOfType('llm-view')[0]?.view;
        }
        if (view instanceof LLMView) {
            await view.openCommandPicker();
        }
    }

    /** Open the model switcher (same reveal-not-recreate pattern). */
    private async openModelPicker() {
        let view = this.app.workspace.getLeavesOfType('llm-view')[0]?.view;
        if (!(view instanceof LLMView)) {
            await this.activateView();
            view = this.app.workspace.getLeavesOfType('llm-view')[0]?.view;
        }
        if (view instanceof LLMView) {
            await view.openModelPicker();
        }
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
