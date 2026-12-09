/**
 * Prompt input assembly. Input contract (Prompt2 keeps Fix1):
 *
 *   DELIVERABLE (may enter a prompt)
 *     - the turn's user messages (decision prompt only, via userModel)
 *     - the agent's FINAL output this turn (finalText)
 *     - earlier turns' FINAL TEXTS (decision prompt only)
 *
 *   TRACE (status/logs only, NEVER a prompt)
 *     - tool calls, tool output tails, intermediate assistant messages,
 *       thinking, errors (errors are surfaced by the host UI instead)
 *
 * The prompt TEXT itself lives in user-editable Markdown files under
 * `prompts/`; this module only serializes variables and renders them into
 * the loaded template. Summary and decision are independent: the decision
 * input never contains the summary output.
 */
import { DeliverableTurn, LIMITS, TurnDelta, TurnTrace } from './types';
import { clampChars, collapseWhitespace, truncateToChars } from './text';
import { builtinPromptText, renderPromptTemplate } from './promptLibrary';

/** Split a captured turn into deliverable input vs. process trace. */
export function splitTurn(delta: TurnDelta): { deliverable: DeliverableTurn; trace: TurnTrace } {
    const userTexts: string[] = [];
    for (const event of delta.events || []) {
        if (event.type !== 'user') continue;
        const text = collapseWhitespace(event.text || '');
        if (text && userTexts.indexOf(text) < 0) userTexts.push(text);
    }
    const main = collapseWhitespace(delta.userText || '');
    if (main && userTexts.indexOf(main) < 0) userTexts.unshift(main);
    const trace: TurnTrace = { tools: [], errors: [] };
    for (const event of delta.events || []) {
        if (event.type === 'tool') {
            trace.tools.push({ name: event.name, status: event.status, outputTail: event.outputTail || '' });
        } else if (event.type === 'error') {
            trace.errors.push(event.message);
        }
    }
    if (delta.error && trace.errors.indexOf(delta.error) < 0) trace.errors.push(delta.error);
    return {
        deliverable: { userTexts, finalText: (delta.finalText || '').trim() },
        trace,
    };
}

/**
 * Exposed for the input-contract test: the exact deliverable block used by
 * summary. It contains finalText ONLY.
 */
export function serializeDeliverable(deliverable: DeliverableTurn): string {
    const finalText = clampChars(collapseWhitespace(deliverable.finalText), 4000);
    return [
        '<本轮最终交付>',
        finalText || '（本轮没有最终文本输出。）',
        '</本轮最终交付>',
    ].join('\n');
}

/** User input block — decision prompt ONLY (inside {{userModel}}). */
export function serializeUserTexts(userTexts: string[]): string {
    const lines = userTexts.length > 0
        ? userTexts.map((t, i) => `${i + 1}. ${clampChars(collapseWhitespace(t), 800)}`).join('\n')
        : '（本轮没有记录到用户输入。）';
    return `<用户输入>\n${lines}\n</用户输入>`;
}

/**
 * `{{userModel}}`: assembled by the core, never guessed by the prompt.
 * Session goal + this turn's user message(s) + known constraints. The last
 * chosen suggestion is passed separately as `{{lastChosen}}`.
 */
export interface UserModelInput {
    goal: string;
    deliverable: DeliverableTurn;
}

export function buildUserModel(input: UserModelInput): string {
    const goal = clampChars(collapseWhitespace(input.goal || ''), 500) || '（未记录）';
    return [
        `会话目标：${goal}`,
        serializeUserTexts(input.deliverable.userTexts),
        '偏好/约束：（未记录；以用户本轮请求为准）',
    ].join('\n');
}

export function serializeRecentFinalTexts(texts: string[]): string {
    if (!texts || texts.length === 0) return '（无，这是本会话第一轮）';
    return texts
        .map((text, i) => `${i + 1}. ${clampChars(collapseWhitespace(text), LIMITS.recentFinalTextMax)}`)
        .join('\n');
}

export interface DecisionPromptInput {
    goal: string;
    deliverable: DeliverableTurn;
    lastChosen: string | null;
    /** Last N FINAL TEXTS, oldest first (never summary text). */
    recentFinalTexts: string[];
}

export function summaryPromptVariables(deliverable: DeliverableTurn): Record<string, string> {
    return {
        finalText: clampChars(collapseWhitespace(deliverable.finalText), 4000)
            || '（本轮没有最终文本输出。）',
    };
}

export function decisionPromptVariables(input: DecisionPromptInput): Record<string, string> {
    return {
        userModel: buildUserModel({ goal: input.goal, deliverable: input.deliverable }),
        finalText: clampChars(collapseWhitespace(input.deliverable.finalText), 4000)
            || '（本轮没有最终文本输出。）',
        lastChosen: input.lastChosen
            ? clampChars(collapseWhitespace(input.lastChosen), 120)
            : '（无）',
        recentFinalTexts: serializeRecentFinalTexts(input.recentFinalTexts),
    };
}

/** Render a loaded summary template (file or built-in) into the final prompt. */
export function renderSummaryPrompt(template: string, deliverable: DeliverableTurn): string {
    return truncateToChars(
        renderPromptTemplate(template, summaryPromptVariables(deliverable)),
        LIMITS.turnPromptMax,
    );
}

/** Render a loaded decision template (file or built-in) into the final prompt. */
export function renderDecisionPrompt(template: string, input: DecisionPromptInput): string {
    return truncateToChars(
        renderPromptTemplate(template, decisionPromptVariables(input)),
        LIMITS.decisionPromptMax,
    );
}

/**
 * Legacy test helper: returns the BUILT-IN decision template (unrendered).
 * The engine uses `loadPromptTemplate()` so users can edit the Markdown file.
 */
export function buildDecisionSystemPrompt(): string {
    return builtinPromptText('decision');
}

/** Legacy test helper: built-in summary template (unrendered). */
export function buildTurnSystemPrompt(): string {
    return builtinPromptText('summary');
}

/** Built-in rendered prompts, for hosts/tests that cannot read files. */
export function buildTurnPrompt(input: { deliverable: DeliverableTurn }): string {
    return renderSummaryPrompt(builtinPromptText('summary'), input.deliverable);
}

export function buildDecisionPrompt(input: DecisionPromptInput): string {
    return renderDecisionPrompt(builtinPromptText('decision'), input);
}

export function promptTag(delta: TurnDelta): string {
    return `briefer-${delta.conversationId.slice(0, 8)}-${delta.lastMessageId.slice(-8)}`;
}

/** Export for tests: the tool tail cap used when building capture events. */
export function tailForToolOutput(value: string): string {
    const chars = Array.from(value || '');
    return chars.length <= LIMITS.toolOutputTail ? (value || '') : '…' + chars.slice(chars.length - (LIMITS.toolOutputTail - 1)).join('');
}