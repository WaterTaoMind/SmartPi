import type { LLMPlugin } from '../core/LLMPlugin';
import { AgentBackend, ConversationMeta } from '../core/types';
import { mergeArtifactLists } from '../ui/runArtifacts';

/**
 * SessionStore — conversation UI metadata (custom titles, pins, last-active
 * pointer), persisted via the plugin's data.json. Deliberately thin: the
 * jsonl files themselves remain the source of truth for conversation
 * content; everything here is regenerable and never gates access.
 *
 * Saves go through plugin.saveSettings() (the conversations key lives inside
 * the settings object), whose updateSettings() side effect is a no-op while
 * provider/model/backend are unchanged.
 */
export class SessionStore {
    constructor(private plugin: LLMPlugin) {}

    getMeta(sessionId: string): ConversationMeta {
        return this.data().meta[sessionId] || {};
    }

    /** Raw meta map for SessionIndex.listSessions merging. */
    conversationMeta(): Record<string, ConversationMeta> {
        return this.data().meta;
    }

    /** Set (or clear, on empty) a custom title. */
    async setTitle(sessionId: string, title: string | null): Promise<void> {
        const data = this.data();
        const meta = data.meta[sessionId] || (data.meta[sessionId] = {});
        const cleaned = title?.trim() || '';
        if (cleaned) {
            meta.title = cleaned;
        } else {
            delete meta.title;
            if (!meta.pinned && !meta.artifacts) delete data.meta[sessionId];
        }
        await this.persist();
    }

    /**
     * Record the markdown files a run produced (vault-relative paths). Union
     * with what is already stored; overflow keeps the most recent (cap lives
     * inside mergeArtifactLists). Mirrors setTitle's empty-entry discipline:
     * an empty result never creates — and never leaves behind — a bare meta.
     */
    async addSessionArtifacts(sessionId: string, paths: string[]): Promise<void> {
        const data = this.data();
        const merged = mergeArtifactLists(data.meta[sessionId]?.artifacts ?? [], paths);
        if (merged.length > 0) {
            const meta = data.meta[sessionId] || (data.meta[sessionId] = {});
            meta.artifacts = merged;
        } else {
            const meta = data.meta[sessionId];
            if (meta) {
                delete meta.artifacts;
                if (!meta.pinned && !meta.title) delete data.meta[sessionId];
            }
        }
        await this.persist();
    }

    async togglePin(sessionId: string): Promise<boolean> {
        const data = this.data();
        const meta = data.meta[sessionId] || (data.meta[sessionId] = {});
        meta.pinned = !meta.pinned;
        const pinned = !!meta.pinned;
        if (!meta.pinned && !meta.title && !meta.artifacts) delete data.meta[sessionId];
        await this.persist();
        return pinned;
    }

    /** Drop all metadata for a conversation (after deleting its jsonl). */
    async removeMeta(sessionId: string): Promise<void> {
        const data = this.data();
        delete data.meta[sessionId];
        for (const backend of ['pi', 'prime'] as AgentBackend[]) {
            if (data.lastActive[backend] === sessionId) delete data.lastActive[backend];
        }
        await this.persist();
    }

    /** Record which conversation the user is in (restart resume + highlighting). */
    async setLastActive(backend: AgentBackend, sessionId: string | null): Promise<void> {
        const data = this.data();
        if (sessionId) {
            data.lastActive[backend] = sessionId;
        } else {
            delete data.lastActive[backend];
        }
        await this.persist();
    }

    getLastActive(backend: AgentBackend): string | null {
        return this.data().lastActive[backend] || null;
    }

    private data() {
        return this.plugin.settings.conversations;
    }

    private async persist(): Promise<void> {
        await this.plugin.saveSettings();
    }
}
