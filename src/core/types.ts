// SmartPi is a Pi-only plugin: types are scoped to the Pi coding agent.

export interface PiModeConfig {
    enabled: boolean;                      // Enable/disable the Pi agent
    piPath: string;                        // Path to pi binary (default "pi", auto-resolved)
    provider: string;                      // LLM provider for Pi (e.g., "omniroute")
    model: string;                         // Model ID for Pi (provider-specific format)
    sessionDir: string;                    // Session storage dir (default "<vault>/.pi-sessions")
    extensionsDir: string;                 // Pi extensions dir (default global ~/.pi/agent/extensions)
    autoApproveProjectTrust: boolean;      // Auto-approve project trust for .pi/ resources
    maxSessionAgeHours: number;            // Max hours to keep a Pi session alive (default 24)
    attachCurrentNote: boolean;            // Explicitly attach open note (+selection) as context (default false)
}

export interface LLMPluginSettings {
    piModeConfig: PiModeConfig;
}

export const DEFAULT_SETTINGS: LLMPluginSettings = {
    piModeConfig: {
        enabled: true,
        piPath: 'pi',
        provider: 'omniroute',
        model: 'baseten/deepseek-ai/DeepSeek-V4-Flash-0731',
        sessionDir: '',
        extensionsDir: '',
        autoApproveProjectTrust: true,
        maxSessionAgeHours: 24,
        attachCurrentNote: false
    }
};

export interface ChatMessage {
    id: string;
    type: 'user' | 'assistant';
    content: string;
    timestamp: Date;
    images?: string[];
    // Optional validation metadata rendered by ChatHistory (unused by Pi, kept
    // so the shared ChatHistory component compiles unchanged).
    validationApplied?: boolean;
    validationResult?: {
        hadErrors?: boolean;
        codeBlocks?: Array<{
            code_type: string;
            was_fixed: boolean;
        }>;
        validationTime?: number;
    };
}

export interface LLMRequest {
    prompt: string;
    signal?: AbortSignal;
    onStreamChunk?: (chunk: string) => void;
}

export interface LLMResponse {
    result: string;
    conversationId?: string;
    error?: string;
}

export interface RequestState {
    isLoading: boolean;
    error: string | null;
    lastRequest: Date | null;
}
