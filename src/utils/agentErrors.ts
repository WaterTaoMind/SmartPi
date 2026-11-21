import { AgentBackend } from '../core/types';

/**
 * Prefix marking an already-translated agent error: errors produced by
 * PiAgentService already carry actionable Chinese guidance — the UI's
 * fallback translation must NOT double-translate them.
 */
export const AGENT_ERROR_PREFIX = 'SmartPi: ';

/**
 * Pick actionable guidance for a raw error, or null when the error is not one
 * of the known transport/spawn failures.
 *
 * Matching is deliberately narrow. This classifier runs on EVERY un-prefixed
 * failure reaching the UI, including tool and provider errors relayed from the
 * agent, so a bare keyword test would mistranslate them: a missing note yields
 * "ENOENT: no such file or directory, open '…/notes/x.md'", which must not be
 * reported as "pi 未安装". Spawn/permission errors are therefore recognised by
 * their syscall (or by Node's "spawn <bin> ENOENT" wording), not by errno alone.
 */
/**
 * Provider-side failures that mean "this model cannot run right now": revoked
 * or wrong key, expired plan/quota, no permission, or a model the upstream has
 * retired. Deliberately narrow — a plain 429 rate limit is NOT in here (it is
 * transient and the retry chain owns it), and neither are tool errors that
 * happen to contain digits.
 */
const MODEL_UNAVAILABLE_RE = new RegExp([
    // credentials
    'invalid api key', 'authentication fails', 'api key[^\\n]{0,40}invalid',
    'unauthorized', 'not authorized', 'forbidden',
    'credential[^\\n]{0,20}(invalid|expired|missing)',
    // quota / plan
    'quota[^\\n]{0,20}(exceeded|reached|exhausted)',
    'insufficient[^\\n]{0,20}(balance|quota|credit|funds)',
    'plan[^\\n]{0,30}expired', 'has expired',
    // model retired upstream
    'is not supported', 'no such model', 'model[^\\n]{0,30}not found',
    // A bare status code is NOT enough: "grep: ... 401 lines scanned in 403
    // files" is somebody else's error text (negative case in
    // scripts/agent-errors-test.mjs). The code must arrive with an
    // auth/credential word next to it.
    '\\b40[13]\\b[^\\n]{0,80}(?:auth|api key|unauthor|forbidden|credential)',
    '欠费', '余额', '额度', '未授权',
].join('|'), 'i');

/**
 * Backend refusal for inline images (2026-11-21). Ranked BEFORE the
 * model-unavailable bucket: phrases like "Images are not supported" would
 * otherwise match its 'is not supported' rule and be reported as a dead
 * model/key, which sends the user to the wrong fix.
 */
const IMAGE_UNSUPPORTED_RE = new RegExp([
    'does not accept image input',
    'images? (?:are|is) not supported',
    'image input is not supported',
    'model[^\\n]{0,40}does not support (?:images|vision)',
].join('|'), 'i');

function imageUnsupportedGuidance(raw: string, modelLabel?: string): string | null {
    if (!IMAGE_UNSUPPORTED_RE.test(raw)) return null;
    const who = modelLabel ? `当前模型 ${modelLabel}` : '当前模型';
    return `${who} 不支持图片输入。请用命令面板的「切换模型…」换一个支持图片的模型` +
        '（模型列表里标「图片」的），再发送这张图。';
}

function modelUnavailableGuidance(raw: string, modelLabel?: string): string | null {
    if (!MODEL_UNAVAILABLE_RE.test(raw)) return null;
    const who = modelLabel ? `配置的模型 ${modelLabel}` : '当前配置的模型';
    return `${who} 不可用（key 失效／额度或套餐用尽／无权限／上游已下线该模型）。` +
        '用命令面板的「切换模型…」换一个可用的；或先修好该 provider 的凭证再重试。';
}

