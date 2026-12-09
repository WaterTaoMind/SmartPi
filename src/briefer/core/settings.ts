/**
 * Briefer settings — pure normalization + model-pool derivation.
 *
 * Exactly four user-facing fields (task card 范围 3 / 验收 7). The host
 * persists the raw object in plugin data; every read goes through
 * normalizeBrieferSettings so a partial/legacy data.json still yields a
 * complete, valid object.
 */
import { BrieferSettings } from './types';

export const DEFAULT_BRIEFER_SETTINGS: BrieferSettings = {
    enabled: true,
    // Prompt2 (2026-12-09): gemini-3-8-flash for both independent jobs;
    // agnes-2.5-flash is the single fallback.
    summaryModel: 'gemini-3-8-flash',
    decisionModel: 'gemini-3-8-flash',
    fallbackModel: 'agnes-2.5-flash',
};

function text(value: unknown, fallback: string): string {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

/** Never throws; unknown/partial input fills every missing field. */
export function normalizeBrieferSettings(raw: unknown): BrieferSettings {
    const input = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    return {
        enabled: input.enabled === undefined ? DEFAULT_BRIEFER_SETTINGS.enabled : !!input.enabled,
        summaryModel: text(input.summaryModel, DEFAULT_BRIEFER_SETTINGS.summaryModel),
        decisionModel: text(input.decisionModel, DEFAULT_BRIEFER_SETTINGS.decisionModel),
        fallbackModel: text(input.fallbackModel, DEFAULT_BRIEFER_SETTINGS.fallbackModel),
    };
}

/** Dedupe while preserving order (primary first, fallback last). */
export function modelPool(primary: string, fallback: string): string[] {
    const pool: string[] = [];
    for (const model of [primary, fallback]) {
        const value = (model || '').trim();
        if (value && pool.indexOf(value) < 0) pool.push(value);
    }
    return pool.length > 0 ? pool : [DEFAULT_BRIEFER_SETTINGS.fallbackModel];
}

/**
 * Disable stops NEW generation only: existing cards stay visible and
 * read-only (task card 验收 7). Kept pure so the settings test can assert it.
 */
export function shouldGenerateCard(settings: BrieferSettings, conversationId: string | null, messageId: string | null): boolean {
    return !!(settings.enabled && conversationId && messageId);
}