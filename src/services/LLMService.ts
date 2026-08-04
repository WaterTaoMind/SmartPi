import { App } from 'obsidian';
import { LLMRequest, LLMResponse, LLMPluginSettings } from '../core/types';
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

    resetConversation(): void {
        this.piAgentService.resetConversation();
    }

    shutdown(): void {
        this.piAgentService.shutdown();
    }
}
