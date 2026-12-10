import { Plugin, WorkspaceLeaf, WorkspaceSplit } from 'obsidian';
import * as path from 'path';
import { LLMPluginSettings, DEFAULT_SETTINGS } from './types';
import { LLMView } from '../ui/LLMView';
import { LLMSettingTab } from '../ui/SettingsTab';
import { StyleManager } from '../ui/styles/StyleManager';
import { LLMService } from '../services/LLMService';
import { SessionStore } from '../sessions/SessionStore';
import { SessionIndex } from '../sessions/SessionIndex';
import { buildTaskRows, formatStatusBar, TaskBoardRows, TaskSnapshot } from '../ui/taskBoard';
import { TaskBoardModal } from '../ui/TaskBoardModal';
import { configureLogger } from '../utils/smartLogger';
import { BrieferBridge } from '../briefer/smartpi/BrieferBridge';
import { applyMermaidTrust, hasPeleRenderer } from '../utils/mermaidTrust';

/** One SmartPi panel = one native right-sidebar tab = one agent process. */
export interface SmartPiPanel {
    /** Short panel id ('p1', 'p2', ...) used in logs and status lines. */
    id: string;
    service: LLMService;
    /** null once the tab was closed while a run was in flight (detached). */
    view: LLMView | null;
    /** The at-most-one panel that owns restart restoration (registerPanel). */
    restored: boolean;
}

/**
 * A panel's frozen task-board state, kept after its tab closes so the
 * status bar / Modal can still show "后台运行 · 面板已关闭". The session
 * fields are what make a notification click land back on the right
 * conversation once the run lands.
 */
export interface ClosedPanelSnapshot extends TaskSnapshot {
    sessionId?: string | null;
    sessionFile?: string | null;
}

/**
 * SmartPi — Pi-only Obsidian plugin.
 * Fork of the LLM integration plugin, reduced to the single Pi mode.
 *
 * Multi-panel: the plugin registers one panel per `llm-view` tab (right
 * sidebar, Obsidian-native tab stack — no bespoke tab UI). Each panel owns a
 * private LLMService → its own agent process → its own conversation. This
 * class is the single owner of the panel lifecycle semantics:
 * - 语义 1 新面板空白启动：registerPanel gives every panel after the first a
 *   `fresh` service (own session id, never adopts another panel's jsonl) and
 *   the view replays history only for the restored panel.
 * - 语义 2 命令作用于激活面板：activePanelView() — the visible tab among
 *   llm-view leaves, else the first.
 * - 语义 3 关面板不杀在飞 run：closePanel() → service.markPanelClosed();
 *   the process is disposed when the run goes idle (PiAgentService.setIdle).
 * - 语义 4 重启只恢复一个：at most one live panel holds the restore slot
 *   (registerPanel) — on launch that's the first tab; later panels start blank.
 */
export class LLMPlugin extends Plugin {
    settings: LLMPluginSettings;
    sessionStore: SessionStore;
    /** Per-turn brief generation + persistence (see src/briefer/). */
    brieferBridge: BrieferBridge;
    private styleManager: StyleManager;

    private panels = new Map<string, SmartPiPanel>();
    private panelSeq = 0;

    /** Frozen snapshots of closed-but-still-running panels (see SmartPiPanel.view). */
    private closedSnapshots = new Map<string, ClosedPanelSnapshot>();
    /** Native status-bar item; its lifetime is the plugin's lifetime. */
    private statusBarItemEl: HTMLElement | null = null;

