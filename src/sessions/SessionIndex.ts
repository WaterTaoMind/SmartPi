import * as fs from 'fs';
import * as path from 'path';
import { AgentBackend, ConversationMeta, PiModeConfig, SessionEntry } from '../core/types';
import { stripImageHints } from '../core/imageInput';

/**
 * SessionIndex — the single place that knows how to read the session dirs.
 *
 * Both backends share the same jsonl format (version 3): first line is a
 * `{"type":"session","id":...}` header, messages are `type:"message"` lines
 * whose content blocks include `text` / `thinking` / `toolCall`. Differences
 * that matter here:
 * - pi filenames:   <timestamp>_<sessionId>.jsonl  (id matches header)
 * - prime filenames: <uuid>.jsonl                  (uuid ≠ header id — the
 *   header is authoritative for the id, the path is what switch_session wants)
 * - prime spawns create empty stub jsonl files as an artifact; sessions
 *   without any user message in the scanned head are hidden from the list.
 *
 * Only file heads (64KB) are read for listing; full-file parsing happens in
 * LLMView's replay, on demand.
 */

/** File-head bytes scanned for the session header + first user message. */
const HEAD_BYTES = 64 * 1024;
/** Files larger than this stay listed even without a user message in the head. */
const LARGE_FILE_BYTES = 100 * 1024;

/** Auto-title cap: enough to recognize, short enough for one list line. */
const AUTO_TITLE_MAX = 60;

interface HeadInfo {
    sessionId: string | null;
    firstUserMessage: string | null;
}

export class SessionIndex {
    /**
     * Session dir for a config. settings.sessionDir wins; otherwise prime
     * defaults to its daemon-managed ~/.prime/agent/sessions and pi to the
     * vault-local .pi-sessions dir.
     */
    static resolveSessionDir(config: PiModeConfig, vaultPath: string): string {
        if (config.sessionDir) {
            return config.sessionDir;
        }
        const backend: AgentBackend = config.agentBackend || 'pi';
        if (backend === 'prime') {
            const home = process.env.HOME || process.env.USERPROFILE || '';
            return path.join(home, '.prime', 'agent', 'sessions');
        }
        return path.join(vaultPath, '.pi-sessions');
    }

    /** Session id from the jsonl header line, or null on any failure. */
    static readHeaderSessionId(file: string): string | null {
        return this.scanHead(file).sessionId;
    }

    /**
     * List conversations for the config's backend, newest first, merged with
     * UI metadata (custom titles, pins). Spawn stubs are filtered out.
     */
    static listSessions(
        config: PiModeConfig,
        vaultPath: string,
        meta: Record<string, ConversationMeta> = {}
    ): SessionEntry[] {
        const dir = this.resolveSessionDir(config, vaultPath);
        let files: string[];
        try {
            files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
        } catch {
            return [];
        }

        const entries: SessionEntry[] = [];
        for (const name of files) {
            const file = path.join(dir, name);
            try {
                const stat = fs.statSync(file);
                const head = this.scanHead(file);
                // Canonical id: header first (prime filenames lie), filename
                // suffix as a cheap fallback when the header didn't parse.
                const sessionId = head.sessionId
                    ?? this.sessionIdFromFileName(name)
                    ?? name.replace(/\.jsonl$/, '');
                const hasUserMessage = !!head.firstUserMessage;
                // Keep large files even without a visible user message (deep
                // sessions whose head is all metadata); drop tiny stubs.
                if (!hasUserMessage && stat.size < LARGE_FILE_BYTES) continue;
                const m = meta[sessionId] || {};
                entries.push({
                    sessionId,
                    file,
                    fileName: name,
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    autoTitle: this.truncateTitle(head.firstUserMessage || ''),
                    hasUserMessage,
                    title: (m.title && m.title.trim()) || this.truncateTitle(head.firstUserMessage || '') || '未命名对话',
                    pinned: !!m.pinned,
                });
            } catch {
                // unreadable file → skip it, never break the list
            }
        }

        entries.sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            return b.mtimeMs - a.mtimeMs;
        });
        return entries;
    }

    /** Newest session jsonl path for the backend, or null when none exists. */
    static latestFile(config: PiModeConfig, vaultPath: string): string | null {
        const dir = this.resolveSessionDir(config, vaultPath);
        try {
            const latest = fs.readdirSync(dir)
                .filter(f => f.endsWith('.jsonl'))
                .sort()
                .pop();
            return latest ? path.join(dir, latest) : null;
        } catch {
            return null;
        }
    }

    /**
     * Find the jsonl backing a session id. pi filenames embed the id (fast
     * path); otherwise fall back to scanning header lines (prime).
     */
    static findFileForSession(config: PiModeConfig, vaultPath: string, sessionId: string): string | null {
        const dir = this.resolveSessionDir(config, vaultPath);
        try {
            const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
            const quick = files.find(f => f.endsWith(`_${sessionId}.jsonl`));
            if (quick) return path.join(dir, quick);
            for (const f of files) {
                const file = path.join(dir, f);
                if (this.readHeaderSessionId(file) === sessionId) return file;
            }
        } catch {
            // dir missing
        }
        return null;
    }

    /**
     * Move a session jsonl into `<sessionDir>/.trash/` instead of deleting —
     * reversible by hand, works for both vault-local and user-level dirs.
     */
    static moveToTrash(file: string): void {
        const trashDir = path.join(path.dirname(file), '.trash');
        fs.mkdirSync(trashDir, { recursive: true });
        const base = path.basename(file);
        let target = path.join(trashDir, base);
        let n = 1;
        while (fs.existsSync(target)) {
            target = path.join(trashDir, `${n++}-${base}`);
        }
        fs.renameSync(file, target);
    }

    /** Extract `_<sessionId>` from pi filenames; null for prime UUID names. */
    private static sessionIdFromFileName(name: string): string | null {
        const match = name.match(/_([0-9a-zA-Z-]+)\.jsonl$/);
        return match ? match[1] : null;
    }

    private static truncateTitle(text: string): string {
        const collapsed = text.replace(/\s+/g, ' ').trim();
        return collapsed.length > AUTO_TITLE_MAX
            ? collapsed.slice(0, AUTO_TITLE_MAX - 1) + '…'
            : collapsed;
    }

    /**
     * Read the file head once and pull out both the session header id and the
     * first user-message text. A truncated final line simply fails to parse
     * and is skipped.
     */
    private static scanHead(file: string): HeadInfo {
        const info: HeadInfo = { sessionId: null, firstUserMessage: null };
        try {
            const fd = fs.openSync(file, 'r');
            try {
                const buf = Buffer.alloc(HEAD_BYTES);
                const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
                const text = buf.subarray(0, n).toString('utf-8');
                for (const line of text.split('\n')) {
                    if (!line) continue;
                    let e: any;
                    try { e = JSON.parse(line); } catch { continue; }
                    if (e?.type === 'session' && typeof e.id === 'string' && !info.sessionId) {
                        info.sessionId = e.id;
                    } else if (e?.type === 'message' && !info.firstUserMessage) {
                        const m = e.message;
                        if (m?.role === 'user' && Array.isArray(m.content)) {
                            // pi appends persisted image hints after a
                            // screenshot prompt; they must not become the
                            // conversation title.
                            const text = stripImageHints(m.content
                                .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
                                .map((b: any) => b.text)
                                .join('\n')
                                .trim());
                            if (text) info.firstUserMessage = text;
                        }
                    }
                    if (info.sessionId && info.firstUserMessage) break;
                }
            } finally {
                fs.closeSync(fd);
            }
        } catch {
            // unreadable → empty info
        }
        return info;
    }
}
