import { App } from 'obsidian';
import { LLMRequest, LLMResponse, LLMPluginSettings, QueueState } from '../core/types';
import { PiAgentService } from './PiAgentService';

/**
 * SmartPi is Pi-only: LLMService is a thin wrapper over the Pi coding agent RPC.
 * There is no other processing mode.
 */
export class LLMService {
    private piAgentService: PiAgentService;

    constructor(private settings: LLMPluginSettings, private app: App) {
        this.piAgentService = new PiAgentService(settings, app);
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

    /** Subscribe to pending steer/follow-up queue changes. */
    setQueueHandler(cb: (state: QueueState) => void): void {
        this.piAgentService.setQueueHandler(cb);
    }

    /** Cancel the in-flight run (queued messages survive and execute after). */
    abortRun(): void {
        this.piAgentService.abortRun();
    }

    /** Start a fresh Pi session (previous session JSONL is kept on disk). */
    async resetConversation(): Promise<void> {
        await this.piAgentService.resetConversation();
    }

    shutdown(): void {
        this.piAgentService.shutdown();
    }
}
