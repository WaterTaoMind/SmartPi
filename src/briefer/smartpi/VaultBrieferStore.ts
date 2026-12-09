/**
 * Vault-backed BrieferStore.
 *
 * Layout (task card 范围 3):
 *   <vault>/.smartpi/briefer/<conversationId>.json   current brief + cid
 *   <vault>/.smartpi/briefer/<conversationId>.jsonl  turn/event stream
 *
 * Atomic replace: write `<target>.tmp-*` then adapter.rename over the target.
 * A crash between the two leaves only a temp file, never a truncated JSON.
 */
import { App } from 'obsidian';
import { BrieferConversationState, BrieferStore } from '../core/types';
import { sanitizeConversationId } from '../core/store';
import { migrateState } from '../core/history';

const DIR = '.smartpi/briefer';

export class VaultBrieferStore implements BrieferStore {
    constructor(private app: App) {}

    private statePath(conversationId: string): string {
        return `${DIR}/${sanitizeConversationId(conversationId)}.json`;
    }

    private eventPath(conversationId: string): string {
        return `${DIR}/${sanitizeConversationId(conversationId)}.jsonl`;
    }

    private async ensureDir(): Promise<void> {
        const adapter = this.app.vault.adapter;
        if (!(await adapter.exists(DIR))) {
            await adapter.mkdir(DIR);
        }
    }

    async read(conversationId: string): Promise<BrieferConversationState | null> {
        try {
            const adapter = this.app.vault.adapter;
            const file = this.statePath(conversationId);
            if (!(await adapter.exists(file))) return null;
            const raw = await adapter.read(file);
            return migrateState(JSON.parse(raw));
        } catch {
            // A corrupt file must read as "no brief", never break the view.
            return null;
        }
    }

    async write(conversationId: string, state: BrieferConversationState): Promise<void> {
        await this.ensureDir();
        const adapter = this.app.vault.adapter;
        const target = this.statePath(conversationId);
        const tmp = `${target}.tmp-${Date.now()}`;
        await adapter.write(tmp, JSON.stringify(state, null, 2));
        try {
            // Unlike POSIX rename, Obsidian's adapter.rename REFUSES to
            // overwrite ("Destination file already exists!" — verified
            // 2026-12-07; every post-first brief silently stayed pending).
            // Remove + rename is the adapter-level equivalent: the temp file
            // is always complete JSON, and the only crash window leaves NO
            // target (read → null), never a half-written document.
            if (await adapter.exists(target)) await adapter.remove(target);
            await adapter.rename(tmp, target);
        } catch (error) {
            // Best-effort cleanup so a failed replace never accumulates
            // temp files in the vault.
            try { if (await adapter.exists(tmp)) await adapter.remove(tmp); } catch { /* ignore */ }
            throw error;
        }
    }

    async appendEvent(conversationId: string, event: Record<string, unknown>): Promise<void> {
        await this.ensureDir();
        const adapter = this.app.vault.adapter;
        const file = this.eventPath(conversationId);
        const line = JSON.stringify(event) + '\n';
        if (await adapter.exists(file)) {
            await adapter.append(file, line);
        } else {
            await adapter.write(file, line);
        }
    }

    async listConversationIds(): Promise<string[]> {
        try {
            const adapter = this.app.vault.adapter;
            if (!(await adapter.exists(DIR))) return [];
            const listing = await adapter.list(DIR);
            return listing.files
                .filter((f) => f.endsWith('.json'))
                .map((f) => f.slice(DIR.length + 1, -5));
        } catch {
            return [];
        }
    }
}