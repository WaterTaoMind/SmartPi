/**
 * Chip click semantics for the inline card.
 *
 * The adapter paints `BrieferCardRenderModel`; ALL ordering/primary/disabled
 * rules live in history.ts, and this module is the single place that turns a
 * click into composer text. Chips are reply-only: replace, never append,
 * never submit, never steer (task card 验收 4).
 */
import { BrieferCardRenderModel } from './history';

export interface ChipClickResult {
    nextInput: string;
    shouldSubmit: false;
    suggestionId: string | null;
    applied: boolean;
    /** True when the composer content was REPLACED (never appended). */
    replace: true;
}

/**
 * Click one chip. Disabled (stale/read-only) chips are a strict no-op;
 * out-of-range indexes are a no-op too.
 */
export function applyChipClick(
    model: BrieferCardRenderModel,
    index: number,
    currentInput: string,
): ChipClickResult {
    const chip = model.suggestions[index];
    if (!chip || chip.disabled) {
        return { nextInput: currentInput, shouldSubmit: false, suggestionId: null, applied: false, replace: true };
    }
    // Click fills the COMPLETE text. `text`/`displayText` is only a 2-line
    // presentation clamp — filling it would silently drop the tail.
    return {
        nextInput: chip.fullText,
        shouldSubmit: false,
        suggestionId: chip.id,
        applied: true,
        replace: true,
    };
}

/** Stable identity for one card. Explicitly NOT a timestamp. */
export function cardKey(conversationId: string, messageId: string | null): string {
    return `${conversationId}::${messageId || 'none'}`;
}