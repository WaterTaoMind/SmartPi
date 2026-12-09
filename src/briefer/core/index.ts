/**
 * Public surface of the host-agnostic Briefer core.
 * No `obsidian` import, no DOM API — enforced by 验收 1's grep.
 */
export * from './types';
export * from './settings';
export * from './history';
export * from './text';
export * from './schema';
export * from './prompt';
export * from './promptLibrary';
export * from './llm';
export * from './store';
export * from './render';
export * from './engine';