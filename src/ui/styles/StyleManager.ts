/**
 * StyleManager — injects styles that cannot live in styles.css.
 *
 * Only MCP settings-tab styles remain here (settings UI is rendered
 * in Obsidian's settings modal, outside the chat view's stylesheet scope).
 * All chat-view styles are owned by styles.css (single source of truth).
 */
export class StyleManager {
    private styleElements: HTMLStyleElement[] = [];

    applyStyles() {
        this.addMCPSettingsStyles();
    }

    removeStyles() {
        this.styleElements.forEach(el => el.remove());
        this.styleElements = [];
    }

    private addMCPSettingsStyles() {
        const styleEl = this.createStyleElement('llm-mcp-styles', `
            .mcp-server-list {
                margin: 1em 0;
            }

            .mcp-server-item {
                border: 1px solid var(--background-modifier-border);
                border-radius: 6px;
                padding: 1em;
                margin: 0.5em 0;
                background: var(--background-secondary);
            }

            .mcp-server-header {
                margin-bottom: 1em;
                padding-bottom: 0.5em;
                border-bottom: 1px solid var(--background-modifier-border);
            }

            .mcp-server-status-enabled {
                color: var(--text-success);
                font-size: 0.9em;
            }

            .mcp-server-status-disabled {
                color: var(--text-muted);
                font-size: 0.9em;
            }

            .mcp-server-status-connected {
                color: var(--color-green);
                font-size: 0.9em;
                font-weight: bold;
            }

            .mcp-server-status-connecting {
                color: var(--color-orange);
                font-size: 0.9em;
            }

            .mcp-server-status-error {
                color: var(--color-red);
                font-size: 0.9em;
            }

            .mcp-server-status-disconnected {
                color: var(--text-muted);
                font-size: 0.9em;
            }

            .mcp-tools-count {
                color: var(--text-accent);
                font-size: 0.8em;
                font-style: italic;
            }

            .mcp-server-item hr {
                margin: 1em 0;
                border: none;
                border-top: 1px solid var(--background-modifier-border);
            }

            .mcp-server-item .setting-item {
                border: none;
                padding: 0.5em 0;
            }

            .mcp-server-item .setting-item:last-child {
                border-bottom: none;
            }

            .mcp-server-actions {
                display: flex;
                gap: 0.5em;
                margin-top: 1em;
                padding-top: 1em;
                border-top: 1px solid var(--background-modifier-border);
            }

            .mcp-server-actions button {
                padding: 0.5em 1em;
                border-radius: 4px;
                border: 1px solid var(--background-modifier-border);
                background: var(--background-primary);
                color: var(--text-normal);
                cursor: pointer;
                font-size: 0.9em;
            }

            .mcp-server-actions button:hover {
                background: var(--background-modifier-hover);
            }

            .mcp-server-actions button:disabled {
                opacity: 0.5;
                cursor: not-allowed;
            }

            .mcp-server-actions button.mod-cta {
                background: var(--interactive-accent);
                color: var(--text-on-accent);
                border-color: var(--interactive-accent);
            }

            .mcp-server-actions button.mod-warning {
                background: var(--color-red);
                color: white;
                border-color: var(--color-red);
            }
        `);
        this.styleElements.push(styleEl);
    }

    private createStyleElement(id: string, css: string): HTMLStyleElement {
        const styleEl = document.createElement('style');
        styleEl.id = id;
        styleEl.textContent = css;
        document.head.appendChild(styleEl);
        return styleEl;
    }
}
