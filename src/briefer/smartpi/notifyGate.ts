/**
 * Completion-notification gate (2026-12-07 fix 2, policy B: focus-aware).
 *
 * The old adapter notified from the run's success path, i.e. BEFORE the
 * Briefer (summary → diagram → decision) had landed. A user summoned by that
 * notification came back to an unfinished card.
 *
 * Rule: only a notification that can actually REACH the user is delayed.
 *   - `decideNotify('completion', ctx) === 'none'` → the human is looking at
 *     this panel; stay silent and let the card update progressively.
 *   - `'notice'` / `'os'` → wait until summary + diagram + decision are all
 *     ready (readyAt), then notify ONCE.
 *   - The focus context is re-read at evaluation time: someone who returns to
 *     the panel while waiting is no longer interrupted.
 *   - Limit: past `LIMITS.briefReadyTimeoutMs` the brief is treated as
 *     terminal-fallback and the notification is allowed — never "notify
 *     forever" / "never notify".
 *
 * Pure module (no Obsidian/DOM), so `scripts/briefer-notify-gate-test.mjs`
 * can drive it with a fake timeline. The notification POLICY itself is
 * reused, not re-implemented: {@link decideNotify}.
 */
import { BriefReadyState, LIMITS } from '../core/types';
import { decideNotify, NotifyChannel, NotifyContext } from '../../ui/notificationPolicy';

export type CompletionGateAction = 'wait' | 'notify' | 'silent' | 'already-notified';

export interface CompletionGateResult {
    action: CompletionGateAction;
    channel: NotifyChannel;
    /** Set exactly when `action === 'notify'`. */
    notificationAt: number | null;
    reason: 'not-ready' | 'ready' | 'timeout' | 'none-focused' | 'duplicate';
}

export interface CompletionGateInput {
    messageId: string;
    /** Run settle time — the moment the notification used to fire. */
    settleAt: number;
    /** Readiness of this turn's card (provisional paint is NOT ready). */
    ready: BriefReadyState;
    /** FRESH focus context at evaluation time (policy B). */
    ctx: NotifyContext;
    now: number;
}

export class CompletionGate {
    /** One notification per durable assistant message id. */
    private notified = new Set<string>();

    hasNotified(messageId: string): boolean {
        return this.notified.has(messageId);
    }

    evaluate(input: CompletionGateInput): CompletionGateResult {
        const { messageId, settleAt, ready, ctx, now } = input;
        if (this.notified.has(messageId)) {
            return { action: 'already-notified', channel: 'none', notificationAt: null, reason: 'duplicate' };
        }
        const channel = decideNotify('completion', ctx);
        const allReady = !!(ready.summaryReady && ready.diagramReady && ready.decisionReady && ready.terminal);
        const timedOut = now - settleAt >= LIMITS.briefReadyTimeoutMs;

        if (!allReady && !timedOut) {
            // Still generating. Even 'none' stays "wait": the caller keeps
            // painting progressive updates; the next state change re-evaluates.
            return { action: 'wait', channel, notificationAt: null, reason: 'not-ready' };
        }
        if (channel === 'none') {
            // The human is on the panel (or came back while waiting): no ping,
            // the finished card is already in front of them.
            return { action: 'silent', channel, notificationAt: null, reason: 'none-focused' };
        }
        this.notified.add(messageId);
        return {
            action: 'notify',
            channel,
            notificationAt: now,
            reason: allReady ? 'ready' : 'timeout',
        };
    }
}

export interface ImmediateCompletionPlan {
    channel: NotifyChannel;
    notificationAt: number | null;
}

/**
 * Original notification path for runs with no Briefer work in flight
 * (Briefer disabled, no final text, no run). No reason to delay.
 */
export function planImmediateCompletion(ctx: NotifyContext, now: number): ImmediateCompletionPlan {
    const channel = decideNotify('completion', ctx);
    return {
        channel,
        notificationAt: channel === 'none' ? null : now,
    };
}

/** Convenience for hosts that only need "should this wait?". */
export function shouldDeferCompletion(ctx: NotifyContext): boolean {
    return decideNotify('completion', ctx) !== 'none';
}