/**
 * Schema validation + deterministic fallbacks.
 *
 * Contract (task card 范围 2 / 验收 2): bad JSON, invalid Mermaid, or too few
 * suggestions must NEVER throw and never leave the panel blank. Every normal
 * function returns a complete, renderable object.
 */
import {
    BRIEF_VERSION,
    DecisionBrief,
    DecisionExplanation,
    DecisionSuggestion,
    DiagramType,
    LIMITS,
    TurnBrief,
    TurnDelta,
    TurnDiagram,
} from './types';
import {
    charLength,
    clampChars,
    collapseWhitespace,
    countSentences,
    normalizeSummaryText,
    safeString,
    splitSentences,
} from './text';

const DIAGRAM_TYPES: DiagramType[] = ['flowchart', 'sequence', 'mindmap'];

const FLOWCHART_KEYWORDS = [
    'flowchart', 'graph', 'subgraph', 'end', 'style', 'classDef', 'class',
    'linkStyle', 'click', 'direction', 'accTitle', 'accDescr',
];

function stripFences(code: string): string {
    let text = code.trim();
    if (text.indexOf('```') === 0) {
        const lines = text.split(/\r?\n/);
        lines.shift();
        while (lines.length && lines[lines.length - 1].trim().indexOf('```') === 0) lines.pop();
        text = lines.join('\n');
    }
    return text.trim();
}

function headerType(code: string): DiagramType | null {
    const first = code.split(/\r?\n/)[0].trim();
    if (/^(flowchart|graph)\b/.test(first)) return 'flowchart';
    if (/^sequenceDiagram\b/.test(first)) return 'sequence';
    if (/^mindmap\b/.test(first)) return 'mindmap';
    return null;
}

function headerFor(type: DiagramType): string {
    if (type === 'sequence') return 'sequenceDiagram';
    if (type === 'mindmap') return 'mindmap';
    return 'flowchart TD';
}

/**
 * Split a mindmap body into top-level tokens, ignoring whitespace inside
 * node shapes. `root((A)) child` → ["root((A))", "child"].
 */
