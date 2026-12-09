/**
 * SmartPi adapter glue: owns the engine, routes turn deltas from LLMView,
 * and fans per-conversation state updates out to the panels that show that
 * conversation.
 *
 * There is deliberately NO global lastMessageId: every card is keyed by
 * `conversationId` (durable agent session id) + `messageId` (durable
 * assistant message id), and the bridge only delivers a state to panels that
 * are currently bound to the same conversation.
 */
import { App } from 'obsidian';
import * as path from 'path';
import {
    BrieferConfig,
    BrieferConversationState,
    BrieferPhase,
    BrieferSettings,
    LlmRunner,
    TurnDelta,
} from '../core';
import { BrieferEngine } from '../core/engine';
import { CliLlmRunner, resolveBrieferConfig } from '../core/llm';
import { DEFAULT_BRIEFER_SETTINGS, normalizeBrieferSettings } from '../core/settings';
import { VaultBrieferStore } from './VaultBrieferStore';

/** What a panel needs to hear from the bridge. */
export interface BrieferPanelSink {
    /** Conversation this panel is currently bound to (durable session id). */
    getBrieferConversationId(): string | null;
    /** A turn for this panel's conversation started — old chips go read-only. */
    brieferRunStarted(): void;
    /** New/updated state for this panel's conversation. */
    brieferStateChanged(state: BrieferConversationState): void;
}

export interface BrieferBridgeHostOptions {
    /**
     * Plugin root (`Plugin.manifest.dir`). Prompt files ship inside the
     * plugin directory; without it `__dirname` points into
     * `electron.asar/renderer` and the engine silently uses built-in prompts.
     */
    pluginDir?: string;
}

export class BrieferBridge {
    readonly engine: BrieferEngine;
    private store: VaultBrieferStore;
    private config: BrieferConfig;
    private sinks = new Set<BrieferPanelSink>();

    constructor(
        app: App,
        settings?: BrieferSettings,
        configOverrides: Partial<BrieferConfig> = {},
        runner?: LlmRunner,
        host: BrieferBridgeHostOptions = {},
    ) {
        // Keep every Briefer artifact under <vault>/.smartpi/briefer — the
        // llm conversation log included. Using the user's shared logs.db
        // made the two calls queue behind an 885MB SQLite file.
        const adapter: any = app.vault.adapter;
        const basePath: string = adapter?.basePath || '';
        const dbPath = basePath
            ? path.join(basePath, '.smartpi', 'briefer', 'llm-logs.db')
            : undefined;
        this.config = resolveBrieferConfig({ ...configOverrides, ...(dbPath ? { dbPath } : {}) });
        this.store = new VaultBrieferStore(app);
        this.engine = new BrieferEngine({
            store: this.store,
            runner: runner || new CliLlmRunner(this.config),
            config: this.config,
            settings: normalizeBrieferSettings(settings || DEFAULT_BRIEFER_SETTINGS),
            pluginDir: host.pluginDir,
            onUpdate: (state, phase) => this.broadcast(state, phase),
        });
    }

    getConfig(): BrieferConfig {
        return this.config;
    }

    registerPanel(sink: BrieferPanelSink): void {
        this.sinks.add(sink);
    }

    unregisterPanel(sink: BrieferPanelSink): void {
        this.sinks.delete(sink);
    }

    /** Settings page save → next turn uses the new model slots. */
    configure(settings: BrieferSettings): void {
        this.engine.setSettings(settings);
    }

    /**
     * Called synchronously when a run starts. Delivered to the panel so old
     * chips become read-only IMMEDIATELY (before the new card exists).
     */
    beginTurn(conversationId: string | null): void {
        if (!conversationId) return;
        this.sinks.forEach((sink) => {
            try {
                if (sink.getBrieferConversationId() === conversationId) sink.brieferRunStarted();
            } catch (error) {
                console.error('SmartPi briefer: run-start fan-out failed', error);
            }
        });
    }

    async handleTurn(delta: TurnDelta): Promise<void> {
        if (!delta.conversationId || !delta.lastMessageId) return;
        try {
            await this.engine.handleTurn(delta);
        } catch (error) {
            console.error('SmartPi briefer: handleTurn failed', error);
        }
    }

    /**
     * Diagnostic timing line in the conversation's `.jsonl` (type `timing`).
     * Used for the e2e notification timeline; never read back by the engine.
     */
    async recordTiming(conversationId: string, record: Record<string, unknown>): Promise<void> {
        if (!conversationId) return;
        try {
            await this.store.appendEvent(conversationId, record);
        } catch (error) {
            console.error('SmartPi briefer: timing append failed', error);
        }
    }

    async recordChoice(conversationId: string, text: string): Promise<void> {
        try {
            await this.engine.recordChoice(conversationId, text);
        } catch (error) {
            console.error('SmartPi briefer: recordChoice failed', error);
        }
    }

    async getState(conversationId: string): Promise<BrieferConversationState | null> {
        if (!conversationId) return null;
        try {
            return await this.store.read(conversationId);
        } catch {
            return null;
        }
    }

    dispose(): void {
        this.sinks.clear();
    }

    private broadcast(state: BrieferConversationState, _phase: BrieferPhase): void {
        this.sinks.forEach((sink) => {
            try {
                if (sink.getBrieferConversationId() !== state.conversationId) return;
                sink.brieferStateChanged(state);
            } catch (error) {
                console.error('SmartPi briefer: panel refresh failed', error);
            }
        });
    }
}