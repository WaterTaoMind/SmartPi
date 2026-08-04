import { App, PluginSettingTab, Setting } from 'obsidian';
import { LLMPlugin } from '../core/LLMPlugin';

/**
 * SmartPi settings — Pi-related only.
 */
export class LLMSettingTab extends PluginSettingTab {
    constructor(app: App, private plugin: LLMPlugin) {
        super(app, plugin);
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl('h2', { text: 'SmartPi Settings' });

        const cfg = this.plugin.settings.piModeConfig;

        new Setting(containerEl)
            .setName('Enable SmartPi')
            .setDesc('Run the Pi coding agent as an RPC subprocess (requires the pi CLI).')
            .addToggle(toggle => toggle
                .setValue(cfg.enabled)
                .onChange(async (value) => {
                    cfg.enabled = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Pi Binary Path')
            .setDesc('Path to the pi executable. Leave "pi" to auto-resolve common locations / PATH.')
            .addText(text => text
                .setPlaceholder('pi')
                .setValue(cfg.piPath)
                .onChange(async (value) => {
                    cfg.piPath = value.trim() || 'pi';
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Provider')
            .setDesc('LLM provider for Pi (e.g., omniroute).')
            .addText(text => text
                .setPlaceholder('omniroute')
                .setValue(cfg.provider)
                .onChange(async (value) => {
                    if (value.trim().length > 0) {
                        cfg.provider = value.trim();
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl)
            .setName('Model')
            .setDesc('Model ID for Pi (provider-specific format).')
            .addText(text => text
                .setPlaceholder('baseten/deepseek-ai/DeepSeek-V4-Flash-0731')
                .setValue(cfg.model)
                .onChange(async (value) => {
                    if (value.trim().length > 0) {
                        cfg.model = value.trim();
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl)
            .setName('Session Directory')
            .setDesc('Where Pi stores session JSONL files. Empty = <vault>/.pi-sessions')
            .addText(text => text
                .setPlaceholder('<vault>/.pi-sessions')
                .setValue(cfg.sessionDir)
                .onChange(async (value) => {
                    cfg.sessionDir = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Attach Current Note')
            .setDesc('Explicitly include the open note (and selection) as Pi context. Off = no implicit note injection.')
            .addToggle(toggle => toggle
                .setValue(cfg.attachCurrentNote)
                .onChange(async (value) => {
                    cfg.attachCurrentNote = value;
                    await this.plugin.saveSettings();
                }));

        const info = containerEl.createDiv({ cls: 'setting-item-description' });
        info.style.cssText = `
            margin-top: 8px;
            padding: 8px 12px;
            background: var(--background-secondary);
            border-radius: 4px;
            font-size: 12px;
            color: var(--text-muted);
        `;
        info.innerHTML = `
            <strong>🥧 SmartPi</strong> runs the Pi coding agent (RPC) with vault tools.<br>
            System instructions come from your vault's <code>AGENTS.md</code> / <code>CLAUDE.md</code>, loaded natively by Pi.
        `;
    }
}
