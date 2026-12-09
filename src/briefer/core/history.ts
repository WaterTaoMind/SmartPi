/**
 * Per-turn card history — the pure model behind the inline UI.
 *
 * Rules (task card 已定决策 2/3/5/6):
 * - state keeps EVERY turn; the chat renders only the newest `uiWindow` (50)
 * - exactly one card is latest; latest is active, every older card read-only
 * - at most one card is expanded; newest auto-expands unless the user picked
 *   another card this session
 *
 * No Obsidian, no DOM. The adapter paints these models and owns collapse
 * state; every ordering/primary/read-only decision lives here.
 */
import {
    BriefReadyState,
    BrieferConversationState,
    BrieferSettings,
    BrieferTurnCard,
    BRIEF_VERSION,
    DecisionExplanation,
    DecisionSuggestion,
    LIMITS,
    TurnDiagram,
} from './types';
import { DEFAULT_BRIEFER_SETTINGS, normalizeBrieferSettings } from './settings';
import { charLength, stripInlineMarkdown, suggestionDisplayText } from './text';

export const UI_WINDOW = LIMITS.uiWindow;

/** Newest `window` cards, order preserved (oldest→newest within the window). */
export function visibleCards(all: BrieferTurnCard[], window: number = UI_WINDOW): BrieferTurnCard[] {
    if (!Array.isArray(all) || all.length === 0) return [];
    const size = Number.isFinite(window) && window > 0 ? Math.floor(window) : UI_WINDOW;
    return all.slice(Math.max(0, all.length - size));
}

/** True only for the newest card in the list. */
export function isLatestCard(cards: BrieferTurnCard[], messageId: string | null | undefined): boolean {
    if (!cards || cards.length === 0 || !messageId) return false;
    return cards[cards.length - 1].messageId === messageId;
}

/** Older cards are read-only history (chips disabled/hidden). */
export function isCardReadOnly(cards: BrieferTurnCard[], messageId: string | null | undefined): boolean {
    return !isLatestCard(cards, messageId);
}

/**
 * At most one expanded card. `preferred` wins when it is still visible;
 * otherwise the newest card is expanded.
 */
export function resolveExpandedMessageId(
    cards: BrieferTurnCard[],
    preferred: string | null | undefined,
    window: number = UI_WINDOW,
    allowNone = false,
): string | null {
    const visible = visibleCards(cards, window);
    if (visible.length === 0) return null;
    // null = the user explicitly collapsed everything; undefined = default
    // (newest expanded).
    if (allowNone && preferred === null) return null;
    if (preferred && visible.some((c) => c.messageId === preferred)) return preferred;
    return visible[visible.length - 1].messageId;
}

/** First sentence of the summary, capped for the collapsed header. */
export function firstSentence(text: string, max = 80): string {
    const value = (text || '').trim();
    if (!value) return '';
    const match = /^(.{1,200}?[。！？!?\n])/.exec(value);
    const sentence = match ? match[1] : value;
    return charLength(sentence) > max ? sentence.slice(0, max - 1) + '…' : sentence;
}

/** Collapsed header: `第 N 轮 · <summary 第一句>` (inline Markdown removed). */
export function cardTitle(card: BrieferTurnCard): string {
    // The one-line header is plain text; the expanded body keeps the raw
    // summary and is rendered by MarkdownRenderer (Render2-Polish).
    const head = firstSentence(stripInlineMarkdown(card.summary));
    return `第 ${card.turnIndex} 轮${head ? ' · ' + head : ''}`;
}

export function nextTurnIndex(cards: BrieferTurnCard[]): number {
    let max = 0;
    for (const card of cards || []) {
        if (Number.isFinite(card.turnIndex) && card.turnIndex > max) max = card.turnIndex;
    }
    return max + 1;
}