    async onload() {
        await this.loadSettings();
        // Vault-scoped Mermaid trust (visible setting, default on). Applied
        // once the workspace is ready: during `onload` the Pele engine module
        // may not be in the document yet on 1.15, and a missed probe would
        // write the dead 1.14 trust flag. Layout-ready still precedes any
        // Briefer card, so the 1.14 guard never flashes on the first one.
        this.app.workspace.onLayoutReady(() => this.applyMermaidTrustSetting());

        this.styleManager = new StyleManager();
        this.sessionStore = new SessionStore(this);
        // Briefer is INLINE (one card per turn, anchored in the chat). The
        // bridge owns generation + UI-only persistence; panels paint it.
        // Prompt files ship inside the plugin directory. `manifest.dir` is the
        // only stable path there: the bundled `__dirname` is
        // `electron.asar/renderer` (Prompt2-E2E defect, 2026-12-09).
        // NOTE: manifest.dir is VAULT-RELATIVE (".obsidian/plugins/smartpi"),
        // so resolve it against the vault base path before handing it over.
        this.brieferBridge = new BrieferBridge(this.app, this.settings.briefer, {}, undefined, {
            pluginDir: this.pluginDirPath(),
        });

        this.addSettingTab(new LLMSettingTab(this.app, this));
        this.registerView('llm-view', (leaf) => new LLMView(leaf, this));
        // Ribbon = "open a new one" (user decision 2026-09-12): with panels
        // being independent (own process, own conversation), a second click is
        // a second workspace, not a duplicate of the first. The empty-panel
        // guard below keeps stray clicks from stacking identical blank tabs.
        // Notification clicks and the "Open SmartPi" command keep the FOCUS
        // semantics (activateView) — jumping back to what notified you must
        // never create another panel.
        this.addRibbonIcon('bot', 'SmartPi', () => { void this.openPanelFromRibbon(); });
        this.addCommand({
            id: 'open-smartpi',
            name: 'Open SmartPi',
            callback: () => this.activateView(),
        });
        this.addCommand({
            id: 'new-panel',
            name: '新面板（多任务并行）',
            callback: () => { void this.openNewPanel(); },
        });
        this.addCommand({
            id: 'new-panel-window',
            name: '新面板（独立窗口）',
            callback: () => { void this.openPanelInWindow(); },
        });
        this.addCommand({
            id: 'open-conversation',
            name: '打开对话…',
            callback: () => this.openConversationPicker(),
        });
        // Command bridge (get_commands RPC): every extension command, prompt
        // template and skill command the agent exposes becomes reachable from
        // the Obsidian palette - zero per-command registration.
        this.addCommand({
            id: 'run-agent-command',
            name: '运行 agent 命令…',
            callback: () => this.openCommandPicker(),
        });
        // Model switcher (set_model RPC): live switch, no respawn.
        this.addCommand({
            id: 'switch-model',
            name: '切换模型…',
            callback: () => this.openModelPicker(),
        });
        this.addCommand({
            id: 'new-session',
            name: 'New session (clear conversation context)',
            callback: () => {
                // 语义 2: the ACTIVE panel, not "the first leaf".
                const view = this.activePanelView();
                if (view) {
                    view.startNewSession();
                } else {
                    // Panel not open: reveal it first so the reset has context.
                    this.activateView().then(() => this.activePanelView()?.startNewSession());
                }
            },
        });

        this.styleManager.applyStyles();

        // Native status-bar item (2026-11-03 task board): one glance = how
        // many runs are live and how many wait on the human. Repainting every
        // second is intentional — the projection is pure in-memory work over
        // ≤10 panels (zero RPC, zero disk), and a "refresh only while busy"
        // state machine would lose the busy→idle repaint and leave the item
        // stuck on "1 运行中" (task card 范围 7).
        this.statusBarItemEl = this.addStatusBarItem();
        this.statusBarItemEl.addClass('smartpi-task-status');
        this.statusBarItemEl.setAttribute('data-testid', 'smartpi-task-status');
        this.statusBarItemEl.addEventListener('click', () => this.openTaskBoard());
        this.refreshTaskStatusBar();
        this.registerInterval(window.setInterval(() => this.refreshTaskStatusBar(), 1000));

        if (this.app.workspace.layoutReady) {
            this.initLeaf();
        } else {
            this.app.workspace.onLayoutReady(this.initLeaf.bind(this));
        }
    }

    async onunload() {
        // Plugin unload (Obsidian quit / plugin disable): unlike closing a
        // single panel this is terminal — recycle every panel's process,
        // including detached ones still finishing runs (shutdown kills
        // unconditionally; markPanelClosed would defer to idle).
        this.panels.forEach((p) => p.service.shutdown());
        this.panels.clear();
        this.closedSnapshots.clear();
        this.brieferBridge?.dispose();
        // Explicit guard (not `?.remove()`): the item must be gone from the
        // status bar the moment the plugin unloads.
        if (this.statusBarItemEl) {
            this.statusBarItemEl.remove();
            this.statusBarItemEl = null;
        }
        this.styleManager.removeStyles();
    }

