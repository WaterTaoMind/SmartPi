import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import { LLMPlugin } from '../core/LLMPlugin';
import { AgentBackend } from '../core/types';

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
            .setDesc('Run the coding agent as an RPC subprocess.')
            .addToggle(toggle => toggle
                .setValue(cfg.enabled)
                .onChange(async (value) => {
                    cfg.enabled = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Agent Backend')
            .setDesc('Which agent CLI to spawn. "Pi" is the stable default. "Prime Agent" (experimental) adds RLM context-as-variable, recursive sub-agents, and self-improving harness.')
            .addDropdown(dropdown => dropdown
                .addOption('pi', 'Pi Agent')
                .addOption('prime', 'Prime Agent (experimental)')
                .setValue(cfg.agentBackend || 'pi')
                .onChange(async (value) => {
                    cfg.agentBackend = value as AgentBackend;
                    await this.plugin.saveSettings();
                    this.display(); // re-render to update descriptions
                }));

        const isPrime = (cfg.agentBackend || 'pi') === 'prime';
        const binName = isPrime ? 'prime-agent' : 'pi';

        new Setting(containerEl)
            .setName('Agent Binary Path')
            .setDesc(`Path to the ${binName} executable. Leave "${binName}" to auto-resolve common locations / PATH.`)
            .addText(text => text
                .setPlaceholder(binName)
                .setValue(cfg.piPath)
                .onChange(async (value) => {
                    cfg.piPath = value.trim() || binName;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Provider')
            .setDesc('LLM provider (e.g., omniroute).')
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
            .setDesc('Model ID (provider-specific format).')
            .addText(text => text
                .setPlaceholder('glm-5.3-flash')
                .setValue(cfg.model)
                .onChange(async (value) => {
                    if (value.trim().length > 0) {
                        cfg.model = value.trim();
                        await this.plugin.saveSettings();
                    }
                }));

        new Setting(containerEl)
            .setName('Session Directory')
            .setDesc(isPrime
                ? 'Where Prime Agent stores session JSONL files. Empty = ~/.prime/agent/sessions'
                : 'Where Pi stores session JSONL files. Empty = <vault>/.pi-sessions')
            .addText(text => text
                .setPlaceholder(isPrime ? '~/.prime/agent/sessions' : '<vault>/.pi-sessions')
                .setValue(cfg.sessionDir)
                .onChange(async (value) => {
                    cfg.sessionDir = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Attach Current Note')
            .setDesc('Explicitly include the open note (and selection) as agent context. Off = no implicit note injection.')
            .addToggle(toggle => toggle
                .setValue(cfg.attachCurrentNote)
                .onChange(async (value) => {
                    cfg.attachCurrentNote = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Stall Warn Seconds')
            .setDesc('Warn (status line + notifications) when a tool runs this long with zero events — tool execution is silent by protocol, so a stuck tool otherwise looks identical to a slow one. 0 disables. Advisory only: SmartPi never auto-aborts a running tool.')
            .addText(text => text
                .setPlaceholder('300')
                .setValue(String(cfg.stallWarnSeconds ?? 300))
                .onChange(async (value) => {
                    const seconds = parseInt(value.trim(), 10);
                    if (Number.isFinite(seconds) && seconds >= 0) {
                        cfg.stallWarnSeconds = seconds;
                        await this.plugin.saveSettings();
                    }
                }));

        // Chat font scale. Base sizes already follow Obsidian's Appearance
        // font settings - this slider only nudges the chat relative to them.
        const ui = this.plugin.settings.uiPrefs;
        const fontSetting = new Setting(containerEl)
            .setName('Chat Font Scale')
            .setDesc('Chat text size relative to your Obsidian font settings (85% - 150%). Applies live.');
        fontSetting.addSlider(slider => slider
            .setLimits(0.85, 1.5, 0.05)
            .setValue(ui.chatFontScale ?? 1)
            .setDynamicTooltip()
            .onChange(async (value) => {
                ui.chatFontScale = Math.round(value * 100) / 100;
                await this.plugin.saveSettings();
            }));
        fontSetting.addExtraButton(btn => btn
            .setIcon('reset')
            .setTooltip('Reset to 100%')
            .onClick(async () => {
                ui.chatFontScale = 1;
                await this.plugin.saveSettings();
                this.display();
            }));

        // ------------------------------------------------------------------
        // Briefer — inline per-turn cards (summary + Mermaid + 3 reply chips)
        // ------------------------------------------------------------------
        containerEl.createEl('h3', { text: 'Briefer' });
        const briefer = this.plugin.settings.briefer;

        new Setting(containerEl)
            .setName('Enable Briefer')
            .setDesc('每轮 assistant 回复后插入一张 inline 卡（摘要 + 结构图 + 3 条下一句建议）。关闭后停止生成新卡，已有卡保留为只读历史。')
            .addToggle(toggle => toggle
                .setValue(briefer.enabled)
                .onChange(async (value) => {
                    briefer.enabled = value;
                    await this.plugin.saveSettings();
                }));

        const nativePele = this.plugin.usesNativePele();
        new Setting(containerEl)
            .setName('Mermaid 图表渲染')
            .setDesc(nativePele
                ? 'Obsidian 1.15+ 使用原生 Pele 渲染（跟随本 vault 主题，内置缩放/平移）；已移除授权 guard，无需写入 trust。'
                : '仅为本 vault 预置 Obsidian 的 Mermaid trust（写作 mermaid-vault-trust），不修改其他插件或全局设置。关闭后恢复 Obsidian 自带的图表授权提示；新卡即时生效，旧卡可点「重试渲染」。')
            .setDisabled(nativePele)
            .addToggle(toggle => toggle
                .setValue(nativePele || this.plugin.settings.brieferMermaidTrust !== false)
                .setDisabled(nativePele)
                .onChange(async (value) => {
                    if (nativePele) return;
                    this.plugin.settings.brieferMermaidTrust = value;
                    await this.plugin.saveSettings();
                    if (!this.plugin.applyMermaidTrustSetting()) {
                        new Notice('当前 Obsidian 版本不支持 vault 级 Mermaid trust（需 1.8.7+）；图仍会在需要时显示“查看源码/重试”。');
                    }
                }));

        new Setting(containerEl)
            .setName('Summary Model')
            .setDesc('生成每轮 summary + Mermaid 的模型（不带 --cid，独立调用）。')
            .addText(text => text
                .setPlaceholder('gemini-3-8-flash')
                .setValue(briefer.summaryModel)
                .onChange(async (value) => {
                    if (!value.trim()) return;
                    briefer.summaryModel = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Decision Model')
            .setDesc('生成 3 段决策解释 + 2–3 条 chips 的模型（每个 conversation 一个连续 --cid 会话，与 summary 独立并行）。')
            .addText(text => text
                .setPlaceholder('gemini-3-8-flash')
                .setValue(briefer.decisionModel)
                .onChange(async (value) => {
                    if (!value.trim()) return;
                    briefer.decisionModel = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Fallback Model')
            .setDesc('Summary 或 decision 槽位失败时依次尝试的兜底模型。')
            .addText(text => text
                .setPlaceholder('agnes-2.5-flash')
                .setValue(briefer.fallbackModel)
                .onChange(async (value) => {
                    if (!value.trim()) return;
                    briefer.fallbackModel = value.trim();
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
        info.innerHTML = isPrime
            ? `<strong>⚡ Prime Agent</strong> (experimental) — self-improving RLM harness built on pi.<br>
               Context-as-variable, recursive sub-agents, /refine self-improvement.<br>
               Sessions in <code>~/.prime/agent/sessions</code>.`
            : `<strong>🥧 SmartPi</strong> runs the Pi coding agent (RPC) with vault tools.<br>
               System instructions come from your vault's <code>AGENTS.md</code> / <code>CLAUDE.md</code>, loaded natively by Pi.`;
    }
}