/** Upsert by durable message id; a new card goes to the end (turn order). */
export function upsertCard(cards: BrieferTurnCard[], card: BrieferTurnCard): BrieferTurnCard[] {
    const list = Array.isArray(cards) ? cards.slice() : [];
    const index = list.findIndex((c) => c.messageId === card.messageId);
    if (index >= 0) list[index] = { ...list[index], ...card };
    else list.push(card);
    return list;
}

export function findCard(cards: BrieferTurnCard[], messageId: string | null | undefined): BrieferTurnCard | null {
    if (!messageId) return null;
    return (cards || []).find((c) => c.messageId === messageId) || null;
}

/** Last N summaries STRICTLY BEFORE `beforeMessageId` (prompt history only). */
export function recentSummaries(
    cards: BrieferTurnCard[],
    beforeMessageId: string | null | undefined,
    count: number = LIMITS.recentSummaries,
): string[] {
    const list = Array.isArray(cards) ? cards : [];
    const before = beforeMessageId
        ? list.findIndex((c) => c.messageId === beforeMessageId)
        : list.length;
    const end = before < 0 ? list.length : before;
    return list
        .slice(0, end)
        .map((c) => c.summary)
        .filter((s) => !!s)
        .slice(-count);
}

export interface BrieferCardRenderModel {
    messageId: string;
    turnIndex: number;
    title: string;
    summary: string;
    diagram: TurnDiagram | null;
    explanation: DecisionExplanation | null;
    suggestions: Array<{
        id: string;
        index: number;
        /** Two-line presentation text (CSS line-clamp finishes the job). */
        text: string;
        /** Same as `text`; explicit alias for the UI contract. */
        displayText: string;
        /** COMPLETE stored text — what a click must fill into the composer. */
        fullText: string;
        primary: boolean;
        kind: 'reply';
        disabled: boolean;
    }>;
    /** Expanded iff this card is the single open one. */
    expanded: boolean;
    collapsed: boolean;
    isLatest: boolean;
    readOnly: boolean;
    /** Summary landed but the decision call has not. */
    pendingDecision: boolean;
    /** Deterministic first paint still waiting for the model summary. */
    provisional: boolean;
    fallback: boolean;
    /** Host's Mermaid-trust switch; changing it re-runs diagram rendering. */
    mermaidTrust?: boolean;
    createdAt: number;
}

export interface CardModelOptions {
    /**
     * The one card the user opened. Omitted → newest; null + allowNone →
     * everything collapsed.
     */
    expandedMessageId?: string | null;
    /** Allow the null/"none expanded" state (user clicked 收起). */
    allowNone?: boolean;
    /** Disable chips globally (Briefer turned off / new turn in flight). */
    disableChips?: boolean;
    /** Mark EVERY card read-only (Briefer disabled / turn in flight). */
    forceReadOnly?: boolean;
    window?: number;
}

/**
 * Project one card into the exact paint model. `cards` is the full history;
 * read-only/latest decisions use it (not just the window), so a card aging
 * out of the window can never re-become "latest".
 */
export function buildCardRenderModel(
    cards: BrieferTurnCard[],
    messageId: string,
    options: CardModelOptions = {},
): BrieferCardRenderModel | null {
    const card = findCard(cards, messageId);
    if (!card) return null;
    const latest = isLatestCard(cards, messageId);
    const readOnly = !latest || !!options.forceReadOnly;
    const expandedId = resolveExpandedMessageId(
        cards,
        options.expandedMessageId,
        options.window || UI_WINDOW,
        !!options.allowNone,
    );
    const suggestions = (card.suggestions || []).slice(0, LIMITS.suggestionsTarget).map((s, index) => {
        const fullText = s.text;
        const displayText = suggestionDisplayText(fullText, LIMITS.suggestionDisplayMax);
        return {
            id: s.id,
            index,
            text: displayText,
            displayText,
            fullText,
            primary: index === 0,
            kind: 'reply' as const,
            disabled: readOnly || !!options.disableChips,
        };
    });
    return {
        messageId,
        turnIndex: card.turnIndex,
        title: cardTitle(card),
        summary: card.summary,
        diagram: card.diagram || null,
        explanation: card.explanation || null,
        suggestions,
        expanded: expandedId === messageId,
        collapsed: expandedId !== messageId,
        isLatest: latest,
        readOnly,
        pendingDecision: !!card.decisionPending && suggestions.length === 0,
        provisional: !!card.provisional,
        fallback: !!card.fallback,
        createdAt: card.createdAt,
    };
}