    async loadSettings() {
        const loaded = await this.loadData();
        this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
        this.settings.piModeConfig = Object.assign(
            {},
            DEFAULT_SETTINGS.piModeConfig,
            loaded?.piModeConfig
        );
        this.settings.conversations = Object.assign(
            {},
            DEFAULT_SETTINGS.conversations,
            loaded?.conversations
        );
        this.settings.uiPrefs = Object.assign(
            {},
            DEFAULT_SETTINGS.uiPrefs,
            loaded?.uiPrefs
        );
        this.settings.briefer = Object.assign(
            {},
            DEFAULT_SETTINGS.briefer,
            loaded?.briefer
        );
        configureLogger({ debug: false });
    }

    /**
     * Materialize the visible Mermaid setting.
     *
     * On Obsidian 1.15+ (Pele, detected by `window.pele`) there is no guard
     * and no trust flag: nothing is written, and a stale 1.14 flag is removed.
     * On 1.14 and older this writes the vault-scoped `mermaid-vault-trust`
     * flag; it returns false only when the build predates
     * `App.saveLocalStorage` (1.8.7) — callers must not claim success.
     */
    applyMermaidTrustSetting(): boolean {
        return applyMermaidTrust(
            this.app,
            this.settings.brieferMermaidTrust !== false,
            window,
            document,
        );
    }

    /** True when Obsidian 1.15+'s native Pele renderer is live. */
    usesNativePele(): boolean {
        return hasPeleRenderer(window, document);
    }

async saveSettings() {
        await this.saveData(this.settings);
        this.applyMermaidTrustSetting();
        // Broadcast to every panel's service. Per-instance the service compares
        // against its OWN spawn snapshot (spawnedBackend/spawnedProvider/
        // spawnedModel) — never against a value read out of the just-mutated
        // settings object (lesson from 2f5e435, which multi-instance broadcast
        // would otherwise hit N times over). Busy panels defer the respawn to
        // idle (PiAgentService.updateSettings), so a persist from panel B can
        // never kill panel A's in-flight run.
        this.panels.forEach((p) => p.service.updateSettings(this.settings));
        // Briefer model slots take effect on the next turn (no respawn).
        this.brieferBridge?.configure(this.settings.briefer);
        // Live-apply UI prefs (font scale / Briefer read-only on disable) to
        // any open chat view - no reload.
        this.app.workspace.getLeavesOfType('llm-view').forEach((leaf) => {
            const view = leaf.view;
            if (view instanceof LLMView) {
                view.applyChatFontScale();
                view.refreshBrieferCards();
            }
        });
    }

    // ------------------------------------------------------------------
    // Panel registry (the single home of 语义 1/3/4)
    // ------------------------------------------------------------------

    /**
     * Called from the LLMView constructor — before onOpen, so the view can
     * read its identity while building the UI.
     *
     * 语义 4（重启只恢复一个）: AT MOST one existing panel ever owns the
     * restore slot — on launch that is the first view restored from the
     * layout, so the other tabs start blank instead of piling onto one
     * conversation. A panel that is not restored gets a `fresh` service: its
     * own brand-new session id, never the newest jsonl on disk (that file
     * belongs to another live panel — two agents on one session is exactly
     * what the daemon refuses, `already active in <workerId>`).
     *
     * The slot is held, not burned: after the restored panel is reaped, a
     * later reopen restores again (单面板回归：关闭再打开仍回到原对话) — but
     * never onto a conversation another live panel currently holds.
     */
    private vaultPath(): string {
        const adapter: any = this.app.vault.adapter;
        return adapter?.basePath ?? '';
    }

    /** Absolute plugin directory (`manifest.dir` is vault-relative). */
    private pluginDirPath(): string {
        const base = this.vaultPath();
        const dir = this.manifest.dir;
        if (!dir) return base;
        return path.isAbsolute(dir) ? dir : path.resolve(base, dir);
    }

