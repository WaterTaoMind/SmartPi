import { App } from 'obsidian';
import { LLMRequest, LLMResponse, LLMPluginSettings, QueueState, StallWarningInfo, AgentCommand, AgentModelInfo, AgentThinkingLevel, ImageSupportInfo } from '../core/types';
import { PiAgentService } from './PiAgentService';

/**
 * SmartPi is Pi-only: LLMService is a thin wrapper over the Pi coding agent RPC.
 * There is no other processing mode.
 *
 * One instance per SmartPi panel (multi-panel): each owns exactly one agent
 * process and its own UI handler slots, so panels never share a session.
 */
export class LLMService {
    private piAgentService: PiAgentService;

    constructor(private settings: LLMPluginSettings, private app: App,
        panelOpts: { tag?: string; fresh?: boolean; mayAdoptNewest?: () => boolean } = {}) {
        this.piAgentService = new PiAgentService(settings, app, panelOpts);
    }

    /**
     * The panel hosting this service is closing. Idle → process reclaimed
     * now; busy → the in-flight run finishes first, then the process is
     * disposed (PiAgentService.setIdle owns that transition).
     */
    markPanelClosed(): void {
        this.piAgentService.markPanelClosed();
    }

    updateSettings(settings: LLMPluginSettings): void {
        this.settings = settings;
        this.piAgentService.updateSettings(settings);
    }

    async sendRequest(request: LLMRequest): Promise<LLMResponse> {
        return this.piAgentService.sendRequest(request);
    }

    async isAvailable(): Promise<boolean> {
        return this.piAgentService.isAvailable();
    }

    /** True while the Pi agent is processing a run (prompt/settled window). */
    isBusy(): boolean {
        return this.piAgentService.isBusy();
    }

    /** True when a live RPC connection exists (false during cold start/crash). */
    isAgentUp(): boolean {
        return this.piAgentService.isAgentUp();
    }

    /** Subscribe to pending steer/follow-up queue changes. */
    setQueueHandler(cb: (state: QueueState) => void): void {
        this.piAgentService.setQueueHandler(cb);
    }

    /** Subscribe to tool-stall warnings (see StallWatcher; advisory only). */
    /** Host hook: a run started after the no-run verdict (see PiAgentService). */
    setLateRunHandler(cb?: (detail: { sinceWatchdogMs: number }) => void): void {
        this.piAgentService.setLateRunHandler(cb);
    }

    setStallHandler(cb: (info: StallWarningInfo) => void): void {
        this.piAgentService.setStallHandler(cb);
    }

    /** Subscribe to extension widget updates (ctx.ui.setWidget; null clears). */
    setWidgetHandler(cb: (key: string, lines: string[] | null, placement?: string) => void): void {
        this.piAgentService.setWidgetHandler(cb);
    }

    /** Subscribe to extension status updates (ctx.ui.setStatus; null clears). */
    setStatusHandler(cb: (key: string, text: string | null) => void): void {
        this.piAgentService.setStatusHandler(cb);
    }

    /** Subscribe to extension editor pre-fill requests (set_editor_text). */
    setEditorTextHandler(cb: (text: string) => void): void {
        this.piAgentService.setEditorTextHandler(cb);
    }

    /**
     * Commands the agent exposes (extension commands, prompt templates,
     * skill commands) via get_commands RPC. Empty when the agent is
     * unavailable.
     */
    async getAgentCommands(): Promise<AgentCommand[]> {
        return this.piAgentService.getAgentCommands();
    }

    /** Live model catalog (get_available_models RPC); empty when unavailable. */
    async getAvailableModels(): Promise<AgentModelInfo[]> {
        return this.piAgentService.getAvailableModels();
    }

    /**
     * Whether the configured model accepts inline images (catalog `input`).
     * 'unknown' means the catalog could not answer — send anyway, the
     * backend remains the final judge.
     */
    async getModelImageSupport(provider: string, id: string): Promise<'allow' | 'block' | 'unknown'> {
        return this.piAgentService.getModelImageSupport(provider, id);
    }

    /** Image verdict for the model the agent is CURRENTLY running (live identity). */
    async getLiveModelImageSupport(): Promise<ImageSupportInfo> {
        return this.piAgentService.getLiveModelImageSupport();
    }

    /**
     * Switch the live agent to another model (no respawn). Caller persists
     * provider/model afterwards so respawns keep the choice.
     */
    async setAgentModel(provider: string, modelId: string): Promise<void> {
        return this.piAgentService.setModelLive(provider, modelId);
    }

    /** Thinking tiers the current model accepts. */
    async getThinkingLevels(): Promise<AgentThinkingLevel[]> {
        return this.piAgentService.getThinkingLevels();
    }

    /** Set the thinking tier for the current model. */
    async setAgentThinkingLevel(level: AgentThinkingLevel): Promise<void> {
        return this.piAgentService.setThinkingLevel(level);
    }

    /** Cancel the in-flight run (queued messages survive and execute after). */
    abortRun(): void {
        this.piAgentService.abortRun();
    }

    /** Start a fresh Pi session (previous session JSONL is kept on disk). */
    async resetConversation(): Promise<void> {
        await this.piAgentService.resetConversation();
    }

    /**
     * Switch the agent to another conversation (its session jsonl). Idle
     * agents rebind in place via switch_session RPC; refuses while a run is
     * in flight.
     */
    async switchToSession(sessionId: string, sessionFile: string): Promise<void> {
        await this.piAgentService.switchToSession(sessionId, sessionFile);
    }

    /** Detach from the active conversation without spawning a replacement. */
    async forgetActiveSession(): Promise<void> {
        await this.piAgentService.forgetActiveSession();
    }

    /** Reattach to a persisted conversation on plugin load (no-op if gone). */
    seedSessionId(sessionId: string): void {
        this.piAgentService.seedSessionId(sessionId);
    }

    /** Conversation the agent is bound to (null before the first spawn). */
    getActiveSessionId(): string | null {
        return this.piAgentService.getActiveSessionId();
    }

    /** Jsonl of the active conversation, when known. */
    getActiveSessionFile(): string | null {
        return this.piAgentService.getActiveSessionFile();
    }

    shutdown(): void {
        this.piAgentService.shutdown();
    }
}
