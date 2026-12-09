/**
 * Prompt template loader — host-agnostic.
 *
 * The real prompts live in `prompts/summary.md` and `prompts/decision.md` so
 * users can read and edit them without touching code. This module only does
 * four things: resolve the directory, read the file, validate that every
 * required `{{variable}}` is present, and hash the effective template.
 *
 * Failure policy (task card Prompt2 范围 1/2):
 * - missing / empty / invalid file → built-in readable template, never a
 *   blank prompt; the load result carries an `error` string for diagnostics.
 * - version = SHA-256 of the EFFECTIVE template (first 12 hex chars), so a
 *   fallback is distinguishable from a user-edited file.
 *
 * No `obsidian` import, no DOM API.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export type PromptKind = 'summary' | 'decision';

export const PROMPT_FILENAMES: Record<PromptKind, string> = {
    summary: 'summary.md',
    decision: 'decision.md',
};

/** The only variables a template may/must use, per job. */
export const PROMPT_VARIABLES: Record<PromptKind, string[]> = {
    summary: ['finalText'],
    decision: ['userModel', 'finalText', 'lastChosen', 'recentFinalTexts'],
};

/**
 * Stable role marker sent as the llm `-s` system prompt. The user-editable
 * template (with its variables rendered) is the user message, so editing the
 * Markdown file is editing the actual prompt.
 */
export const PROMPT_SYSTEM: Record<PromptKind, string> = {
    summary: 'SmartPi Briefer：你是交付简报编辑。严格按用户消息中的要求只输出 JSON。',
    decision: 'SmartPi Briefer：你是用户的决策助手（无工具 mini-agent）。严格按用户消息中的要求只输出 JSON。',
};

/**
 * Readable fallbacks. They mirror the shipped Markdown files closely enough
 * that a user who broke a file still gets a usable brief.
 */