    registerPanel(view: LLMView): SmartPiPanel {
        const id = `p${++this.panelSeq}`;
        const lastActive = this.sessionStore.getLastActive(
            this.settings.piModeConfig.agentBackend || 'pi'
        );
        // The legacy "newest jsonl on disk" fallback (restored panel with no
        // seedable lastActive) is only safe when this is the sole panel —
        // otherwise "newest" may be another live panel's conversation, and
        // two agents on one session is precisely what the daemon refuses.
        // (code review of the multi-panel card, 2026-09-11)
        const seedFileExists = !!lastActive && !!SessionIndex.findFileForSession(
            this.settings.piModeConfig, this.vaultPath(), lastActive
        );
        const othersLive = [...this.panels.values()].some((p) => p.view || p.service.isBusy());
        const slotTaken = [...this.panels.values()].some((p) => p.restored);
        const heldByLivePanel = !!lastActive
            && [...this.panels.values()].some((p) => p.service.getActiveSessionId() === lastActive);
        const restored = !slotTaken && !heldByLivePanel
            && (othersLive ? seedFileExists : true);
        const service = new LLMService(this.settings, this.app, {
            tag: id,
            fresh: !restored,
            // Ask the registry at spawn time (see mayAdoptNewestSession).
            mayAdoptNewest: () => this.mayAdoptNewestSession(),
        });
        const panel: SmartPiPanel = { id, service, view, restored };
        if (restored && lastActive) {
            // Reattach to the conversation the user was in (per backend), so a
            // restart continues it instead of whichever jsonl is newest on
            // disk. (Formerly done in onload against the singleton service —
            // moved here so "exactly one panel restores" has one owner.)
            service.seedSessionId(lastActive);
        }
        this.panels.set(id, panel);
        return panel;
    }

    /**
     * Panel tab closed. 语义 3: never kill an in-flight run — markPanelClosed
     * reclaims an idle process immediately and defers a busy one to its next
     * idle point (PiAgentService.setIdle). The entry stays registered while
     * detached so the completion notice (fired from the still-running view
     * code) lands on a live record; the view's run `finally` reaps it.
     */
    closePanel(id: string): void {
        const panel = this.panels.get(id);
        if (!panel) return;
        panel.view = null;
        panel.service.markPanelClosed();
        if (!panel.service.isBusy()) {
            this.panels.delete(id);
            // Nothing is running — the frozen board row would otherwise live
            // forever (the cache must stay bounded: task card 范围 7).
            this.clearClosedPanelSnapshot(id);
        }
    }

    /** Drop the registry entry of a closed panel whose run just landed. */
    reapDetachedPanel(id: string): void {
        const panel = this.panels.get(id);
        if (panel && panel.view === null && !panel.service.isBusy()) {
            this.panels.delete(id);
            // Expected end of a detached run: its row leaves the board. Do
            // NOT preserve history here (代决记录 4).
            this.clearClosedPanelSnapshot(id);
        }
    }

    /**
     * May a panel adopt the NEWEST jsonl on disk as its own conversation?
     * Only when it is the sole registered panel: with a sibling alive,
     * "newest" can be that sibling's conversation, and two workers on one
     * session is exactly what the daemon refuses (`already active in …`).
     *
     * Asked at USE time (service spawn + view onOpen replay), never cached:
     * the registration-time answer goes stale the moment a second tab opens
     * — the TOCTOU the code review of this card flagged (2026-09-11). One
     * question, one owner, two callers.
     */
    mayAdoptNewestSession(): boolean {
        return this.panels.size <= 1;
    }

    /** Introspection for dev tooling (CDP / backend-probe dual-panel run). */
    listPanels(): Array<{
        id: string; open: boolean; restored: boolean;
        busy: boolean; agentUp: boolean; sessionId: string | null;
    }> {
        return [...this.panels.values()].map((p) => ({
            id: p.id,
            open: p.view !== null,
            restored: p.restored,
            busy: p.service.isBusy(),
            agentUp: p.service.isAgentUp(),
            sessionId: p.service.getActiveSessionId(),
        }));
    }

    // ------------------------------------------------------------------
    // Task board (native status bar + Modal, 2026-11-03)
    // ------------------------------------------------------------------

    /** Pure projection over live snapshots — no RPC, no disk, no async. */
    getTaskBoardRows(): TaskBoardRows {
        const snapshots: TaskSnapshot[] = [];
        for (const [id, panel] of this.panels) {
            const snapshot = panel.view
                ? panel.view.getTaskSnapshot()
                : this.closedSnapshots.get(id);
            if (!snapshot) continue;
            // busy is overlaid LIVE: a detached panel's cached snapshot froze
            // at close time, but service.isBusy() keeps answering until the
            // run lands and the entry is reaped (验收 4-⑤).
            snapshots.push({ ...snapshot, busy: panel.service.isBusy() });
        }
        return buildTaskRows(snapshots, Date.now());
    }

    private refreshTaskStatusBar(): void {
        if (!this.statusBarItemEl) return;
        this.statusBarItemEl.setText(formatStatusBar(this.getTaskBoardRows()));
    }

