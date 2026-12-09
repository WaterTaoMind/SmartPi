/**
 * Storage: one JSON state file + one JSONL event stream per conversation.
 *
 * Writes are atomic (`<file>.tmp-…` then rename) so an interrupted write can
 * never leave a half-written JSON document behind (task card 验收 6). Reads
 * ignore stray temp files and treat unparseable content as "no state" — a
 * corrupt file must never take the panel down.
 */
import * as fs from 'fs';
import * as path from 'path';
import { BrieferConversationState, BrieferStore } from './types';
import { migrateState } from './history';

const TMP_MARK = '.tmp-';

export function sanitizeConversationId(value: string): string {
    // Session ids are UUID-ish, but never trust the wire with a path.
    const safe = String(value || '').replace(/[^A-Za-z0-9._-]/g, '_');
    return safe.slice(0, 120) || 'unknown';
}

export class NodeFsBrieferStore implements BrieferStore {
    constructor(private dir: string) {}

    private stateFile(conversationId: string): string {
        return path.join(this.dir, sanitizeConversationId(conversationId) + '.json');
    }

    private eventFile(conversationId: string): string {
        return path.join(this.dir, sanitizeConversationId(conversationId) + '.jsonl');
    }

    private async ensureDir(): Promise<void> {
        await fs.promises.mkdir(this.dir, { recursive: true });
    }

    async read(conversationId: string): Promise<BrieferConversationState | null> {
        try {
            const raw = await fs.promises.readFile(this.stateFile(conversationId), 'utf8');
            return migrateState(JSON.parse(raw));
        } catch {
            return null;
        }
    }

    async write(conversationId: string, state: BrieferConversationState): Promise<void> {
        await this.ensureDir();
        const target = this.stateFile(conversationId);
        const tmp = target + TMP_MARK + process.pid + '-' + Date.now();
        const json = JSON.stringify(state, null, 2);
        await fs.promises.writeFile(tmp, json, 'utf8');
        await fs.promises.rename(tmp, target);
    }

    async appendEvent(conversationId: string, event: Record<string, unknown>): Promise<void> {
        await this.ensureDir();
        await fs.promises.appendFile(this.eventFile(conversationId), JSON.stringify(event) + '\n', 'utf8');
    }

    async listConversationIds(): Promise<string[]> {
        try {
            const names = await fs.promises.readdir(this.dir);
            return names
                .filter((n) => n.endsWith('.json') && n.indexOf(TMP_MARK) < 0)
                .map((n) => n.slice(0, -5));
        } catch {
            return [];
        }
    }
}