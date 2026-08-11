// SmartPi is a Pi-only plugin: types are scoped to the Pi coding agent.

export type AgentBackend = 'pi' | 'prime';

export interface PiModeConfig {
    enabled: boolean;                      // Enable/disable the Pi agent
    agentBackend: AgentBackend;            // Agent CLI to spawn: 'pi' (default) or 'prime' (experimental)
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
        agentBackend: 'pi',
        piPath: 'pi',
        provider: 'omniroute',
        model: 'oc/deepseek-v4-flash-free',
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
    /**
     * How to deliver this message when the agent is already running:
     * - 'steer': queue for delivery after the current tool batch, before the next LLM call
     *           (interrupts the agent's remaining tool plan).
     * - 'followUp': queue for delivery when the agent finishes all work.
     */
    streamingBehavior?: 'steer' | 'followUp';
    onStreamChunk?: (chunk: string) => void;
    onToolStart?: (toolName: string) => void;
    onToolEnd?: (toolName: string, isError: boolean, result?: string) => void;
    onDialogRequest?: (request: ExtensionUIDialogRequest) => Promise<ExtensionUIDialogResponse>;
    /** Pi extension fire-and-forget notify (ctx.ui.notify) → surface as OS notification / Notice. */
    onNotify?: (request: ExtensionUIDialogRequest) => void;
    onSettled?: () => void;
}

/** Mirror of Pi's pending steer/follow-up queues (driven by queue_update events). */
export interface QueueState {
    steering: string[];
    followUp: string[];
}

export interface ExtensionUIDialogRequest {
    id: string;
    method: 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'setStatus' | 'setWidget' | 'setTitle' | 'set_editor_text';
    title?: string;
    message?: string;
    options?: string[];
    placeholder?: string;
    prefill?: string;
    text?: string;
    notifyType?: 'info' | 'warning' | 'error';
    statusKey?: string;
    statusText?: string;
    widgetKey?: string;
    widgetLines?: string[];
}

export interface ExtensionUIDialogResponse {
    value?: string;
    confirmed?: boolean;
    cancelled?: boolean;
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