    private openTaskBoard(): void {
        new TaskBoardModal(this.app, {
            getRows: () => this.getTaskBoardRows(),
            onOpenRow: (row) => { void this.revealPanelById({ panelId: row.panelId }); },
        }).open();
    }

    cacheClosedPanelSnapshot(snapshot: ClosedPanelSnapshot): void {
        this.closedSnapshots.set(snapshot.panelId, { ...snapshot, detached: true });
    }

    clearClosedPanelSnapshot(panelId: string): void {
        this.closedSnapshots.delete(panelId);
    }

    /**
     * Bring the panel that RAISED a notification back into view (P0 fix).
     *
     * - panel alive → reveal its leaf (语义 2 untouched: this is a focus, not
     *   a re-activation of "the active panel");
     * - panel closed → open a replacement panel onto the SAME conversation.
     *   While the detached run is still live the replacement is READ-ONLY
     *   (replay only): binding a second agent to a session a live worker owns
     *   is exactly what the daemon refuses, and 可见不可接管 is the accepted
     *   semantic. Once the run has landed, switchToSession + replay continues
     *   the conversation normally. Never starts a run.
     */
    async revealPanelById(target: {
        panelId: string;
        sessionId?: string | null;
        sessionFile?: string | null;
    }): Promise<void> {
        const panel = this.panels.get(target.panelId);
        if (panel?.view) {
            this.app.workspace.revealLeaf(panel.view.leaf);
            return;
        }
        const cached = this.closedSnapshots.get(target.panelId);
        const sessionId = target.sessionId ?? cached?.sessionId ?? null;
        const sessionFile = target.sessionFile ?? cached?.sessionFile ?? null;
        // Nothing left to reopen (e.g. a stale task-board row for a panel that
        // was already reaped): do NOT create an empty tab, which would look
        // like the click "did nothing" while leaving junk behind.
        if (!sessionId || !sessionFile) return;
        // Detached AND still working — the new panel must not touch the session.
        const stillRunning = !!panel && panel.view === null && panel.service.isBusy();

        await this.openPanelInSidebarTab();
        const view = this.activePanelView();
        if (!view || !sessionId || !sessionFile) return;
        if (stillRunning) {
            view.replaySessionOnly(sessionId, sessionFile);
        } else {
            await view.adoptSession(sessionId, sessionFile);
        }
    }

    // ------------------------------------------------------------------
    // Command scoping (语义 2): act on the ACTIVE SmartPi panel
    // ------------------------------------------------------------------

    /**
     * The visible llm-view leaf in Obsidian's native tab stack. Detection
     * order: the tab its parent WorkspaceTabs marks active → the leaf whose
     * container is actually shown → first leaf (语义 2: 没有激活面板时取第一个).
     */
    private activeLlmLeaf(): WorkspaceLeaf | null {
        // instanceof filter: a disabled plugin that registered the SAME view
        // type ("llm-view" — unofficial-llm-integration, 2026-09-11 CDP audit)
        // leaves foreign ghosts in the layout. Revealing/copying one of those
        // instead of our panels would silently break every scoped command.
        const leaves = this.app.workspace.getLeavesOfType('llm-view')
            .filter((l) => l.view instanceof LLMView);
        if (leaves.length === 0) return null;
        const tabActive = leaves.find(
            (l) => (l.parent as unknown as { activeLeaf?: WorkspaceLeaf | null })?.activeLeaf === l
        );
        if (tabActive) return tabActive;
        const visible = leaves.find((l) => l.view.containerEl.isShown?.());
        return visible ?? leaves[0];
    }

    /** The panel view commands should act on (语义 2), or null when closed. */
    activePanelView(): LLMView | null {
        const view = this.activeLlmLeaf()?.view;
        return view instanceof LLMView ? view : null;
    }

    /**
     * Open the conversation quick-switcher on the active panel. Reveals an
     * existing view instead of recreating it (multi-panel: detaching someone
     * else's tab would kill a live process's host).
     */
    private async openConversationPicker() {
        let view = this.activePanelView();
        if (!view) {
            await this.activateView();
            view = this.activePanelView();
        }
        if (view) {
            view.openConversationPicker();
        }
    }

    /** Open the agent-command picker (same reveal-not-recreate pattern). */
    private async openCommandPicker() {
        let view = this.activePanelView();
        if (!view) {
            await this.activateView();
            view = this.activePanelView();
        }
        if (view) {
            await view.openCommandPicker();
        }
    }

