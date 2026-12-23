/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import * as os from 'os';
import * as path from 'path';
import { execHerdr } from './executors';
import {
    formatAgentDisplay,
    formatWorkspaceDisplay,
    sortAgents,
    AgentSortOrder
} from './formatters';
import {
    isAgentBlocked,
    parseWorkspaces,
    parseAgents,
    parsePanes,
    parseSnapshotWorkspaces,
    parseSnapshotAgents,
    parseSnapshotTabs,
    parseTabs,
    ParsedAgent
} from './parsers';
import { HerdrSocketClient } from './socketClient';
import { HerdrWorkspaceTreeItem, HerdrTabTreeItem } from './workspaceDragAndDrop';
import { WorkspaceFavoritesStore, partitionWorkspacesByFavorite } from './workspaceFavorites';
import { isWorkspaceTrusted } from './workspaceTrust';
import { getWorktreesForCwds } from './gitContext';

export class HerdrSessionTreeItem extends vscode.TreeItem {
    constructor(
        public readonly sessionName: string,
        public readonly isActive: boolean
    ) {
        super(sessionName, vscode.TreeItemCollapsibleState.None);
        this.contextValue = sessionName === 'default' ? 'defaultSession' : 'deletableSession';
        this.description = isActive ? l10n.t('(active)') : '';
        this.iconPath = new vscode.ThemeIcon(isActive ? 'star-full' : 'symbol-event');
        this.tooltip = isActive ? l10n.t('Active Herdr Session: {0}', sessionName) : l10n.t('Click to switch to session: {0}', sessionName);
        (this as any).accessibilityInformation = {
            label: this.tooltip
        };
        if (!isActive) {
            this.command = {
                command: 'herdr-collie.switchSessionDirect',
                title: l10n.t('Switch Session'),
                arguments: [sessionName]
            };
        }
    }
}

export class HerdrSessionProvider implements vscode.TreeDataProvider<HerdrSessionTreeItem>, vscode.Disposable {
    private _onDidChangeTreeData: vscode.EventEmitter<HerdrSessionTreeItem | undefined | null | void> = new vscode.EventEmitter<HerdrSessionTreeItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<HerdrSessionTreeItem | undefined | null | void> = this._onDidChangeTreeData.event;

    constructor(
        private readonly getActiveSession: () => string,
        private readonly getSessions: () => Promise<string[]>
    ) {}

    refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    dispose() {
        this._onDidChangeTreeData.dispose();
    }

    getTreeItem(element: HerdrSessionTreeItem): vscode.TreeItem {
        return element;
    }

    async getChildren(): Promise<HerdrSessionTreeItem[]> {
        const activeSession = this.getActiveSession();
        const sessions = await this.getSessions();

        const allSessions = Array.from(new Set([activeSession, ...sessions]));
        allSessions.sort((a, b) => {
            if (a === activeSession) return -1;
            if (b === activeSession) return 1;
            if (a === 'default') return -1;
            if (b === 'default') return 1;
            return a.localeCompare(b);
        });

        return allSessions.map(s => new HerdrSessionTreeItem(s, s === activeSession));
    }
}

type WorkspaceContextValue = 'workspace' | 'favoriteWorkspace' | 'worktreeWorkspace' | 'favoriteWorktreeWorkspace';

function getWorkspaceContextValue(isWorktree: boolean, isFavorite: boolean): WorkspaceContextValue {
    if (isWorktree) {
        return isFavorite ? 'favoriteWorktreeWorkspace' : 'worktreeWorkspace';
    }
    return isFavorite ? 'favoriteWorkspace' : 'workspace';
}

function getAgentContextValue(agent: ParsedAgent): 'blockedAgent' | 'errorAgent' | 'unreadDoneAgent' | 'agent' {
    if (isAgentBlocked(agent)) {
        return 'blockedAgent';
    }
    if (agent.unacknowledgedReason === 'error' || (agent.statusType === 'error' && !agent.errorAcknowledged)) {
        return 'errorAgent';
    }
    if (agent.unacknowledgedReason === 'done') {
        return 'unreadDoneAgent';
    }
    return 'agent';
}