const BUILTIN_PROMPTS: Record<PromptKind, string> = {
    summary: [
        '你是给忙碌的人类做「本轮交付简报」的中文编辑。你只看到本轮 agent 最终交付给用户的内容；不臆测、不解释过程。',
        '',
        '<本轮最终交付>',
        '{{finalText}}',
        '</本轮最终交付>',
        '',
        '目的：让用户快速理解这一轮交付了什么、结论是什么、还缺什么。只基于交付内容判断。',
        '',
        '只输出一个 JSON 对象，不要 Markdown 围栏、不要解释：',
        '{"summary": string, "diagram": {"type": "flowchart" | "sequence" | "mindmap", "code": string}}',
        '',
        '要求：summary 用 2–4 句中文，≤160 字符，交付物导向，不复述执行过程；diagram.code 是裸 Mermaid，最多 12 个节点、节点文字 ≤20 字符、禁止 | [ ] { }，只画交付物结构。',
    ].join('\n'),
    decision: [
        '你是一个没有工具、只通过对话思考的决策助手（mini-agent）。你不是执行者，不替 agent 干活；你的唯一工作，是帮用户理解本轮交付，并收敛到「下一句对 agent 说什么」。',
        '',
        '## 用户人设与上下文',
        '{{userModel}}',
        '',
        '## 本轮最终交付',
        '<本轮最终交付>',
        '{{finalText}}',
        '</本轮最终交付>',
        '',
        '## 上次选择',
        '{{lastChosen}}',
        '',
        '## 最近两轮的最终交付',
        '<最近最终交付>',
        '{{recentFinalTexts}}',
        '</最近最终交付>',
        '',
        '## 通用指导原则',
        '- 批判性理解交付：区分事实与判断，不编造交付里没有的事实。',
        '- 不复述过程；只谈交付、结论、缺口与用户的选择。',
        '- 具体、可执行；禁止「继续深挖」「补充证据」这类没有对象的空泛建议。',
        '- 用户明确禁止或必须做到的事是硬约束：任何建议都不得违反，也不得用「折中」「绕过」「变通」变相实现；用户的禁止优先于会话目标与既有上下文。',
        '- 每条建议发出前，逐条对照用户本轮原文里的禁止与要求；若建议会让 agent 新建/修改/保存文件、改代码或跑测试，而用户已禁止，必须换掉，不能以「折中」保留。',
        '- 用户限制某个文件或范围时，任何需要触碰该文件/范围的建议都不合格，也不能换说法绕开（例如用户禁止改测试文件时，不能建议「补充测试」或「补测试用例」）。',
        '- 建议必须落在当前任务的动作空间：阅读、研究或写作任务只给重读、核对来源/证据/原文、对比、补证据、改写某段、明确停止条件这类动作，不引入工程实现、架构选型、改代码、建工程或测试方案。',
        '- 用户只禁止某个具体动作或文件时，其余合法动作仍可建议；不要因为一条限制就把所有建议都收窄成只读检查。',
        '- 验证本轮交付；验证方式由任务类型决定（代码可复现/回归，研究可核对来源/证据/原文）；不要虚构交付里没有的数字或示例；有未完成项时至少一条直接针对它。',
        '- 当前请求闭环优先于扩大范围：第 1 条先让当前请求验收或收尾；验收类建议要写出具体检查对象与方法（复跑哪条命令、复核哪个文件或差异、核对哪段原文），不能只写「确认一下」「检查一下」「收尾」；交付明确说不在本轮范围的事项不做首选。',
        '- 每条建议必须是可执行的下一条消息（禁止「本轮结束/无需修改」）；目标完成时指向验收/收尾/下一项真实工作，验收收尾也要写成明确请求而不是状态陈述；用户指定了交付形式或篇幅时，建议不得改变它。',
        '- 收敛：先给明确推荐，再给不同权衡下的备选；2–3 条建议互斥，默认给 3 条（第 3 条同质时给 2 条），第 1 条默认推荐。',
        '- 每条建议是用户下一句可以直接发出去的话，尽量不超过 100 字（软建议：内容需要时宁可写完整）。',
        '',
        '## 输出',
        '只输出一个 JSON 对象，不要 Markdown 围栏、不要解释：',
        '{"explanation": {"position": string, "tradeoff": string, "ranking": string}, "suggestions": [{"text": string}]}',
        'explanation 三段各 ≤60 字符；suggestions 2–3 条，互斥，第 1 条默认推荐。',
        '发出前自查：逐条核对 suggestions 是否触碰用户禁止的文件/动作，或引入不属于当前任务的动作空间；有则重写该条。',
    ].join('\n'),
};

export interface PromptTemplate {
    kind: PromptKind;
    /** Effective template (file content, or the built-in fallback). */
    text: string;
    /** SHA-256 prefix of `text`; recorded as promptVersion*. */
    version: string;
    source: 'file' | 'builtin';
    /** Human-readable reason when `source === 'builtin'`. */
    error: string | null;
    filePath: string | null;
}

export function builtinPromptTemplate(kind: PromptKind): PromptTemplate {
    const text = BUILTIN_PROMPTS[kind];
    return {
        kind,
        text,
        version: promptVersion(text),
        source: 'builtin',
        error: null,
        filePath: null,
    };
}

/** Exposed for tests / settings UI hints. */
export function builtinPromptText(kind: PromptKind): string {
    return BUILTIN_PROMPTS[kind];
}

export function promptVersion(text: string): string {
    return createHash('sha256').update(text || '', 'utf8').digest('hex').slice(0, 12);
}

/**
 * Resolution order:
 * 1. `SMARTPI_BRIEFER_PROMPTS_DIR` (test/dev override, product-independent)
 * 2. `<plugin dir>/prompts` (shipped with the plugin; default install)
 * 3. `<plugin dir>/src/briefer/core/prompts` (dev / repo checkout)
 * 4. `<bundle dir>/prompts` (core fallback; source runs)
 * 5. `<bundle dir>/src/briefer/core/prompts` (core fallback; bundled main.js)
 *
 * `pluginDir` is `Plugin.manifest.dir` supplied by the host. It MUST come
 * before `__dirname`: the Obsidian bundle's `__dirname` is
 * `electron.asar/renderer`, which never contains the plugin's prompt files
 * (Prompt2-E2E defect, 2026-12-09). An explicit prompts directory (tests /
 * host config) is resolved by the caller before this function is reached and
 * therefore still wins over the environment variable.
 */
