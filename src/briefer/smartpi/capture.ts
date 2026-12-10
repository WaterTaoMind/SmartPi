/**
 * SmartPi capture: turn the view's live callbacks into a BriefEvent delta.
 *
 * Only THIS turn is captured — the agent's user text, final assistant text,
 * tool name/status/output tail (≤200 chars) and the error. Thinking text and
 * full tool output are deliberately never retained.
 */
import { BriefEvent, LIMITS, TurnDelta } from '../core/types';
import { tailChars } from '../core/text';

export interface TurnCaptureOptions {
    /** Session id at run start; may be null for a brand-new panel. */
    conversationId: string | null;
    messageId: string;
    userText: string;
    backend?: string;
    model?: string;
}

export class TurnCapture {
    messageId: string;
    conversationId: string | null;
    private userText: string;
    private backend?: string;
    private model?: string;
    private events: BriefEvent[] = [];
    private toolIndexById = new Map<string, number>();
    private closed = false;

    constructor(options: TurnCaptureOptions) {
        this.messageId = options.messageId;
        this.conversationId = options.conversationId;
        this.userText = options.userText;
        this.backend = options.backend;
        this.model = options.model;
        this.events.push({ type: 'user', text: options.userText });
    }

    get isClosed(): boolean {
        return this.closed;
    }

    /**
     * The session id can become known only after the agent spawns. A run that
     * starts on a brand-new Prime conversation captures the plugin's
     * `obsidian-<uuid>` placeholder; Prime then switches to the real session
     * UUID, so the real id must replace the placeholder. Keeping the
     * placeholder would store the Briefer state under an id no panel ever
     * binds to (the card disappears on reload and live updates are dropped).
     */
    setConversationId(value: string | null): void {
        if (!value) return;
        if (!this.conversationId
            || (this.conversationId.startsWith('obsidian-') && value !== this.conversationId)) {
            this.conversationId = value;
        }
    }

    /** A steer/follow-up user message belongs to the same turn. */
    addUserMessage(text: string): void {
        if (this.closed || !text) return;
        this.events.push({ type: 'user', text });
    }

    onToolStart(name: string, toolCallId?: string): void {
        if (this.closed) return;
        const index = this.events.length;
        this.events.push({ type: 'tool', name: name || 'tool', status: 'start', outputTail: '' });
        if (toolCallId) this.toolIndexById.set(toolCallId, index);
    }

    onToolEnd(name: string, isError: boolean, result?: string, toolCallId?: string): void {
        if (this.closed) return;
        const outputTail = tailChars(String(result || ''), LIMITS.toolOutputTail);
        const status: 'end' | 'error' = isError ? 'error' : 'end';
        const index = toolCallId ? this.toolIndexById.get(toolCallId) : undefined;
        if (index !== undefined && this.events[index] && this.events[index].type === 'tool') {
            const event = this.events[index];
            if (event.type === 'tool') {
                event.status = status;
                event.outputTail = outputTail;
                if (name) event.name = name;
            }
            this.toolIndexById.delete(toolCallId as string);
            return;
        }
        this.events.push({ type: 'tool', name: name || 'tool', status, outputTail });
    }

    /**
     * Close the capture. `finalText` is what the user saw (concise: the
     * agent's final response, verbose: accumulated text); `error` is the
     * friendly message when the run failed.
     */
    finish(
        finalText: string,
        error?: string | null,
        conversationId?: string | null,
        /** Durable assistant message id (session JSONL), when known. */
        messageId?: string | null,
    ): TurnDelta | null {
        if (this.closed) return null;
        this.closed = true;
        this.setConversationId(conversationId || null);
        if (!this.conversationId) return null;
        if (messageId) this.messageId = messageId;
        if (finalText) this.events.push({ type: 'assistant', text: finalText });
        if (error) this.events.push({ type: 'error', message: error });
        return {
            conversationId: this.conversationId,
            lastMessageId: this.messageId,
            userText: this.userText,
            events: this.events,
            finalText,
            error: error || undefined,
            backend: this.backend,
            model: this.model,
        };
    }
}