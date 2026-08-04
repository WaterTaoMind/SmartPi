/**
 * Cross-platform path utilities for the LLM Plugin
 * Handles path operations consistently across Windows, macOS, and Linux
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { access, constants as fsConstants } from 'fs/promises';

const execAsync = promisify(exec);

/**
 * Normalizes path separators to forward slashes for cross-platform compatibility
 * @param path The path to normalize
 * @returns Normalized path with forward slashes
 */
export function normalizePath(path: string): string {
    if (!path) return path;
    return path.replace(/\\/g, '/');
}

/**
 * Joins path segments using forward slashes for cross-platform compatibility
 * @param segments Path segments to join
 * @returns Joined path with forward slashes
 */
export function joinPath(...segments: string[]): string {
    return segments
        .filter(segment => segment && segment.length > 0)
        .map(segment => normalizePath(segment))
        .join('/')
        .replace(/\/+/g, '/'); // Remove duplicate slashes
}

/**
 * Gets the filename from a path (cross-platform)
 * @param path The file path
 * @returns The filename or null if not found
 */
export function getFilename(path: string): string | null {
    if (!path) return null;
    const normalizedPath = normalizePath(path);
    const segments = normalizedPath.split('/');
    return segments[segments.length - 1] || null;
}

/**
 * Gets the directory path from a file path (cross-platform)
 * @param path The file path
 * @returns The directory path
 */
export function getDirname(path: string): string {
    if (!path) return '';
    const normalizedPath = normalizePath(path);
    const segments = normalizedPath.split('/');
    segments.pop(); // Remove filename
    return segments.join('/');
}

/**
 * Checks if a path is absolute (cross-platform)
 * @param path The path to check
 * @returns True if the path is absolute
 */
export function isAbsolutePath(path: string): boolean {
    if (!path) return false;
    const normalizedPath = normalizePath(path);
    
    // Unix-style absolute path
    if (normalizedPath.startsWith('/')) {
        return true;
    }
    
    // Windows-style absolute path (C:/, D:/, etc.)
    if (/^[A-Za-z]:\//.test(normalizedPath)) {
        return true;
    }
    
    return false;
}

/**
 * Checks if a path contains a specific folder (cross-platform)
 * @param path The path to check
 * @param folderName The folder name to look for
 * @returns True if the path contains the folder
 */
export function pathContainsFolder(path: string, folderName: string): boolean {
    if (!path || !folderName) return false;
    const normalizedPath = normalizePath(path);
    
    // Check for folder with path separators on both sides
    return normalizedPath.includes(`/${folderName}/`) || 
           normalizedPath.startsWith(`${folderName}/`) ||
           normalizedPath.endsWith(`/${folderName}`);
}

/**
 * Resolves a relative path against a base path (cross-platform)
 * @param basePath The base path
 * @param relativePath The relative path
 * @returns The resolved absolute path
 */
export function resolvePath(basePath: string, relativePath: string): string {
    if (!basePath || !relativePath) return relativePath || basePath || '';
    
    const normalizedBase = normalizePath(basePath);
    const normalizedRelative = normalizePath(relativePath);
    
    // If relative path is already absolute, return it
    if (isAbsolutePath(normalizedRelative)) {
        return normalizedRelative;
    }
    
    return joinPath(normalizedBase, normalizedRelative);
}

/**
 * Gets the file extension from a path (cross-platform)
 * @param path The file path
 * @returns The file extension (including the dot) or empty string
 */
export function getExtension(path: string): string {
    const filename = getFilename(path);
    if (!filename) return '';
    
    const lastDotIndex = filename.lastIndexOf('.');
    if (lastDotIndex === -1 || lastDotIndex === 0) return '';
    
    return filename.substring(lastDotIndex);
}

/**
 * Checks if a path has a valid image extension (cross-platform)
 * @param path The file path
 * @returns True if the path has a valid image extension
 */
export function hasImageExtension(path: string): boolean {
    const extension = getExtension(path).toLowerCase();
    const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg'];
    return imageExtensions.includes(extension);
}

