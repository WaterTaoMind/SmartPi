/**
 * Smart Logging Utility
 * Optimizes console output for LLM analysis while preserving debug capabilities
 */

export interface LoggerConfig {
    debug: boolean;
    maxTextLength: number;
    maxJsonDepth: number;
    preserveStructure: boolean;
}

const DEFAULT_CONFIG: LoggerConfig = {
    debug: false,
    maxTextLength: 100,
    maxJsonDepth: 2,
    preserveStructure: true
};

export class SmartLogger {
    private config: LoggerConfig;

    constructor(config: Partial<LoggerConfig> = {}) {
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    /**
     * Update logger configuration (typically from plugin settings)
     */
    updateConfig(config: Partial<LoggerConfig>) {
        this.config = { ...this.config, ...config };
    }

    /**
     * Smart truncation for different data types
     */
    private truncateData(data: any): any {
        if (data === null || data === undefined) {
            return data;
        }

        if (typeof data === 'string') {
            return data.length > this.config.maxTextLength 
                ? data.substring(0, this.config.maxTextLength) + '...'
                : data;
        }

        if (typeof data === 'object') {
            return this.truncateObject(data);
        }

        return data;
    }

    /**
     * Truncate objects and arrays intelligently
     */
    private truncateObject(obj: any, currentDepth: number = 0): any {
        if (currentDepth >= this.config.maxJsonDepth) {
            return Array.isArray(obj) ? `[Array(${obj.length})]` : '[Object]';
        }

        if (Array.isArray(obj)) {
            return obj.length <= 3 
                ? obj.map(item => this.truncateObject(item, currentDepth + 1))
                : [
                    ...obj.slice(0, 2).map(item => this.truncateObject(item, currentDepth + 1)),
                    `... ${obj.length - 2} more items`
                ];
        }

        if (obj && typeof obj === 'object') {
            const keys = Object.keys(obj);
            if (keys.length <= 3) {
                const result: any = {};
                for (const key of keys) {
                    result[key] = this.truncateObject(obj[key], currentDepth + 1);
                }
                return result;
            } else {
                const result: any = {};
                for (const key of keys.slice(0, 2)) {
                    result[key] = this.truncateObject(obj[key], currentDepth + 1);
                }
                result[`... ${keys.length - 2} more fields`] = '...';
                return result;
            }
        }

        return obj;
    }

    /**
     * Smart JSON stringification with compression
     */
    private formatData(data: any): string {
        if (typeof data === 'string') {
            return this.truncateData(data);
        }

        if (typeof data === 'object') {
            const truncated = this.truncateData(data);
            return JSON.stringify(truncated);
        }

        return String(data);
    }

    /**
     * Info level logging - respects debug mode and applies truncation
     */
    info(emoji: string, message: string, data?: any) {
        if (!this.config.debug) return;

        if (data !== undefined) {
            console.log(`${emoji} ${message}`, this.formatData(data));
        } else {
            console.log(`${emoji} ${message}`);
        }
    }

    /**
     * Debug level logging - only shows in debug mode, heavy truncation
     */
    debug(emoji: string, message: string, data?: any) {
        if (!this.config.debug) return;

        if (data !== undefined) {
            console.log(`${emoji} ${message}`, this.formatData(data));
        } else {
            console.log(`${emoji} ${message}`);
        }
    }

    /**
     * Warning level logging - always shows, minimal truncation
     */
    warn(emoji: string, message: string, data?: any) {
        if (data !== undefined) {
            // For warnings, use longer truncation limit
            const warningConfig = { ...this.config, maxTextLength: 200 };
            const tempLogger = new SmartLogger(warningConfig);
            console.warn(`${emoji} ${message}`, tempLogger.formatData(data));
        } else {
            console.warn(`${emoji} ${message}`);
        }
    }

    /**
     * Error level logging - always shows, no truncation
     */
    error(emoji: string, message: string, data?: any) {
        if (data !== undefined) {
            console.error(`${emoji} ${message}`, data);
        } else {
            console.error(`${emoji} ${message}`);
        }
    }

    /**
     * Success/completion logging - minimal when debug off
     */
    success(emoji: string, message: string, data?: any) {
        if (this.config.debug) {
            if (data !== undefined) {
                console.log(`${emoji} ${message}`, this.formatData(data));
            } else {
                console.log(`${emoji} ${message}`);
            }
        } else {
            // In non-debug mode, just show the success without data
            console.log(`${emoji} ${message}`);
        }
    }
}

// Global logger instance that can be configured by the plugin
export const logger = new SmartLogger();

/**
 * Configure the global logger with plugin settings
 */
export function configureLogger(settings: { debug: boolean }) {
    logger.updateConfig({
        debug: settings.debug,
        maxTextLength: settings.debug ? 150 : 50, // More detail in debug mode
        maxJsonDepth: settings.debug ? 3 : 1,     // Deeper objects in debug mode
        preserveStructure: true
    });
}