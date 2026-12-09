/**
 * Mermaid vault trust — the host/glue for Obsidian's own guard.
 *
 * Obsidian 1.14.5 implements the "Show Mermaid diagrams in notes" guard as a
 * VAULT-SCOPED local-storage flag:
 *
 *   app.loadLocalStorage('mermaid-vault-trust')  // true | null
 *   app.saveLocalStorage('mermaid-vault-trust', true | null)
 *   app.workspace.trigger('post-processor-change') // re-render open blocks
 *
 * `App.loadLocalStorage` / `saveLocalStorage` are documented as
 * "vault-specific" (obsidian.d.ts, since 1.8.7), so this never touches other
 * vaults, other plugins, or global Obsidian settings. We do NOT bypass the
 * renderer: with trust off Obsidian draws its normal `.mermaid-wrapper
 * .is-guarded` card, and the plugin's visible setting can turn that back on.
 */
import type { App } from 'obsidian';

export const MERMAID_TRUST_KEY = 'mermaid-vault-trust';

/** The subset of App this module needs, so the logic is testable in Node. */
export interface MermaidTrustApp {
    loadLocalStorage?: (key: string) => unknown;
    saveLocalStorage?: (key: string, data: unknown | null) => void;
    workspace?: { trigger?: (name: string) => void };
}

export function mermaidTrustSupported(app: MermaidTrustApp): boolean {
    return typeof app.loadLocalStorage === 'function'
        && typeof app.saveLocalStorage === 'function';
}

export function readMermaidTrust(app: MermaidTrustApp): boolean {
    if (!mermaidTrustSupported(app)) return false;
    return app.loadLocalStorage?.(MERMAID_TRUST_KEY) === true;
}

/**
 * Apply the visible setting. Returns `false` when this Obsidian build has no
 * vault-local-storage API (pre-1.8.7): the caller must say so instead of
 * pretending trust was granted (验收 1).
 */
export function applyMermaidTrust(app: MermaidTrustApp, enabled: boolean): boolean {
    if (!mermaidTrustSupported(app)) return false;
    const current = readMermaidTrust(app);
    if (current === enabled) return true;
    // null removes the key → Obsidian's own guard comes back.
    app.saveLocalStorage?.(MERMAID_TRUST_KEY, enabled ? true : null);
    app.workspace?.trigger?.('post-processor-change');
    return true;
}