/**
 * WSL2 Path Conversion Utilities
 * Handles path conversion between Windows and WSL2 file systems
 */

/**
 * Checks if a path is a Windows-style path (e.g., C:/ or C:\)
 * @param path The path to check
 * @returns True if the path is a Windows path
 */
export function isWindowsPath(path: string): boolean {
    if (!path) return false;
    const normalizedPath = normalizePath(path);
    // Match Windows drive letter paths: C:/, D:/, etc.
    return /^[A-Za-z]:\//.test(normalizedPath);
}

/**
 * Converts a Windows path to WSL2 format
 * Examples:
 *   C:/Users/name/file.txt -> /mnt/c/Users/name/file.txt
 *   D:/Documents/data.pdf -> /mnt/d/Documents/data.pdf
 *
 * @param windowsPath The Windows path to convert
 * @returns The WSL2 equivalent path
 */
export function convertWindowsPathToWSL2(windowsPath: string): string {
    if (!windowsPath) return windowsPath;

    // Normalize to forward slashes first
    const normalizedPath = normalizePath(windowsPath);

    // Check if it's a Windows path
    if (!isWindowsPath(normalizedPath)) {
        return normalizedPath; // Return as-is if not a Windows path
    }

    // Extract drive letter and path
    const match = normalizedPath.match(/^([A-Za-z]):\/(.*)$/);
    if (!match) {
        return normalizedPath;
    }

    const driveLetter = match[1].toLowerCase();
    const pathAfterDrive = match[2];

    // Convert to WSL2 format: /mnt/{drive}/{path}
    return `/mnt/${driveLetter}/${pathAfterDrive}`;
}

/**
 * Converts a WSL2 path to Windows format
 * Examples:
 *   /mnt/c/Users/name/file.txt -> C:/Users/name/file.txt
 *   /mnt/d/Documents/data.pdf -> D:/Documents/data.pdf
 *
 * @param wsl2Path The WSL2 path to convert
 * @returns The Windows equivalent path
 */
export function convertWSL2PathToWindows(wsl2Path: string): string {
    if (!wsl2Path) return wsl2Path;

    const normalizedPath = normalizePath(wsl2Path);

    // Check if it's a WSL2 mount path
    const match = normalizedPath.match(/^\/mnt\/([a-z])\/(.*)$/i);
    if (!match) {
        return normalizedPath; // Return as-is if not a WSL2 mount path
    }

    const driveLetter = match[1].toUpperCase();
    const pathAfterDrive = match[2];

    // Convert to Windows format: C:/path
    return `${driveLetter}:/${pathAfterDrive}`;
}

/**
 * Converts a file path for use with WSL2 server
 * Only converts Windows paths; leaves URLs, WSL paths, and Unix paths unchanged
 *
 * @param filePath The file path to convert
 * @param enableWSL2Conversion Whether WSL2 conversion is enabled (default: false)
 * @returns The converted path suitable for WSL2 server, or original path if conversion disabled
 */
export function convertPathForWSL2Server(filePath: string, enableWSL2Conversion: boolean = false): string {
    if (!filePath || !enableWSL2Conversion) {
        return filePath;
    }

    // Don't convert URLs
    if (filePath.startsWith('http://') || filePath.startsWith('https://') || filePath.startsWith('data:')) {
        return filePath;
    }

    // Don't convert paths that are already WSL2 format
    if (filePath.startsWith('/mnt/')) {
        return filePath;
    }

    // Convert Windows paths to WSL2 format
    if (isWindowsPath(filePath)) {
        return convertWindowsPathToWSL2(filePath);
    }

    // Return other paths as-is (Unix absolute paths, relative paths, etc.)
    return filePath;
}

/**
 * PathResolver - Dynamic executable path detection for MCP servers
 * Supports Windows, macOS, and Linux with platform-specific detection
 */
export class PathResolver {
    private static instance: PathResolver;
    private pathCache: Map<string, string | null> = new Map();
    private fixPathInitialized = false;
    private isWindows: boolean = process.platform === 'win32';

