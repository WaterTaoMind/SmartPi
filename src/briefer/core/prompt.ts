/**
 * Prompt builders. Input contract (2026-12-07 fix 1, task card 已定决策 1):
 *
 *   DELIVERABLE (may enter a prompt)
 *     - the turn's user messages (decision prompt only)
 *     - the agent's FINAL output this turn (finalText)
 *     - earlier turns' summaries (decision prompt only, already deliverable)
 *
 *   TRACE (status/logs only, NEVER a prompt)
 *     - tool calls, tool output tails, intermediate assistant messages,
 *       thinking, errors (errors are surfaced by the host UI instead)
 *
 * `serializeDelta` used to fold `events` — including `工具：…` lines — into
 * every prompt; that is the root cause this module removes.
 */
import { DeliverableTurn, LIMITS, TurnDelta, TurnTrace } from './types';
import { clampChars, collapseWhitespace, truncateToChars } from './text';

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
 * summary/diagram. It contains finalText ONLY.
 */
export function serializeDeliverable(deliverable: DeliverableTurn): string {
    const finalText = clampChars(collapseWhitespace(deliverable.finalText), 4000);
    return [
        '<本轮最终交付>',
        finalText || '（本轮没有最终文本输出。）',
        '</本轮最终交付>',
    ].join('\n');
}

/** User input block — decision prompt ONLY. */
function serializeUserTexts(userTexts: string[]): string {
    const lines = userTexts.length > 0
        ? userTexts.map((t, i) => `${i + 1}. ${clampChars(collapseWhitespace(t), 800)}`).join('\n')
        : '（本轮没有记录到用户输入。）';
    return `<用户输入>\n${lines}\n</用户输入>`;
}

export interface TurnPromptInput {
    deliverable: DeliverableTurn;
}

export function buildTurnSystemPrompt(): string {
    return [
        '你是给忙碌的人类做「本轮交付简报」的中文编辑。只输出一个 JSON 对象，不要 Markdown 围栏、不要解释、不要前后缀。',
        '你只会收到本轮 agent 最终交付给用户的内容。不要臆测、也不要描述执行过程（不需要也不允许提到工具调用、命令、中间步骤）。',
        'JSON schema：',
        '{"summary": string, "diagram": {"type": "flowchart" | "sequence" | "mindmap", "code": string}}',
        '要求：',
        '1. summary 用 2–4 句中文准确复述这份交付物是什么、给出什么结论；不超过 160 个字符（按 Unicode 字符计）。只写有依据的内容，不编造。',
        '2. diagram.code 是裸 Mermaid（不带 ``` 围栏），type 与代码头一致；最多 12 个节点，每个节点文字不超过 20 个字符。',
        '3. 图只画交付物本身的结构（结论、产出、它们之间的关系），不画执行步骤、不画工具调用流程。',
        '4. 节点文字里禁止出现 | [ ] { } 这些 Mermaid 保留符号；节点用中文短标签。',
        '5. 优先 flowchart，只有交付物本身是时序/调用链才用 sequence，只有概念分解才用 mindmap。',
        '6. 不要输出任何 JSON 以外的内容。',
    ].join('\n');
}

export function buildTurnPrompt(input: TurnPromptInput): string {
    // STRICT: finalText only. No goal, no user text, no history, no trace.
    const prompt = [
        serializeDeliverable(input.deliverable),
        '请只输出本轮交付简报 JSON。',
    ].join('\n\n');
    return truncateToChars(prompt, LIMITS.turnPromptMax);
}

export interface DecisionPromptInput {
    /** First user goal of the session (user authored — allowed here). */
    goal: string;
    recentSummaries: string[];
    lastChosen: string | null;
    deliverable: DeliverableTurn;
    /** Summary of THIS turn, already generated (decision runs after it). */
    currentSummary?: string;
    /** Stable tag for llm-log discovery (not for the model). */
    tag?: string;
}