    /** Open the model switcher (same reveal-not-recreate pattern). */
    private async openModelPicker() {
        let view = this.activePanelView();
        if (!view) {
            await this.activateView();
            view = this.activePanelView();
        }
        if (view) {
            await view.openModelPicker();
        }
    }

    private initLeaf(): void {
        const ours = this.app.workspace.getLeavesOfType('llm-view')
            .filter((l) => l.view instanceof LLMView);
        if (ours.length) {
            return;
        }
        void this.openPanelInSidebarTab();
    }

    /**
     * Focus the active SmartPi panel instead of recreating it — the old
     * `detachLeavesOfType` destroyed every panel's host (and the runs living
     * in them). Opening another panel is `openNewPanel()`, a window is
     * `openPanelInWindow()`.
     */
    async activateView() {
        const existing = this.activeLlmLeaf();
        if (existing) {
            this.app.workspace.revealLeaf(existing);
            return;
        }
        await this.openPanelInSidebarTab();
    }

    /**
     * Ribbon entry: ONE CLICK, ONE PANEL — always.
     *
     * History (why this is unconditional): the original `activateView()`
     * detached and recreated the view, so a ribbon click "always opened a
     * panel"; the multi-panel work turned that into reveal-only (killing the
     * other panel's run), and the first "make it create again" pass added an
     * empty-panel guard ("focus instead when the active panel has no
     * messages"). That guard silently broke the promise whenever the current
     * panel happened to be blank (2026-09-14 user report: "点图标不再弹出新面板").
     * Stray blank tabs are the user's call to make — no thresholds, no
     * smartness here (same stance as the no-warning policy).
     */
    async openPanelFromRibbon(): Promise<void> {
        await this.openNewPanel();
    }

    /**
     * Open a NEW SmartPi panel as a tab in the right sidebar.
     *
     * SmartPi is a NOTE COMPANION: the right sidebar is the only place where
     * the note you are talking about stays visible next to the conversation.
     * Main-area tabs competed with the notes and made the binding invisible
     * (user decision 2026-09-11, reversing the same-day main-area detour).
     * Panels start blank — registerPanel gives them a fresh service, so a new
     * tab never adopts another tab's conversation.
     */
    async openNewPanel() {
        await this.openPanelInSidebarTab();
    }

    /**
     * The right sidebar's tab group (`WorkspaceTabs`). `rightSplit.children[0]`
     * is that group; `createLeafInParent` accepts it at runtime even though its
     * signature says WorkspaceSplit (verified 2026-09-11: the new tab landed in
     * the sidebar and every sibling tab survived).
     */
    private rightSidebarTabs(): WorkspaceSplit | null {
        const dock = this.app.workspace.rightSplit as unknown as { children?: unknown[] } | null;
        const tabs = dock?.children?.[0];
        return (tabs as WorkspaceSplit) ?? null;
    }

    /**
     * Create one panel as a NEW sidebar tab (prepended, so SmartPi keeps a
     * stable left-most position). Fallbacks, least destructive first: the
     * public sidebar entry (reuses its active tab), then a main-area tab.
     * NEVER a sidebar split — that is what put two panels on top of each other
     * (2026-09-11).
     */
    private async openPanelInSidebarTab(): Promise<void> {
        const tabs = this.rightSidebarTabs();
        if (tabs) {
            const leaf = this.app.workspace.createLeafInParent(tabs, 0);
            await leaf.setViewState({ type: 'llm-view', active: true });
            this.app.workspace.revealLeaf(leaf);
            return;
        }
        const side = this.app.workspace.getRightLeaf(false);
        if (side) {
            await side.setViewState({ type: 'llm-view', active: true });
            this.app.workspace.revealLeaf(side);
            return;
        }
        await this.openPanelIn(this.app.workspace.getLeaf('tab'));
    }

    /**
     * Open a NEW SmartPi panel in its own window (`PaneType 'window'` — the
     * same popout Obsidian's own "Move to new window" uses). Handy when two
     * runs should be watched side by side across monitors.
     */
    async openPanelInWindow() {
        await this.openPanelIn(this.app.workspace.getLeaf('window'));
    }

    private async openPanelIn(leaf: WorkspaceLeaf | null): Promise<void> {
        if (!leaf) {
            await this.activateView();
            return;
        }
        await leaf.setViewState({ type: 'llm-view', active: true });
        this.app.workspace.revealLeaf(leaf);
    }
}