/**
 * Readiness of the notification-relevant halves of one card. The provisional
 * deterministic paint is deliberately NOT ready — a notification must only
 * claim the brief is complete once the model summary, diagram and decision
 * have all landed (or the pipeline terminally degraded).
 */
export function computeBriefReadyState(card: BrieferTurnCard | null | undefined): BriefReadyState {
    if (!card) {
        return {
            summaryReady: false,
            diagramReady: false,
            decisionReady: false,
            terminal: false,
            summaryReadyAt: null,
            diagramReadyAt: null,
            decisionReadyAt: null,
            readyAt: null,
        };
    }
    const provisional = !!card.provisional;
    const summaryReadyAt = !provisional && card.summaryAt ? card.summaryAt : null;
    const diagramReadyAt = !provisional && card.diagram
        ? (card.diagramAt || card.summaryAt || null)
        : null;
    const decisionReadyAt = !card.decisionPending && card.decisionAt ? card.decisionAt : null;
    const summaryReady = summaryReadyAt !== null && !!card.summary;
    const diagramReady = diagramReadyAt !== null;
    const decisionReady = decisionReadyAt !== null;
    const terminal = !provisional && !card.decisionPending;
    const readyAt = summaryReady && diagramReady && decisionReady
        ? Math.max(summaryReadyAt, diagramReadyAt, decisionReadyAt)
        : null;
    return {
        summaryReady,
        diagramReady,
        decisionReady,
        terminal,
        summaryReadyAt,
        diagramReadyAt,
        decisionReadyAt,
        readyAt,
    };
}

/** Models for the cards in the visible window, oldest first. */
export function buildVisibleCardModels(
    cards: BrieferTurnCard[],
    options: CardModelOptions = {},
): BrieferCardRenderModel[] {
    return visibleCards(cards, options.window || UI_WINDOW)
        .map((card) => buildCardRenderModel(cards, card.messageId, options))
        .filter((m): m is BrieferCardRenderModel => !!m);
}

/**
 * Migrate a persisted state of ANY prior version into the card shape.
 * The old single-brief MVP stored turnBrief/decision for the last turn only;
 * converting it keeps that last card visible after upgrading.
 */