    private constructor() {}

    /**
     * Singleton pattern for global path resolution
     */
    public static getInstance(): PathResolver {
        if (!PathResolver.instance) {
            PathResolver.instance = new PathResolver();
        }
        return PathResolver.instance;
    }

    /**
     * Initialize PATH environment
     * Note: fix-path removed for Electron compatibility - relying on fallback path detection
     */
    public async initializeEnvironment(): Promise<void> {
        if (this.fixPathInitialized) return;

        try {
            const fixPath = require('fix-path');
            fixPath();
            this.fixPathInitialized = true;
        } catch (error) {
            console.warn('PathResolver: Failed to initialize fix-path:', error);
        }
    }

    /**
     * Detect executable path using multiple methods
     * Adapts strategy based on platform (Windows vs Unix-like)
     * @param executable - Name of the executable (e.g., 'node', 'uv', 'python')
     * @param useCache - Whether to use cached results (default: true)
     * @returns Absolute path to executable or null if not found
     */
    public async findExecutable(executable: string, useCache = true): Promise<string | null> {
        // Check cache first
        if (useCache && this.pathCache.has(executable)) {
            return this.pathCache.get(executable) || null;
        }

        // Ensure environment is initialized
        await this.initializeEnvironment();

        let executablePath: string | null = null;

        try {
            if (this.isWindows) {
                // Windows resolution strategy
                executablePath = await this.tryWhereCommand(executable);

                if (!executablePath) {
                    executablePath = await this.tryWindowsCommonPaths(executable);
                }
            } else {
                // Unix/Linux/macOS resolution strategy
                executablePath = await this.tryWhichCommand(executable);

                if (!executablePath) {
                    executablePath = await this.tryLoginShellResolution(executable);
                }

                if (!executablePath) {
                    executablePath = await this.tryCommonPaths(executable);
                }
            }

        } catch (error) {
            console.warn(`PathResolver: Error finding executable '${executable}':`, error);
        }

        // Cache the result (including null results to avoid repeated searches)
        this.pathCache.set(executable, executablePath);
        return executablePath;
    }

    /**
     * Method 1a (Windows): Standard 'where' command approach
     * Windows equivalent of 'which' command
     */
    private async tryWhereCommand(executable: string): Promise<string | null> {
        try {
            const { stdout } = await execAsync(`where ${executable}`);
            const paths = stdout.trim().split('\n');

            // Return the first found path
            if (paths.length > 0 && paths[0]) {
                const path = paths[0].trim();
                if (await this.isExecutableFile(path)) {
                    console.log(`✅ Resolved ${executable} (via where): ${path}`);
                    return path;
                }
            }
        } catch (error) {
            // 'where' command failed or executable not found
        }
        return null;
    }

    /**
     * Method 1b (Unix): Standard 'which' command approach
     */
    private async tryWhichCommand(executable: string): Promise<string | null> {
        try {
            const { stdout } = await execAsync(`which ${executable}`);
            const path = stdout.trim();
            if (path && await this.isExecutableFile(path)) {
                return path;
            }
        } catch (error) {
            // 'which' command failed or executable not found
        }
        return null;
    }

    /**
     * Method 2 (Unix): Login shell resolution using zsh -l
     * Mimics terminal plugin approach for full environment inheritance
     */
    private async tryLoginShellResolution(executable: string): Promise<string | null> {
        try {
            // Use login shell to get full PATH and then find executable
            const { stdout } = await execAsync(`zsh -l -c "which ${executable}"`);
            const path = stdout.trim();
            if (path && await this.isExecutableFile(path)) {
                return path;
            }
        } catch (error) {
            // Login shell approach failed
        }
        return null;
    }