export function formatFilterQueryPreview(query: string, maxLength = 32): string {
    const trimmed = (query || '').trim();
    if (trimmed.length <= maxLength) {
        return trimmed;
    }
    return `${trimmed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function matchesSearchFilter(
    query: string,
    fields: ReadonlyArray<string | undefined | null>
): boolean {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) {
        return true;
    }
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
        return true;
    }
    const searchableFields = fields
        .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        .map(f => f.toLowerCase());
    if (searchableFields.length === 0) {
        return false;
    }
    return tokens.every(token => searchableFields.some(field => field.includes(token)));
}

export class HerdrWorkspaceProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
    private _onDidChangeTreeData: vscode.EventEmitter<vscode.TreeItem | undefined | null | void> = new vscode.EventEmitter<vscode.TreeItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<vscode.TreeItem | undefined | null | void> = this._onDidChangeTreeData.event;
    private _onDidUpdateItems: vscode.EventEmitter<void> = new vscode.EventEmitter<void>();
    readonly onDidUpdateItems: vscode.Event<void> = this._onDidUpdateItems.event;
    private sortOrder: AgentSortOrder = 'grouped';
    private filterQuery = '';
    private currentItems: HerdrWorkspaceTreeItem[] = [];
    private visibleItems: HerdrWorkspaceTreeItem[] = [];
    private lastRenderedItems: vscode.TreeItem[] = [];
    private cachedSearchFields: WeakMap<HerdrWorkspaceTreeItem, ReadonlyArray<string | undefined | null>> = new WeakMap();
    private hasLoadedItems = false;
    private pendingInMemoryRefilter = false;
    private nextSnapshotMaxAgeMs = 0;
    private refreshSequence = 0;
    private isDisposed = false;

    constructor(
        private readonly type: 'workspaces' | 'agents',
        private socketClient: HerdrSocketClient,
        private readonly getSessionName: () => string,
        private readonly extensionUri?: vscode.Uri,
        private readonly enrichAgents?: (agents: ParsedAgent[]) => ParsedAgent[],
        private readonly favoritesStore?: WorkspaceFavoritesStore
    ) {}

    private getIconPath(iconFile: string): vscode.Uri {
        if (this.extensionUri) {
            return vscode.Uri.joinPath(this.extensionUri, 'media', 'icons', iconFile);
        }
        return vscode.Uri.file(path.join(__dirname, '..', 'media', 'icons', iconFile));
    }

    getParent(_element: vscode.TreeItem): vscode.ProviderResult<vscode.TreeItem> {
        return null;
    }

    getCurrentItems(): HerdrWorkspaceTreeItem[] {
        return this.currentItems;
    }

    getVisibleItems(): HerdrWorkspaceTreeItem[] {
        return this.visibleItems;
    }

    getFilterQuery(): string {
        return this.filterQuery;
    }

    hasActiveFilter(): boolean {
        return this.filterQuery.length > 0;
    }

    setFilterQuery(query: string, options?: { refresh?: boolean }): void {
        if (this.isDisposed) return;
        const normalized = (query || '').trim();
        if (normalized === this.filterQuery) {
            return;
        }
        this.filterQuery = normalized;
        if (options?.refresh === false) {
            return;
        }
        if (this.hasLoadedItems) {
            this.refreshSequence++;
            this.pendingInMemoryRefilter = true;
            this._onDidChangeTreeData.fire();
            return;
        }
        this.refresh({ maxAgeMs: 2000 });
    }

    clearFilter(options?: { refresh?: boolean }): void {
        this.setFilterQuery('', options);
    }

    setSortOrder(newOrder: AgentSortOrder) {
        this.sortOrder = newOrder;
        this.refresh();
    }

    getSortOrder(): AgentSortOrder {
        return this.sortOrder;
    }

    toggleSortOrder(): AgentSortOrder {
        this.sortOrder = this.sortOrder === 'grouped' ? 'priority' : 'grouped';
        this.refresh();
        return this.sortOrder;
    }

    updateSocketClient(newSocketClient: HerdrSocketClient, options?: { refresh?: boolean }) {
        if (this.isDisposed) return;
        this.refreshSequence++;
        this.currentItems = [];
        this.visibleItems = [];
        this.lastRenderedItems = [];
        this.cachedSearchFields = new WeakMap();
        this.hasLoadedItems = false;
        this.pendingInMemoryRefilter = false;
        this.socketClient = newSocketClient;
        if (options?.refresh !== false) {
            this.refresh();
        }
    }

    refresh(options?: { maxAgeMs?: number }): void {
        if (this.isDisposed) return;
        this.refreshSequence++;
        this.pendingInMemoryRefilter = false;
        this.nextSnapshotMaxAgeMs = options?.maxAgeMs ?? 0;
        this._onDidChangeTreeData.fire();
    }

    dispose() {
        this.isDisposed = true;
        this.refreshSequence++;
        this.currentItems = [];
        this.visibleItems = [];
        this.lastRenderedItems = [];
        this.cachedSearchFields = new WeakMap();
        this.hasLoadedItems = false;
        this.pendingInMemoryRefilter = false;
        this._onDidChangeTreeData.dispose();
        this._onDidUpdateItems.dispose();
    }

    private finalizeItems(
        allItems: HerdrWorkspaceTreeItem[],
        searchFieldsByItem: WeakMap<HerdrWorkspaceTreeItem, ReadonlyArray<string | undefined | null>>
    ): vscode.TreeItem[] {
        this.currentItems = allItems;
        this.cachedSearchFields = searchFieldsByItem;
        this.hasLoadedItems = true;

        if (allItems.length === 0) {
            this.visibleItems = [];
            const emptyLabel = this.type === 'workspaces'
                ? l10n.t('(No workspaces found)')
                : l10n.t('(No agents running)');
            const emptyItem = new vscode.TreeItem(emptyLabel, vscode.TreeItemCollapsibleState.None);
            emptyItem.iconPath = new vscode.ThemeIcon('info');
            this.lastRenderedItems = [emptyItem];
            this._onDidUpdateItems.fire();
            return [emptyItem];
        }

        if (this.filterQuery) {
            const filtered = allItems.filter(item =>
                matchesSearchFilter(
                    this.filterQuery,
                    searchFieldsByItem.get(item) || [String(item.label), item.branchName, item.cwd, item.rawId]
                )
            );
            this.visibleItems = filtered;

            if (filtered.length === 0) {
                const queryPreview = formatFilterQueryPreview(this.filterQuery);
                const noMatchLabel = this.type === 'workspaces'
                    ? l10n.t('(No workspaces matching "{0}")', queryPreview)
                    : l10n.t('(No agents matching "{0}")', queryPreview);
                const noMatchItem = new vscode.TreeItem(noMatchLabel, vscode.TreeItemCollapsibleState.None);
                noMatchItem.description = l10n.t('Click to clear filter');
                noMatchItem.iconPath = new vscode.ThemeIcon('filter');
                noMatchItem.command = {
                    command: this.type === 'workspaces'
                        ? 'herdr-collie.clearWorkspaceFilter'
                        : 'herdr-collie.clearAgentFilter',
                    title: l10n.t('Clear Filter')
                };
                this.lastRenderedItems = [noMatchItem];
                this._onDidUpdateItems.fire();
                return [noMatchItem];
            }

            this.lastRenderedItems = filtered;
            this._onDidUpdateItems.fire();
            return filtered;
        }

        this.visibleItems = allItems;
        this.lastRenderedItems = allItems;
        this._onDidUpdateItems.fire();
        return allItems;
    }

    getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
        return element;
    }

    async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
        if (this.isDisposed) {
            return [];
        }
        if (element) {
            if (this.type === 'workspaces' && element instanceof HerdrWorkspaceTreeItem && element.tabs && element.tabs.length > 0) {
                const sessionName = this.getSessionName();
                return element.tabs.map(tab => new HerdrTabTreeItem(
                    tab.label ? l10n.t('Tab {0}', tab.label) : l10n.t('Tab {0}', tab.number || tab.id),
                    tab.id,
                    element.rawId,
                    tab.focused,
                    tab.paneCount,
                    tab.agentStatus,
                    sessionName
                ));
            }
            return [];
        }

        if (this.pendingInMemoryRefilter && this.hasLoadedItems) {
            this.pendingInMemoryRefilter = false;
            return this.finalizeItems(this.currentItems, this.cachedSearchFields);
        }
        this.pendingInMemoryRefilter = false;

        const seq = ++this.refreshSequence;
        const isStale = (): boolean => this.isDisposed || seq !== this.refreshSequence;
        const getStaleFallback = (): vscode.TreeItem[] =>
            this.isDisposed ? [] : [...this.lastRenderedItems];
        const sessionName = this.getSessionName();
        const maxAgeMs = this.nextSnapshotMaxAgeMs;
        this.nextSnapshotMaxAgeMs = 0;

        // 1. Try fetching via fast Unix Domain Socket snapshot (Zero process execution)
        try {
            if (this.socketClient.isConnected) {
                const snapshot = await this.socketClient.getSnapshot(maxAgeMs);
                if (isStale()) {
                    return getStaleFallback();
                }
                if (snapshot) {
                    if (this.type === 'workspaces') {
                        const favoriteIds = this.favoritesStore?.getFavoriteIds(sessionName);
                        const parsedWorkspaces = partitionWorkspacesByFavorite(
                            parseSnapshotWorkspaces(snapshot, os.homedir()),
                            ws => Boolean(favoriteIds?.has(ws.id))
                        );
                        const rawParsedAgents = parseSnapshotAgents(snapshot, parsedWorkspaces);
                        const parsedAgents = this.enrichAgents ? this.enrichAgents(rawParsedAgents) : rawParsedAgents;
                        const parsedTabs = parseSnapshotTabs(snapshot);
                        const worktrees = await getWorktreesForCwds(parsedWorkspaces.map(w => w.cwd));
                        if (isStale()) {
                            return getStaleFallback();
                        }
                        const currentRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                        const searchFieldsByItem = new WeakMap<HerdrWorkspaceTreeItem, ReadonlyArray<string | undefined | null>>();

                        const items = parsedWorkspaces.map(ws => {
                            const isFavorite = Boolean(favoriteIds?.has(ws.id));
                            const displayInfo = formatWorkspaceDisplay(ws, worktrees, parsedAgents, currentRoot, isFavorite);
                            const contextValue = getWorkspaceContextValue(displayInfo.isWorktree, isFavorite);
                            const wsTabs = parsedTabs.filter(t => t.workspaceId === ws.id);
                            const collapsibleState = wsTabs.length > 1 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;

                            const item = new HerdrWorkspaceTreeItem(
                                displayInfo.label,
                                ws.id,
                                collapsibleState,
                                contextValue,
                                ws.cwd,
                                displayInfo.branchName,
                                displayInfo.isWorktree,
                                displayInfo.isFocused,
                                displayInfo.isCurrentWindow,
                                undefined,
                                undefined,
                                wsTabs,
                                isFavorite
                            );

                            item.description = displayInfo.description;
                            item.tooltip = displayInfo.tooltip;
                            item.iconPath = this.getIconPath(displayInfo.statusIconFile);
                            item.command = {
                                command: 'herdr-collie.attachWorkspace',
                                title: l10n.t('Attach'),
                                arguments: [ws.id, false, ws.label, sessionName]
                            };
                            searchFieldsByItem.set(item, [
                                ws.label,
                                displayInfo.label,
                                displayInfo.branchName,
                                ws.cwd,
                                ws.id,
                                isFavorite ? 'favorite' : undefined,
                                isFavorite ? l10n.t('Favorite') : undefined,
                                isFavorite ? '★' : undefined
                            ]);
                            return item;
                        });
                        return this.finalizeItems(items, searchFieldsByItem);
                    }

                    if (this.type === 'agents') {
                        const favoriteIds = this.favoritesStore?.getFavoriteIds(sessionName);
                        const parsedWorkspaces = parseSnapshotWorkspaces(snapshot, os.homedir());
                        const rawParsedAgents = parseSnapshotAgents(snapshot, parsedWorkspaces);
                        const parsedAgents = this.enrichAgents ? this.enrichAgents(rawParsedAgents) : rawParsedAgents;
                        const sortedAgents = sortAgents(parsedAgents, this.sortOrder, favoriteIds);
                        const worktrees = await getWorktreesForCwds(sortedAgents.map(a => a.workspaceCwd));
                        if (isStale()) {
                            return getStaleFallback();
                        }
                        const searchFieldsByItem = new WeakMap<HerdrWorkspaceTreeItem, ReadonlyArray<string | undefined | null>>();

                        const items = sortedAgents.map(a => {
                            const displayInfo = formatAgentDisplay(a, worktrees);

                            const item = new HerdrWorkspaceTreeItem(
                                displayInfo.agentName,
                                a.id,
                                vscode.TreeItemCollapsibleState.None,
                                getAgentContextValue(a),
                                a.workspaceCwd,
                                displayInfo.branchName,
                                false,
                                false,
                                false,
                                a.workspaceId,
                                undefined
                            );
                            item.description = displayInfo.description;
                            item.tooltip = displayInfo.tooltip;
                            item.iconPath = this.getIconPath(displayInfo.statusIconFile);
                            (item as any).accessibilityInformation = {
                                label: displayInfo.description ? `${displayInfo.agentName}, ${displayInfo.description}` : displayInfo.agentName
                            };
                            item.command = {
                                command: 'herdr-collie.attachWorkspace',
                                title: l10n.t('Attach'),
                                arguments: [a.id, true, displayInfo.displayLabel, sessionName, a.workspaceId]
                            };
                            searchFieldsByItem.set(item, [
                                a.name,
                                displayInfo.agentName,
                                a.workspaceLabel,
                                displayInfo.branchName,
                                a.status,
                                a.statusType,
                                a.blockedKind,
                                a.unacknowledgedReason,
                                displayInfo.description,
                                a.workspaceCwd,
                                a.id
                            ]);
                            return item;
                        });
                        return this.finalizeItems(items, searchFieldsByItem);
                    }
                }
            }
        } catch (err) {
            console.error(`[herdr-collie] Error loading ${this.type} from socket snapshot:`, err);
        }

        if (isStale()) {
            return getStaleFallback();
        }

        // 2. CLI Fallback if socket is not connected
        if (!isWorkspaceTrusted(vscode)) {
            this.currentItems = [];
            this.visibleItems = [];
            const restrictedItem = new vscode.TreeItem(
                l10n.t('(Restricted Mode — trust workspace to connect Herdr)'),
                vscode.TreeItemCollapsibleState.None
            );
            restrictedItem.iconPath = new vscode.ThemeIcon('shield');
            this.lastRenderedItems = [restrictedItem];
            return [restrictedItem];
        }
        return new Promise((resolve) => {
            const sessionArgs = ['--session', sessionName];

            if (this.type === 'workspaces') {
                let rawWorkspaces = '';
                let rawPanes = '';
                let rawAgents = '';
                let rawTabs = '';
                let pending = 4;

                const checkDone = async () => {
                    pending--;
                    if (pending === 0) {
                        if (isStale()) {
                            resolve(getStaleFallback());
                            return;
                        }
                        const parsedPanes = parsePanes(rawPanes);
                        const favoriteIds = this.favoritesStore?.getFavoriteIds(sessionName);
                        const parsedWorkspaces = partitionWorkspacesByFavorite(
                            parseWorkspaces(rawWorkspaces, parsedPanes, os.homedir()),
                            ws => Boolean(favoriteIds?.has(ws.id))
                        );
                        const rawParsedAgents = parseAgents(rawAgents, parsedWorkspaces);
                        const parsedAgents = this.enrichAgents ? this.enrichAgents(rawParsedAgents) : rawParsedAgents;
                        const parsedTabs = parseTabs(rawTabs);
                        const worktrees = await getWorktreesForCwds(parsedWorkspaces.map(w => w.cwd));
                        if (isStale()) {
                            resolve(getStaleFallback());
                            return;
                        }
                        const currentRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
                        const items: HerdrWorkspaceTreeItem[] = [];
                        const searchFieldsByItem = new WeakMap<HerdrWorkspaceTreeItem, ReadonlyArray<string | undefined | null>>();

                        parsedWorkspaces.forEach(ws => {
                            const isFavorite = Boolean(favoriteIds?.has(ws.id));
                            const displayInfo = formatWorkspaceDisplay(ws, worktrees, parsedAgents, currentRoot, isFavorite);
                            const contextValue = getWorkspaceContextValue(displayInfo.isWorktree, isFavorite);
                            const wsTabs = parsedTabs.filter(t => t.workspaceId === ws.id);
                            const collapsibleState = wsTabs.length > 1 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;

                            const item = new HerdrWorkspaceTreeItem(
                                displayInfo.label,
                                ws.id,
                                collapsibleState,
                                contextValue,
                                ws.cwd,
                                displayInfo.branchName,
                                displayInfo.isWorktree,
                                displayInfo.isFocused,
                                displayInfo.isCurrentWindow,
                                undefined,
                                undefined,
                                wsTabs,
                                isFavorite
                            );
                            item.description = displayInfo.description;
                            item.tooltip = displayInfo.tooltip;
                            item.iconPath = this.getIconPath(displayInfo.statusIconFile);
                            item.command = {
                                command: 'herdr-collie.attachWorkspace',
                                title: l10n.t('Attach'),
                                arguments: [ws.id, false, ws.label, sessionName]
                            };
                            searchFieldsByItem.set(item, [
                                ws.label,
                                displayInfo.label,
                                displayInfo.branchName,
                                ws.cwd,
                                ws.id,
                                isFavorite ? 'favorite' : undefined,
                                isFavorite ? l10n.t('Favorite') : undefined,
                                isFavorite ? '★' : undefined
                            ]);
                            items.push(item);
                        });

                        resolve(this.finalizeItems(items, searchFieldsByItem));
                    }
                };

                execHerdr([...sessionArgs, 'workspace', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) {
                        rawWorkspaces = stdout;
                    }
                    checkDone();
                });

                execHerdr([...sessionArgs, 'pane', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) {
                        rawPanes = stdout;
                    }
                    checkDone();
                });

                execHerdr([...sessionArgs, 'agent', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) {
                        rawAgents = stdout;
                    }
                    checkDone();
                });

                execHerdr([...sessionArgs, 'tab', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) {
                        rawTabs = stdout;
                    }
                    checkDone();
                });
                return;
            }

            if (this.type === 'agents') {
                let rawWorkspaces = '';
                let rawPanes = '';
                let rawAgents = '';
                let pending = 3;

                const checkDone = async () => {
                    pending--;
                    if (pending === 0) {
                        if (isStale()) {
                            resolve(getStaleFallback());
                            return;
                        }
                        const parsedPanes = parsePanes(rawPanes);
                        const favoriteIds = this.favoritesStore?.getFavoriteIds(sessionName);
                        const parsedWorkspaces = parseWorkspaces(rawWorkspaces, parsedPanes, os.homedir());
                        const rawParsedAgents = parseAgents(rawAgents, parsedWorkspaces);
                        const parsedAgents = this.enrichAgents ? this.enrichAgents(rawParsedAgents) : rawParsedAgents;
                        const sortedAgents = sortAgents(parsedAgents, this.sortOrder, favoriteIds);
                        const worktrees = await getWorktreesForCwds(sortedAgents.map(a => a.workspaceCwd));
                        if (isStale()) {
                            resolve(getStaleFallback());
                            return;
                        }

                        const items: HerdrWorkspaceTreeItem[] = [];
                        const searchFieldsByItem = new WeakMap<HerdrWorkspaceTreeItem, ReadonlyArray<string | undefined | null>>();
                        sortedAgents.forEach(a => {
                            const displayInfo = formatAgentDisplay(a, worktrees);

                            const item = new HerdrWorkspaceTreeItem(
                                displayInfo.agentName,
                                a.id,
                                vscode.TreeItemCollapsibleState.None,
                                getAgentContextValue(a),
                                a.workspaceCwd,
                                displayInfo.branchName,
                                false,
                                false,
                                false,
                                a.workspaceId,
                                undefined
                            );
                            item.description = displayInfo.description;
                            item.tooltip = displayInfo.tooltip;
                            item.iconPath = this.getIconPath(displayInfo.statusIconFile);
                            (item as any).accessibilityInformation = {
                                label: displayInfo.description ? `${displayInfo.agentName}, ${displayInfo.description}` : displayInfo.agentName
                            };
                            item.command = {
                                command: 'herdr-collie.attachWorkspace',
                                title: l10n.t('Attach'),
                                arguments: [a.id, true, displayInfo.displayLabel, sessionName, a.workspaceId]
                            };
                            searchFieldsByItem.set(item, [
                                a.name,
                                displayInfo.agentName,
                                a.workspaceLabel,
                                displayInfo.branchName,
                                a.status,
                                a.statusType,
                                a.blockedKind,
                                a.unacknowledgedReason,
                                displayInfo.description,
                                a.workspaceCwd,
                                a.id
                            ]);
                            items.push(item);
                        });

                        resolve(this.finalizeItems(items, searchFieldsByItem));
                    }
                };

                execHerdr([...sessionArgs, 'workspace', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) rawWorkspaces = stdout;
                    checkDone();
                });

                execHerdr([...sessionArgs, 'pane', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) rawPanes = stdout;
                    checkDone();
                });

                execHerdr([...sessionArgs, 'agent', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) rawAgents = stdout;
                    checkDone();
                });
                return;
            }
        });
    }
}