export function buildDecisionSystemPrompt(): string {
    return [
        '你是帮助人类决定「下一句对 agent 说什么」的中文决策助手。只输出一个 JSON 对象，不要 Markdown 围栏、不要解释。',
        '你能看到的是用户的输入和 agent 的最终交付；不要描述执行过程（工具调用、命令、中间步骤），决策基于交付物。',
        'JSON schema：',
        '{"explanation": {"position": string, "tradeoff": string, "ranking": string}, "suggestions": [{"text": string}]}',
        '要求：',
        '1. explanation 固定三段：position=当前位置（交付物把会话推进到哪），tradeoff=关键权衡，ranking=排序逻辑；每段不超过 60 个字符，具体、可验证、不空话。',
        '2. suggestions 正好 3 条（最少 2 条、绝不超过 3 条）；每条是人类接下来对 agent 说的原话，尽量不超过 100 个字符（软建议：内容需要时宁可写完整，不要为了凑字数牺牲信息），互斥（选一条而不是组合），不做导出/发送/打开文件等外部动作。',
        '3. 第 1 条是默认推荐：在正确且符合目标的前提下，最可能被人类采纳的那条；2、3 条是不同权衡下的备选。',
        '4. 排序理由必须基于本轮交付物，不编造事实；不要提出需要人类提供新信息才能执行的动作。',
        '5. 每条 suggestion 都是 kind=reply，不要出现 wait/observe/external 类型。',
        '6. 每条 suggestion 必须是「用户对 agent 说的话」（第一人称请求或祈使句，如「请…」「继续…」「换成…」）；禁止复述 agent 的输出、文件清单或命令本身。',
        '7. 三条建议必须落在不同的决策轴上（验证结果 / 解决未完成项 / 换范围或产出形态）。禁止两条只是同一动作的重复或同一命令的参数微调。若本轮交付里仍有未解决的问题，至少一条必须针对该问题。',
        '示例（只模仿格式与语气）：{"explanation":{"position":"已交付三个文件的主题概览","tradeoff":"继续深入单个文件更省时间，但会偏离总览目标","ranking":"第 1 条先确认结果，后两条分别深入与扩大范围"},"suggestions":[{"text":"请展开第一个文件的关键内容"},{"text":"把三个主题压缩成一句话"},{"text":"列出更早的三个文件"}]}',
        '负例（禁止生成这种组合）：["请再跑一次 npm test 确认修复","请把 out.json 写入可写目录","请用 npm test -- --reporter=verbose"]——第 1、3 条都是重跑同一测试，只是参数不同。',
    ].join('\n');
}

export function buildDecisionPrompt(input: DecisionPromptInput): string {
    const summaries = input.recentSummaries.length > 0
        ? input.recentSummaries.map((s, i) => `${i + 1}. ${s}`).join('\n')
        : '（无，这是本会话第一轮）';
    const chosen = input.lastChosen
        ? `用户上次点击的建议：${clampChars(collapseWhitespace(input.lastChosen), 120)}`
        : '用户上次点击的建议：（无）';
    const tag = input.tag || '';
    const current = input.currentSummary
        ? `<本轮摘要>\n${clampChars(collapseWhitespace(input.currentSummary), 200)}\n</本轮摘要>`
        : '';
    const prompt = [
        `<用户原始目标>\n${clampChars(collapseWhitespace(input.goal), 500)}\n</用户原始目标>`,
        `<最近两轮摘要>\n${summaries}\n</最近两轮摘要>`,
        current,
        chosen,
        serializeUserTexts(input.deliverable.userTexts),
        serializeDeliverable(input.deliverable),
        '请只输出决策 JSON。',
        tag ? `（内部追踪码 ${tag}，忽略它，不要写进输出。）` : '',
    ].filter(Boolean).join('\n\n');
    return truncateToChars(prompt, LIMITS.decisionPromptMax);
}

export function promptTag(delta: TurnDelta): string {
    return `briefer-${delta.conversationId.slice(0, 8)}-${delta.lastMessageId.slice(-8)}`;
}

/** Export for tests: the tool tail cap used when building capture events. */
export function tailForToolOutput(value: string): string {
    const chars = Array.from(value || '');
    return chars.length <= LIMITS.toolOutputTail ? (value || '') : '…' + chars.slice(chars.length - (LIMITS.toolOutputTail - 1)).join('');
}