export function resolvePromptsDir(pluginDir?: string): string {
    const fromEnv = process.env.SMARTPI_BRIEFER_PROMPTS_DIR;
    if (fromEnv) return fromEnv;
    const candidates: string[] = [];
    if (pluginDir) {
        candidates.push(
            path.join(pluginDir, 'prompts'),
            path.join(pluginDir, 'src', 'briefer', 'core', 'prompts'),
        );
    }
    candidates.push(
        path.join(__dirname, 'prompts'),
        path.join(__dirname, 'src', 'briefer', 'core', 'prompts'),
    );
    for (const candidate of candidates) {
        try {
            if (fs.existsSync(path.join(candidate, PROMPT_FILENAMES.summary))) return candidate;
        } catch {
            // ignore and try the next candidate
        }
    }
    return candidates[0];
}

/** Required-variable check; returns null when valid. */
export function validatePromptTemplate(text: string, kind: PromptKind): string | null {
    if (!text || !text.trim()) return `${PROMPT_FILENAMES[kind]} is empty`;
    // Missing variables first: a short broken file should tell the user what
    // to add, not just "too short".
    const missing = PROMPT_VARIABLES[kind].filter((name) => text.indexOf(`{{${name}}}`) < 0);
    if (missing.length > 0) {
        return `${PROMPT_FILENAMES[kind]} is missing required variable(s): ${missing.map((n) => `{{${n}}}`).join(', ')}`;
    }
    if (text.trim().length < 40) return `${PROMPT_FILENAMES[kind]} is too short to be a usable prompt`;
    return null;
}

/**
 * YAML frontmatter is file metadata, not part of the prompt. It MUST be
 * stripped before the text reaches the `llm` CLI: a prompt beginning with
 * `---` is parsed as a CLI option and the call fails with a usage error
 * (caught by the 2026-12-09 real smoke, all four calls returned no JSON).
 */
export function stripPromptFrontmatter(text: string): string {
    const source = (text || '').replace(/^﻿/, '');
    if (!/^---\s*\r?\n/.test(source)) return source;
    const match = /^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/.exec(source);
    return (match ? source.slice(match[0].length) : source).replace(/^\s+/, '');
}

export function loadPromptTemplate(kind: PromptKind, dir?: string): PromptTemplate {
    // `dir` is already a concrete prompts directory (the engine resolves it
    // once at construction). Re-resolving it here would append `/prompts`
    // again and silently fall back to builtin.
    const promptsDir = dir || resolvePromptsDir();
    const filePath = path.join(promptsDir, PROMPT_FILENAMES[kind]);
    let text = '';
    let error: string | null = null;
    try {
        text = stripPromptFrontmatter(fs.readFileSync(filePath, 'utf8'));
    } catch (readError) {
        error = `cannot read ${filePath}: ${readError instanceof Error ? readError.message : String(readError)}`;
    }
    if (!error) {
        const problem = validatePromptTemplate(text, kind);
        if (problem) error = problem;
    }
    if (error) {
        const fallback = builtinPromptTemplate(kind);
        return { ...fallback, error, filePath };
    }
    return {
        kind,
        text,
        version: promptVersion(text),
        source: 'file',
        error: null,
        filePath,
    };
}

/**
 * Replace `{{name}}` with values using split/join (NOT String.replace with a
 * replacement string): note bodies containing `$&` / `$1` must pass through
 * verbatim (same bug class as the 2026-10-22 @note fix).
 */
export function renderPromptTemplate(text: string, variables: Record<string, string>): string {
    let out = text;
    for (const name of Object.keys(variables)) {
        const value = variables[name] == null ? '' : String(variables[name]);
        out = out.split(`{{${name}}}`).join(value);
    }
    return out;
}