function splitMindmapTokens(body: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let depth = 0;
    for (const ch of body) {
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
        if (/\s/.test(ch) && depth === 0) {
            if (current.trim()) tokens.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) tokens.push(current.trim());
    return tokens;
}

/**
 * Mermaid rejects `mindmap root((X))` on one line: every mindmap node needs
 * its own indented line. Models routinely emit the one-line form (task card
 * 范围 3 / 已知线索), so the host rewrites it before rendering. Idempotent.
 */
export function normalizeMermaidLayout(rawCode: string): string {
    const text = stripFences(safeString(rawCode));
    const lines = text.split(/\r?\n/);
    const first = (lines[0] || '').trim();
    if (!/^mindmap\b/.test(first)) return text;
    const body = first.replace(/^mindmap\b/, '').trim();
    if (!body) return text;
    const tokens = splitMindmapTokens(body);
    if (tokens.length === 0) return text;
    lines[0] = 'mindmap';
    lines.splice(1, 0, ...tokens.map((token, index) => (index === 0 ? '  ' : '    ') + token));
    return lines.join('\n').trim();
}

/**
 * The single entry point the renderer uses: exactly one (unfenced) block —
 * fences stripped, mindmap layout fixed, reserved label chars removed.
 * `renderBrieferDiagram` wraps it in one fence exactly once.
 */
export function normalizeMermaidCode(rawCode: string): string {
    return sanitizeMermaidLabels(normalizeMermaidLayout(stripFences(safeString(rawCode))));
}

function stripMindmapShape(label: string): string {
    const text = label.trim();
    // `root((中心))` / `A[文本]` / `B{文本}` / `C(文本)` → the visible text.
    const shaped = /^(?:[A-Za-z0-9_-]+)?\s*\(\((.*)\)\)$/.exec(text)
        || /^(?:[A-Za-z0-9_-]+)?\s*\[(.*)\]$/.exec(text)
        || /^(?:[A-Za-z0-9_-]+)?\s*\{(.*)\}$/.exec(text)
        || /^(?:[A-Za-z0-9_-]+)?\s*\((.*)\)$/.exec(text);
    if (shaped && shaped[1].trim()) return shaped[1].trim();
    const stripped = text.replace(/^[([{]+|[)\]}:]+$/g, '').trim();
    return stripped || text;
}

/**
 * Readable, non-Mermaid outline for when Obsidian cannot render a diagram
 * (invalid syntax / guard). The raw code stays behind a collapsed
 * "查看源码" section — it must never be the main view (验收 3).
 */
export function mermaidFallbackOutline(rawCode: string): string[] {
    const code = normalizeMermaidLayout(safeString(rawCode));
    const rawLines = code.split(/\r?\n/);
    const header = (rawLines.shift() || '').trim();
    const type: DiagramType = /^mindmap\b/.test(header)
        ? 'mindmap'
        : /^sequenceDiagram\b/.test(header)
            ? 'sequence'
            : 'flowchart';
    const out: string[] = [];

    if (type === 'mindmap') {
        for (const raw of rawLines) {
            if (!raw.trim() || /^\s*%%/.test(raw)) continue;
            const depth = Math.max(0, Math.floor((raw.match(/^\s*/)?.[0].length || 0) / 2));
            const label = stripMindmapShape(raw.trim());
            out.push('  '.repeat(depth) + '• ' + label);
        }
        return out.slice(0, 30);
    }

    if (type === 'sequence') {
        const participants: string[] = [];
        for (const raw of rawLines) {
            const line = raw.trim();
            if (!line || line.indexOf('%%') === 0) continue;
            let m = /^participant\s+([^\s]+)(?:\s+as\s+(.+))?$/.exec(line);
            if (m) {
                participants.push((m[2] || m[1]).trim());
                continue;
            }
            m = /^([^\s:<>-]+)\s*(?:-->>|->>|-->|->|--x|-x)\s*([^\s:]+)\s*:\s*(.+)$/.exec(line);
            if (m) {
                out.push(`${m[1]} → ${m[2]}：${m[3].trim()}`);
                continue;
            }
            if (/^(note|loop|alt|else|end|activate|deactivate)\b/i.test(line)) {
                out.push(line);
            }
        }
        if (participants.length > 0) out.unshift('参与者：' + participants.join('、'));
        return out.slice(0, 30);
    }

    for (const raw of rawLines) {
        const line = raw.trim();
        if (!line || line.indexOf('%%') === 0) continue;
        const keyword = /^(classDef|style|linkStyle|click|direction|accTitle|accDescr)\b/.test(line);
        if (keyword) continue;
        const subgraph = /^subgraph\s+(.+)$/.exec(line);
        if (subgraph) { out.push('分组：' + subgraph[1].trim()); continue; }
        if (line === 'end') continue;
        const labels = extractNodeTexts('flowchart', line);
        if (labels.length >= 2) {
            out.push(labels[0] + ' → ' + labels.slice(1).join(' / '));
        } else if (labels.length === 1) {
            out.push(labels[0]);
        } else {
            // Degraded-but-readable: strip Mermaid punctuation so even a
            // half-written line yields words rather than raw syntax.
            const readable = line
                .replace(/-->|---|==>|-\.->/g, ' → ')
                .replace(/[\[\]{}()|]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            if (readable) out.push(readable);
        }
    }
    return out.slice(0, 30);
}

function regexMatches(text: string, re: RegExp): RegExpExecArray[] {
    const out: RegExpExecArray[] = [];
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
        out.push(m);
        if (m.index === re.lastIndex) re.lastIndex++;
    }
    return out;
}

/**
 * Node count for the three allowed diagram kinds. Deliberately approximate:
 * over-counting only triggers the text degradation path, never a broken
 * render, so false positives are safer than false negatives.
 */
export function countDiagramNodes(type: DiagramType, code: string): number {
    const lines = stripFences(code).split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && l.indexOf('%%') !== 0);
    if (lines.length === 0) return 0;
    if (type === 'mindmap') return Math.max(0, lines.length - 1);
    if (type === 'sequence') {
        const actors = new Set<string>();
        for (const line of lines) {
            let m = /^participant\s+([^\s]+)/.exec(line);
            if (m) actors.add(m[1]);
            m = /^([^\s:]+)\s*(?:-->>|->>|-->|->|--x|-x)\s*([^\s:]+)\s*:/.exec(line);
            if (m) { actors.add(m[1]); actors.add(m[2]); }
        }
        return actors.size;
    }
    const ids = new Set<string>();
    for (const line of lines) {
        if (FLOWCHART_KEYWORDS.some((kw) => new RegExp('^' + kw + '\\b').test(line))) continue;
        for (const m of regexMatches(line, /([A-Za-z][A-Za-z0-9_]*)\s*[\[\(\{]/g)) ids.add(m[1]);
        for (const m of regexMatches(line, /([A-Za-z][A-Za-z0-9_]*)\s*(?:-->|---|==>|-\.->|--[xo]|-.->)\s*([A-Za-z][A-Za-z0-9_]*)/g)) {
            ids.add(m[1]);
            ids.add(m[2]);
        }
        // Edge labels target the right-hand node too: A -->|yes| B
        for (const m of regexMatches(line, /([A-Za-z][A-Za-z0-9_]*)\s*(?:-->|---|==>)\s*\|[^|]*\|\s*([A-Za-z][A-Za-z0-9_]*)/g)) {
            ids.add(m[1]);
            ids.add(m[2]);
        }
    }
    return ids.size;
}

/** Labels shown by the diagram; used to enforce the ≤20 char node text cap. */
export function extractNodeTexts(type: DiagramType, code: string): string[] {
    const text = stripFences(code);
    if (type === 'mindmap') {
        return text.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean);
    }
    if (type === 'sequence') {
        const out: string[] = [];
        for (const line of text.split(/\r?\n/)) {
            const m = /^[^:]+:\s*(.+)$/.exec(line.trim());
            if (m && !/^(participant|note|loop|alt|else|end|activate|deactivate)\b/.test(line.trim())) {
                out.push(m[1].trim());
            }
        }
        return out;
    }
    const out: string[] = [];
    for (const m of regexMatches(text, /[\[\{\(]"([^"]*)"[\]\}\)]|[\[\{\(]([^\]\}\)]+)[\]\}\)]/g)) {
        const value = m[1] !== undefined ? m[1] : m[2];
        if (value && value.trim()) out.push(value.trim());
    }
    for (const m of regexMatches(text, /\|([^|]+)\|/g)) {
        if (m[1] && m[1].trim()) out.push(m[1].trim());
    }
    return out;
}

/**
 * Mermaid treats `|` as the edge-label delimiter even INSIDE a node label
 * (`A[ls | head]` → "Expecting 'SQE'… got 'PIPE'", verified in Obsidian
 * 1.14.5 on 2026-12-07). The model naturally writes shell pipes into labels,
 * so the host normalizes the three reserved characters instead of degrading
 * an otherwise-readable diagram.
 */
export function sanitizeMermaidLabels(code: string): string {
    const clean = (label: string): string => label
        .replace(/\|/g, '/')
        .replace(/[\[\]{}]/g, '');
    return code
        .replace(/\[([^\[\]\n]*)\]/g, (_m, inner: string) => '[' + clean(inner) + ']')
        .replace(/\{([^{}\n]*)\}/g, (_m, inner: string) => '{' + clean(inner) + '}')
        .replace(/\(([^()\n]*)\)/g, (_m, inner: string) => '(' + clean(inner) + ')');
}

export function normalizeDiagram(rawType: unknown, rawCode: unknown): TurnDiagram {
    let type = typeof rawType === 'string' && DIAGRAM_TYPES.indexOf(rawType as DiagramType) >= 0
        ? rawType as DiagramType
        : 'flowchart';
    let code = stripFences(safeString(rawCode));
    if (!code) return fallbackDiagram(null);
    const detected = headerType(code);
    if (detected) {
        type = detected;
    } else {
        // Model omitted the header — give it the canonical one instead of
        // rendering a guaranteed-invalid block. Any remaining syntax error is
        // caught by the view's render check and degraded there.
        code = headerFor(type) + '\n' + code;
    }
    // Normalize layout BEFORE sanitizing: the mindmap one-liner fix depends
    // on the original shape markers (sanitize only touches label contents).
    code = sanitizeMermaidLabels(normalizeMermaidLayout(code));
    const nodes = countDiagramNodes(type, code);
    const texts = extractNodeTexts(type, code);
    const tooManyNodes = nodes > LIMITS.diagramMaxNodes;
    const tooLongText = texts.some((t) => charLength(t) > LIMITS.diagramNodeTextMax);
    return { type, code, degraded: tooManyNodes || tooLongText };
}

/** Valid, tiny diagram used when the model produced nothing usable. */
export function fallbackDiagram(delta: TurnDelta | null): TurnDiagram {
    const failed = !!(delta && delta.error);
    const code = failed
        ? 'flowchart TD\n    U[用户目标] --> T{本轮处理}\n    T --> E[未完成]'
        : 'flowchart TD\n    U[用户目标] --> T{本轮处理}\n    T --> R[本轮结果]';
    return { type: 'flowchart', code, degraded: true };
}

/**
 * A summary that is honest about being a fallback: prefer the tail of the
 * assistant's own final text; otherwise state the goal + what is missing.
 */
export function fallbackSummary(delta: TurnDelta): string {
    const finalText = collapseWhitespace(delta.finalText || '');
    if (finalText) {
        const sentences = splitSentences(finalText).slice(0, 2);
        let text = sentences.join('');
        if (countSentences(text) < LIMITS.summaryMinSentences) {
            // Deliverable-only wording: the fallback card must not narrate
            // the process any more than the model prompt may.
            text += '（这是本轮最终交付的开头。）';
        }
        return normalizeSummaryText(text, LIMITS.summaryMax);
    }
    const goal = clampChars(collapseWhitespace(delta.userText || '本轮任务'), 60);
    return normalizeSummaryText(
        `本轮目标：${goal}。模型没有返回可用摘要，以下为自动降级结果。`,
        LIMITS.summaryMax,
    );
}

export function fallbackTurnBrief(delta: TurnDelta, now: number, model?: string): TurnBrief {
    return {
        summary: fallbackSummary(delta),
        diagram: fallbackDiagram(delta),
        fallback: true,
        generatedAt: now,
        model,
    };
}

function rawObject(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

/**
 * Normalize one model turn output into a TurnBrief. `raw` is the parsed JSON
 * object (null when parsing failed) — never throws.
 */
export function normalizeTurnBrief(raw: Record<string, unknown> | null, delta: TurnDelta, now: number, model?: string): TurnBrief {
    if (!raw) return fallbackTurnBrief(delta, now, model);
    const rawSummary = safeString(raw.summary);
    const summary = normalizeSummaryText(rawSummary, LIMITS.summaryMax);
    if (!summary) return fallbackTurnBrief(delta, now, model);
    const diagramObj = rawObject(raw.diagram);
    const diagram = diagramObj
        ? normalizeDiagram(diagramObj.type, diagramObj.code)
        : normalizeDiagram(undefined, raw.diagram);
    return {
        summary,
        diagram,
        fallback: false,
        generatedAt: now,
        model,
    };
}

export function fallbackExplanation(delta: TurnDelta): DecisionExplanation {
    // Deliverable-oriented: no tool names / step narration (input contract).
    const finalText = collapseWhitespace(delta.finalText || '');
    const head = finalText ? clampChars(finalText, 36) : '';
    const position = delta.error
        ? '本轮未完成，最终交付里留有未解决的问题'
        : head
            ? `本轮已交付：${head}`
            : '本轮没有可用的最终文本交付';
    // Keep the fallback segments actionable and CONSISTENT WITH THE CHIP COUNT
    // (the old "后两条是备选" read wrong whenever only two chips existed).
    const tradeoff = delta.error
        ? '先修复未完成项会拖慢收尾；不修复则把问题留到下一轮'
        : '继续深挖更扎实但更慢；先确认方向能省时间';
    return {
        position: clampChars(position, LIMITS.explanationSegmentMax),
        tradeoff: clampChars(tradeoff, LIMITS.explanationSegmentMax),
        ranking: clampChars('第 1 条优先推进当前目标；其余备选按顺序尝试', LIMITS.explanationSegmentMax),
    };
}

export function fallbackSuggestions(delta: TurnDelta): DecisionSuggestion[] {
    const failed = !!delta.error || delta.events.some((e) => e.type === 'tool' && e.status === 'error');
    const texts = failed
        ? ['先说明报错原因，再给出修复步骤', '换一种方法完成本轮未完成的部分']
        : ['把上面的结果整理成可执行的三步计划', '指出还需要核实或补充的信息'];
    return texts.map((text, index) => ({
        id: `s${index + 1}`,
        text,
        kind: 'reply' as const,
    }));
}

/**
 * Suggestions are stored in FULL (2026-12-07 fix 3). The prompt's "≤100 字"
 * is a soft target; the only code ceiling is the abnormal-output bound. A
 * suggestion past it marks the whole decision output unusable so the engine
 * retries, then degrades — silently truncating would ship half a sentence
 * into the user's composer.
 */
function normalizeSuggestions(
    value: unknown,
    delta: TurnDelta,
): { suggestions: DecisionSuggestion[]; fallback: boolean; oversized: boolean } {
    const rawList = Array.isArray(value) ? value : [];
    const suggestions: DecisionSuggestion[] = [];
    const seen: string[] = [];
    let oversized = false;
    for (const item of rawList) {
        const text = collapseWhitespace(
            typeof item === 'string' ? item : safeString(rawObject(item)?.text),
        );
        if (!text) continue;
        if (charLength(text) > LIMITS.suggestionStoreMax) {
            oversized = true;
            continue;
        }
        if (seen.indexOf(text) >= 0) continue;
        seen.push(text);
        suggestions.push({ id: `s${suggestions.length + 1}`, text, kind: 'reply' });
        if (suggestions.length >= LIMITS.suggestionsTarget) break;
    }
    if (oversized) return { suggestions, fallback: true, oversized: true };
    let fallback = false;
    if (suggestions.length < LIMITS.suggestionsMin) {
        fallback = true;
        for (const candidate of fallbackSuggestions(delta)) {
            if (suggestions.length >= LIMITS.suggestionsTarget) break;
            if (seen.indexOf(candidate.text) >= 0) continue;
            suggestions.push({ ...candidate, id: `s${suggestions.length + 1}` });
            seen.push(candidate.text);
        }
    }
    return { suggestions, fallback, oversized: false };
}

/**
 * Normalize one model decision output. Empty/invalid explanation segments are
 * replaced per-segment; suggestions falling below 2 are topped up from the
 * fallback pool (card: "至少 1 条明确动作", we target 2–3 for consistency).
 */
export function normalizeDecisionBrief(raw: Record<string, unknown> | null, delta: TurnDelta, now: number, model?: string): DecisionBrief {
    const fallback = fallbackExplanation(delta);
    const explanationRaw = raw ? raw.explanation : null;
    const explanationObj = rawObject(explanationRaw);
    const explanationArr = Array.isArray(explanationRaw) ? explanationRaw : null;
    const pick = (key: 'position' | 'tradeoff' | 'ranking', index: number): string => {
        const fromObj = explanationObj ? safeString(explanationObj[key]) : '';
        const fromArr = explanationArr ? safeString(explanationArr[index]) : '';
        const value = clampChars(collapseWhitespace(fromObj || fromArr), LIMITS.explanationSegmentMax);
        return value || fallback[key];
    };
    const explanation: DecisionExplanation = {
        position: pick('position', 0),
        tradeoff: pick('tradeoff', 1),
        ranking: pick('ranking', 2),
    };
    const normalized = normalizeSuggestions(raw ? raw.suggestions : null, delta);
    if (normalized.oversized) {
        // Abnormal model output: never truncate silently. The engine sees
        // `invalid` and retries the next model (then falls back).
        return {
            explanation,
            suggestions: fallbackSuggestions(delta),
            fallback: true,
            generatedAt: now,
            model,
            invalid: true,
        };
    }
    return {
        explanation,
        suggestions: normalized.suggestions,
        fallback: !raw || normalized.fallback,
        generatedAt: now,
        model,
    };
}

export function fallbackDecisionBrief(delta: TurnDelta, now: number, model?: string): DecisionBrief {
    return {
        explanation: fallbackExplanation(delta),
        suggestions: fallbackSuggestions(delta),
        fallback: true,
        generatedAt: now,
        model,
    };
}

export { BRIEF_VERSION };