    /**
     * Method 2 (Windows): Check common Windows installation paths
     * Checks typical locations where Node.js, Python, and uv are installed
     */
    private async tryWindowsCommonPaths(executable: string): Promise<string | null> {
        const commonPaths = [
            // Node.js via nvm-windows
            `${process.env.APPDATA || ''}\\nvm\\${executable}.exe`,
            `${process.env.APPDATA || ''}\\nvm\\${executable}`,
            // Node.js via Chocolatey
            `C:\\Program Files\\nodejs\\${executable}.exe`,
            // Node.js global npm packages
            `${process.env.APPDATA || ''}\\npm\\${executable}.cmd`,
            `${process.env.APPDATA || ''}\\npm\\${executable}.exe`,
            `${process.env.APPDATA || ''}\\npm\\${executable}`,
            // Python via Microsoft Store
            `${process.env.LOCALAPPDATA || ''}\\Microsoft\\WindowsApps\\${executable}.exe`,
            // Python via direct installation
            `C:\\Python311\\${executable}.exe`,
            `C:\\Python310\\${executable}.exe`,
            `C:\\Python39\\${executable}.exe`,
            `C:\\Python38\\${executable}.exe`,
            // uv package manager
            `${process.env.APPDATA || ''}\\uv\\${executable}.exe`,
            // Git bash
            `C:\\Program Files\\Git\\usr\\bin\\${executable}.exe`,
            // User local installations
            `${process.env.USERPROFILE}\\AppData\\Local\\Programs\\${executable}.exe`,
            // Try without .exe extension too
            `C:\\Program Files\\nodejs\\${executable}`,
            `${process.env.APPDATA || ''}\\npm\\${executable}`,
        ];

        for (const path of commonPaths) {
            if (path && await this.isExecutableFile(path)) {
                console.log(`✅ Resolved ${executable} (via Windows paths): ${path}`);
                return path;
            }
        }
        return null;
    }

    /**
     * Method 3 (Unix): Check common Unix installation paths
     */
    private async tryCommonPaths(executable: string): Promise<string | null> {
        const commonPaths = [
            `/usr/local/bin/${executable}`,
            `/opt/homebrew/bin/${executable}`,
            `/usr/bin/${executable}`,
            `/bin/${executable}`,
            `${process.env.HOME}/.local/bin/${executable}`,
            `/opt/homebrew/Caskroom/miniconda/base/envs/llm/bin/${executable}`
        ];

        for (const path of commonPaths) {
            if (await this.isExecutableFile(path)) {
                return path;
            }
        }
        return null;
    }

    /**
     * Check if a file exists and is executable
     * Uses Node.js fs.access() for secure cross-platform compatibility
     * Replaces shell commands to prevent path injection vulnerabilities
     */
    private async isExecutableFile(path: string): Promise<boolean> {
        if (!path) return false;

        try {
            if (this.isWindows) {
                // Windows: Check if file exists (no execute permission check needed)
                await access(path, fsConstants.F_OK);
                return true;
            } else {
                // Unix: Check if file exists and is executable
                await access(path, fsConstants.X_OK);
                return true;
            }
        } catch {
            // File doesn't exist or isn't accessible/executable
            return false;
        }
    }

    /**
     * Clear cached paths (useful for testing or after environment changes)
     */
    public clearCache(): void {
        this.pathCache.clear();
    }

    /**
     * Get current cache state (for debugging)
     */
    public getCacheState(): Record<string, string | null> {
        return Object.fromEntries(this.pathCache);
    }

    /**
     * Validate an MCP server configuration and resolve paths
     * @param config - MCP server configuration object
     * @returns Updated configuration with resolved paths
     */
    public async resolveMCPConfig(config: any): Promise<any> {
        if (!config.command) return config;

        // If already absolute path, validate it exists
        if (isAbsolutePath(config.command)) {
            if (await this.isExecutableFile(config.command)) {
                return config;
            } else {
                console.warn(`PathResolver: Absolute path not executable: ${config.command}`);
            }
        }

        // Try to resolve the command to an absolute path
        const resolvedPath = await this.findExecutable(config.command);
        if (resolvedPath) {
            return {
                ...config,
                command: resolvedPath
            };
        }

        console.warn(`PathResolver: Could not resolve executable: ${config.command}`);
        return config;
    }
}