export function migrateState(raw: any, settingsFallback?: BrieferSettings): BrieferConversationState | null {
    if (!raw || typeof raw !== 'object') return null;
    const conversationId = typeof raw.conversationId === 'string' ? raw.conversationId : '';
    if (!conversationId) return null;
    const settings = normalizeBrieferSettings(raw.settings || settingsFallback || DEFAULT_BRIEFER_SETTINGS);
    const cards: BrieferTurnCard[] = Array.isArray(raw.cards)
        ? raw.cards.filter((c: any) => c && typeof c === 'object' && c.messageId).map((c: any, i: number) => ({
            turnIndex: Number.isFinite(c.turnIndex) ? c.turnIndex : i + 1,
            conversationId: typeof c.conversationId === 'string' ? c.conversationId : conversationId,
            messageId: String(c.messageId),
            summary: typeof c.summary === 'string' ? c.summary : '',
            diagram: c.diagram || null,
            explanation: c.explanation || null,
            suggestions: Array.isArray(c.suggestions) ? c.suggestions : [],
            decisionPending: !!c.decisionPending,
            provisional: !!c.provisional,
            fallback: !!c.fallback,
            createdAt: Number.isFinite(c.createdAt) ? c.createdAt : Number(raw.updatedAt) || Date.now(),
            summaryAt: Number.isFinite(c.summaryAt) ? c.summaryAt : null,
            diagramAt: Number.isFinite(c.diagramAt)
                ? c.diagramAt
                : (Number.isFinite(c.summaryAt) ? c.summaryAt : null),
            decisionAt: Number.isFinite(c.decisionAt) ? c.decisionAt : null,
            summaryModel: c.summaryModel,
            decisionModel: c.decisionModel,
        }))
        : [];
    // Legacy single-brief state → one card for the turn it described.
    if (cards.length === 0 && raw.turnBrief && raw.briefMessageId) {
        const decision = raw.decision || null;
        cards.push({
            turnIndex: 1,
            conversationId,
            messageId: String(raw.briefMessageId),
            summary: raw.turnBrief.summary || '',
            diagram: raw.turnBrief.diagram || null,
            explanation: decision?.explanation || null,
            suggestions: Array.isArray(decision?.suggestions) ? decision.suggestions : [],
            decisionPending: !decision,
            fallback: !!(raw.turnBrief.fallback || decision?.fallback),
            createdAt: Number(raw.updatedAt) || Date.now(),
            summaryAt: Number(raw.turnBrief.generatedAt) || null,
            decisionAt: decision ? Number(decision.generatedAt) || null : null,
            summaryModel: raw.turnBrief.model,
            decisionModel: decision?.model,
        });
    }
    return {
        conversationId,
        agentSessionId: typeof raw.agentSessionId === 'string' && raw.agentSessionId
            ? raw.agentSessionId
            : (typeof raw.agentSessionId === 'string' ? raw.agentSessionId : conversationId),
        briefVersion: BRIEF_VERSION,
        goal: typeof raw.goal === 'string' ? raw.goal : '',
        brieferCid: typeof raw.brieferCid === 'string'
            ? raw.brieferCid
            : (typeof raw.cid === 'string' ? raw.cid : null),
        cards,
        lastMessageId: typeof raw.lastMessageId === 'string' ? raw.lastMessageId : null,
        lastChosen: typeof raw.lastChosen === 'string' ? raw.lastChosen : null,
        recentFinalTexts: Array.isArray(raw.recentFinalTexts)
            ? raw.recentFinalTexts.filter((t: unknown) => typeof t === 'string').slice(-LIMITS.recentFinalTexts)
            : [],
        promptVersionSummary: typeof raw.promptVersionSummary === 'string' ? raw.promptVersionSummary : null,
        promptVersionDecision: typeof raw.promptVersionDecision === 'string' ? raw.promptVersionDecision : null,
        promptSourceSummary: raw.promptSourceSummary === 'file' || raw.promptSourceSummary === 'builtin'
            ? raw.promptSourceSummary
            : null,
        promptSourceDecision: raw.promptSourceDecision === 'file' || raw.promptSourceDecision === 'builtin'
            ? raw.promptSourceDecision
            : null,
        promptFilePathSummary: typeof raw.promptFilePathSummary === 'string' ? raw.promptFilePathSummary : null,
        promptFilePathDecision: typeof raw.promptFilePathDecision === 'string' ? raw.promptFilePathDecision : null,
        promptsDir: typeof raw.promptsDir === 'string' ? raw.promptsDir : null,
        settings,
        updatedAt: Number(raw.updatedAt) || Date.now(),
    };
}

export function emptyState(conversationId: string, now: number, settings?: BrieferSettings): BrieferConversationState {
    return {
        conversationId,
        agentSessionId: conversationId,
        briefVersion: BRIEF_VERSION,
        goal: '',
        brieferCid: null,
        cards: [],
        lastMessageId: null,
        lastChosen: null,
        recentFinalTexts: [],
        promptVersionSummary: null,
        promptVersionDecision: null,
        promptSourceSummary: null,
        promptSourceDecision: null,
        promptFilePathSummary: null,
        promptFilePathDecision: null,
        promptsDir: null,
        settings: normalizeBrieferSettings(settings || DEFAULT_BRIEFER_SETTINGS),
        updatedAt: now,
    };
}