function classifyAgentError(e: unknown, raw: string, binName: string, backend: AgentBackend, modelLabel?: string): string | null {
    const m = raw.toLowerCase();
    const errno = (e && typeof e === 'object' ? e as NodeJS.ErrnoException : null);
    const isSpawnFailure = !!errno?.syscall?.startsWith('spawn') || /\bspawn\s+\S+\s+e[a-z]+/.test(m);

    if ((isSpawnFailure && m.includes('enoent')) || m.includes('command not found')) {
        return `未找到 ${binName} 命令：请确认已安装（pi: npm i -g pi），或在插件设置里指定可执行文件的完整路径`;
    }
    if (isSpawnFailure && (m.includes('eacces') || m.includes('permission denied'))) {
        return `权限不足：无法执行 ${binName}，请检查文件执行权限`;
    }
    if (m.includes('econnrefused') || m.includes('connection refused')) {
        return `连接失败：${binName} 进程/daemon 未在运行，或 OmniRoute 网关 (localhost:20128) 未启动`;
    }
    if (m.includes('enotfound') || m.includes('getaddrinfo')) {
        return '网络错误：无法解析主机，请检查网络连接与代理设置';
    }
    if (m.includes('enospc') || m.includes('no space left')) {
        return '磁盘空间不足：无法写入会话文件，请清理磁盘后重试';
    }
    if (m.includes('no api key')) {
        return '未找到 API key：请在 ~/.pi/agent/auth.json 或 llm keys.json 中配置';
    }
    // Image refusal first — see IMAGE_UNSUPPORTED_RE.
    const imageGuidance = imageUnsupportedGuidance(raw, modelLabel);
    if (imageGuidance) return imageGuidance;
    // Model/key/plan unusable (2026-09-11: a revoked deepseek key and an
    // expired zai plan both surfaced as raw "401 … Run /login" / "429 … plan
    // has expired" with no hint that the fix is simply to pick another model).
    const modelGuidance = modelUnavailableGuidance(raw, modelLabel);
    if (modelGuidance) return modelGuidance;
    // Only OUR RPC-level timeouts (sendCommand) and socket timeouts — a
    // provider's "Request timed out (model: …)" is the model's problem, not
    // the transport's, and its own wording is more useful than ours.
    if (/pi command timeout|etimedout|esockettimedout/.test(m)) {
        return `${binName} 响应超时：` + (backend === 'prime'
            ? 'daemon 冷启动可能需要数分钟，可稍后重试；若持续超时请检查 prime-agent 状态'
            : '请检查 OmniRoute 网关 (localhost:20128) 与模型可用性');
    }
    // prime-only trap (incident 2026-09-02): after aborting an ipython cell
    // the kernel may keep running the interrupted code; prime's TUI would
    // offer "wait / kill kernel" but over RPC there is no UI
    // (chooseBusyKernelAction: hasUI=false → cancel), so EVERY later ipython
    // call re-hits KernelBusyAfterInterruptError. pi is unaffected (its bash
    // has a timeout param and abort_bash), hence the backend guard. The way
    // out is 🧹 新会话: resetConversation respawns the agent, which recycles
    // the kernel.
    if (backend === 'prime' && m.includes('interrupted ipython cell is still running')) {
        return 'IPython 内核仍被刚才中断的执行占用（busy kernel），后续每次 ipython 调用都会撞上同一个错误：' +
            '点输入框左侧的 🧹 新会话重启内核即可继续（旧对话保留，卡住的内核随进程回收）。';
    }
    return null;
}

/**
 * Translate raw RPC/spawn error messages into user-actionable guidance.
 * Two layers use this:
 * - PiAgentService constructs errors with context (binary name, backend) —
 *   those come back already prefixed and are returned verbatim.
 * - The UI's catch paths run un-prefixed leftovers through the keyword
 *   classifier as a final safety net, so technical black-box messages like
 *   "spawn pi ENOENT" never reach the user unwrapped.
 *
 * The original text is always appended: guidance is a hint about a likely
 * cause, never a replacement for what actually failed.
 */
export function friendlyAgentError(e: unknown, backend: AgentBackend, modelLabel?: string): string {
    if (e instanceof Error && e.message.startsWith(AGENT_ERROR_PREFIX)) return e.message;
    const raw = e instanceof Error ? e.message : String(e);
    const binName = backend === 'prime' ? 'prime-agent' : 'pi';
    const guidance = classifyAgentError(e, raw, binName, backend, modelLabel);
    return guidance ? `${AGENT_ERROR_PREFIX}${guidance}\n（原始报错：${raw}）` : raw;
}
