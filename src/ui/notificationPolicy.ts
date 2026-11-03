/**
 * Notification routing policy — pure logic, no Obsidian / DOM / network.
 *
 * Why this exists (2026-11-03, Super-agent 借鉴 P0+P1): with several panels
 * running at once, every alert used to make the same binary choice
 * (`document.hasFocus()` → Notice, else OS notification) and every OS
 * notification clicked back to whichever panel happened to be active. The
 * policy belongs to the panel that raised it, and "how loud" depends on
 * whether the human is already looking at THAT panel:
 *
 * - completion: pure courtesy — silent when the panel is visible, active and
 *   the app has focus; an in-app Notice when you are in Obsidian but on
 *   another tab; an OS notification when you are away.
 * - decision / stall / failure: never silent. They block or break work, so
 *   the weakest channel is a Notice.
 *
 * Kept as a pure module so the spec can be exercised offline
 * (scripts/notification-policy-test.mjs) without an Obsidian runtime.
 */

export type NotifyKind = 'completion' | 'decision' | 'stall' | 'failure';

export type NotifyChannel = 'none' | 'notice' | 'os';

export interface NotifyContext {
    /** `document.hasFocus()` — is the Obsidian window the frontmost app? */
    docHasFocus: boolean;
    /**
     * Is THIS panel's DOM actually rendered? Must not be derived from
     * `activeLeaf`: a visible sidebar tab is not necessarily the active leaf.
     */
    panelVisible: boolean;
    /** Is THIS panel's leaf the workspace's active leaf? */
    panelActive: boolean;
}

export interface DecisionEscalationInput {
    pendingMs: number;
    docHasFocus: boolean;
    panelVisible: boolean;
    panelActive: boolean;
    alreadyEscalated: boolean;
}

/** 5 minutes: long enough that a reader mid-paragraph is not nagged. */
export const DECISION_ESCALATE_MS = 5 * 60 * 1000;

export function decideNotify(kind: NotifyKind, ctx: NotifyContext): NotifyChannel {
    if (kind === 'completion') {
        if (ctx.panelVisible && ctx.panelActive && ctx.docHasFocus) return 'none';
        if (ctx.panelVisible && ctx.docHasFocus) return 'notice';
        return 'os';
    }
    // decision / stall / failure — the agent is blocked or broken.
    if (ctx.panelVisible && ctx.docHasFocus) return 'notice';
    return 'os';
}

/**
 * Re-ping ONCE when a decision card has been waiting ≥ 5 minutes AND the
 * human is demonstrably not on this panel. Someone staring at the card is
 * never nagged (even a passive reader); the `alreadyEscalated` latch keeps
 * it to a single reminder per card — this policy never answers for the user.
 */
export function shouldEscalateDecision(p: DecisionEscalationInput): boolean {
    if (p.pendingMs < DECISION_ESCALATE_MS) return false;
    if (p.alreadyEscalated) return false;
    if (p.docHasFocus && p.panelVisible && p.panelActive) return false;
    return true;
}
