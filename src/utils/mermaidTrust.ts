/**
 * Mermaid renderer / vault trust — the host/glue for Obsidian's own behavior.
 *
 * Obsidian 1.14.x implements the "Show Mermaid diagrams in notes" guard as a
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
 *
 * Obsidian 1.15+ replaced the Mermaid engine with Pele (`window.pele`) and
 * removed both the guard and the "Show Mermaid diagrams in notes" setting.
 * There is no trust flag to write: the renderer follows the vault theme and
 * ships its own zoom/pan. Detect the capability (`window.pele`), never the
 * version string — insider builds report arbitrary versions. On Pele we also
 * clear a flag left behind by an earlier 1.14 run, so the vault does not carry
 * a dead authorization bit forward.
 */
import type { App } from 'obsidian';

export const MERMAID_TRUST_KEY = 'mermaid-vault-trust';

/** The subset of App this module needs, so the logic is testable in Node. */
export interface MermaidTrustApp {
    loadLocalStorage?: (key: string) => unknown;
    saveLocalStorage?: (key: string, data: unknown | null) => void;
    workspace?: { trigger?: (name: string) => void };
}

/** The subset of `window` that tells us which Mermaid engine is live. */
export interface MermaidHostWindow {
    pele?: unknown;
}

/** The subset of `document` used for the early (pre-`window.pele`) probe. */
export interface MermaidHostDocument {
    querySelector?: (selector: string) => unknown;
}

export type MermaidRenderer = 'pele' | 'legacy';

/**
 * Capability probe for Obsidian 1.15+'s Pele renderer.
 *
 * `window.pele` is the public surface (render/parse/mount/enableZoom). During
 * plugin `onload` it can still be undefined because the engine module loads
 * with the app shell; the module's own `<script src="/lib/pele.min.js">` is
 * already in the document then, so that tag is the early signal. Neither is a
 * version string — insider builds report arbitrary versions.
 */
export function detectMermaidRenderer(
    win?: unknown,
    doc?: MermaidHostDocument,
): MermaidRenderer {
    const pele = (win as MermaidHostWindow | undefined)?.pele as
        | { render?: unknown; enableZoom?: unknown }
        | undefined;
    if (pele && typeof pele === 'object' && typeof pele.render === 'function') {
        return 'pele';
    }
    if (doc?.querySelector?.('script[src*="pele.min.js"]')) return 'pele';
    return 'legacy';
}

export function hasPeleRenderer(win?: unknown, doc?: MermaidHostDocument): boolean {
    return detectMermaidRenderer(win, doc) === 'pele';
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
 * Apply the visible setting.
 *
 * - Pele (1.15+): no guard exists, so nothing is written; a stale 1.14 flag is
 *   cleared. Always returns true — the caller must not show "unsupported".
 * - Legacy (≤1.14): writes/removes the vault-scoped trust flag. Returns false
 *   only when this Obsidian build has no vault-local-storage API (pre-1.8.7):
 *   the caller must say so instead of pretending trust was granted.
 */
export function applyMermaidTrust(
    app: MermaidTrustApp,
    enabled: boolean,
    win?: unknown,
    doc?: MermaidHostDocument,
): boolean {
    if (hasPeleRenderer(win, doc)) {
        if (mermaidTrustSupported(app) && readMermaidTrust(app)) {
            app.saveLocalStorage?.(MERMAID_TRUST_KEY, null);
            app.workspace?.trigger?.('post-processor-change');
        }
        return true;
    }
    if (!mermaidTrustSupported(app)) return false;
    const current = readMermaidTrust(app);
    if (current === enabled) return true;
    // null removes the key → Obsidian's own guard comes back.
    app.saveLocalStorage?.(MERMAID_TRUST_KEY, enabled ? true : null);
    app.workspace?.trigger?.('post-processor-change');
    return true;
}