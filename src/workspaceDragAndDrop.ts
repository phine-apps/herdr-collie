/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import { HerdrSocketClient } from './socketClient';
import { isSameResolvedPath } from './formatters';

export class HerdrWorkspaceTreeItem extends vscode.TreeItem {
    public readonly rawId: string;
    public tabs?: any[];

    constructor(
        public readonly label: string,
        rawId: string,
        public readonly collapsibleState: vscode.TreeItemCollapsibleState,
        public readonly contextValue: string = 'workspace',
        public readonly cwd?: string,
        public readonly branchName?: string,
        public readonly isWorktree?: boolean,
        public readonly isFocused?: boolean,
        public readonly isCurrentFolder?: boolean,
        public readonly workspaceId?: string,
        statusSignature?: string,
        tabs?: any[],
        public readonly isFavorite: boolean = false
    ) {
        super(label, collapsibleState);
        this.rawId = rawId;
        this.contextValue = contextValue;
        this.tabs = tabs;
        // Include status signature in TreeItem.id so VS Code re-renders dynamic status changes
        this.id = statusSignature ? `${rawId}:${statusSignature}` : rawId;
        const baseLabel = branchName ? `${label} (${branchName})` : label;
        (this as any).accessibilityInformation = {
            label: isFavorite ? `${l10n.t('Favorite')}, ${baseLabel}` : baseLabel
        };
    }
}

export class HerdrTabTreeItem extends vscode.TreeItem {
    constructor(
        public readonly label: string,
        public readonly tabId: string,
        public readonly workspaceId: string,
        public readonly isFocused: boolean,
        public readonly paneCount: number = 1,
        public readonly agentStatus?: string,
        sessionName: string = 'vscode'
    ) {
        super(label, vscode.TreeItemCollapsibleState.None);
        this.contextValue = 'tab';
        this.id = `${workspaceId}:${tabId}`;
        this.iconPath = new vscode.ThemeIcon(isFocused ? 'window' : 'terminal');
        this.description = isFocused ? l10n.t('(Active)') : (paneCount > 1 ? l10n.t('{0} panes', paneCount) : undefined);
        this.tooltip = l10n.t('Tab {0} (ID: {1}, Panes: {2})', label, tabId, paneCount);
        (this as any).accessibilityInformation = {
            label: this.tooltip
        };
        this.command = {
            command: 'herdr-collie.focusTab',
            title: l10n.t('Focus Tab'),
            arguments: [tabId, workspaceId, sessionName]
        };
    }
}

export class WorkspaceDragAndDropController implements vscode.TreeDragAndDropController<HerdrWorkspaceTreeItem> {
    public readonly dropMimeTypes = ['application/vnd.code.tree.herdr-collie.workspaces'];
    public readonly dragMimeTypes = ['application/vnd.code.tree.herdr-collie.workspaces'];

    constructor(
        private readonly getItems: () => HerdrWorkspaceTreeItem[],
        private socketClient: HerdrSocketClient | (() => HerdrSocketClient),
        private readonly onDidReorder?: () => void
    ) {}

    public updateSocketClient(newClient: HerdrSocketClient): void {
        this.socketClient = newClient;
    }

    private get client(): HerdrSocketClient {
        return typeof this.socketClient === 'function' ? this.socketClient() : this.socketClient;
    }

    public async handleDrag(
        source: readonly HerdrWorkspaceTreeItem[],
        dataTransfer: vscode.DataTransfer,
        _token: vscode.CancellationToken
    ): Promise<void> {
        dataTransfer.set(
            'application/vnd.code.tree.herdr-collie.workspaces',
            new vscode.DataTransferItem(source)
        );
    }

    public async handleDrop(
        target: HerdrWorkspaceTreeItem | undefined,
        dataTransfer: vscode.DataTransfer,
        _token: vscode.CancellationToken
    ): Promise<void> {
        const transferItem = dataTransfer.get('application/vnd.code.tree.herdr-collie.workspaces');
        if (!transferItem || !transferItem.value) {
            return;
        }

        const sourceItems = transferItem.value as HerdrWorkspaceTreeItem[];
        if (!Array.isArray(sourceItems) || sourceItems.length === 0) {
            return;
        }

        const currentItems = this.getItems();
        if (!currentItems || currentItems.length === 0) {
            return;
        }

        // Filter valid source items that exist in currentItems
        const validSourceItems = sourceItems.filter(s => currentItems.some(i => (i.rawId || i.id) === (s.rawId || s.id)));
        if (validSourceItems.length === 0) {
            return;
        }

        const resolveWorkspaceId = (item: HerdrWorkspaceTreeItem): string =>
            item.rawId || (item.id ? item.id.split(':')[0] : '');

        // Resolve canonical items from currentItems so favorite flags reflect latest state,
        // deduplicating by resolved workspace ID while preserving first-seen order
        const seenSourceIds = new Set<string>();
        const canonicalSources: HerdrWorkspaceTreeItem[] = [];
        for (const s of validSourceItems) {
            const canonical = currentItems.find(i => (i.rawId || i.id) === (s.rawId || s.id));
            if (!canonical) {
                continue;
            }
            const resolvedId = resolveWorkspaceId(canonical);
            if (!resolvedId || seenSourceIds.has(resolvedId)) {
                continue;
            }
            seenSourceIds.add(resolvedId);
            canonicalSources.push(canonical);
        }
        if (canonicalSources.length === 0) {
            return;
        }

        // Reject mixed favorite/non-favorite multi-select drags to preserve group invariants
        const sourceIsFavorite = Boolean(canonicalSources[0].isFavorite);
        if (canonicalSources.some(s => Boolean(s.isFavorite) !== sourceIsFavorite)) {
            return;
        }

        const groupItems = currentItems.filter(i => Boolean(i.isFavorite) === sourceIsFavorite);
        const sourceIds = canonicalSources.map(resolveWorkspaceId);

        // If target is undefined, user dropped on empty space below the list -> move to end of same group
        if (!target) {
            // Do not allow dragging favorites past non-favorites by dropping on empty space below the list
            if (sourceIsFavorite && groupItems.length < currentItems.length) {
                return;
            }
            const sourceIdSet = new Set(sourceIds);
            const trailingSlice = groupItems.slice(groupItems.length - sourceIdSet.size);
            const alreadyAtEnd = trailingSlice.length === sourceIdSet.size && trailingSlice.every(item => {
                const itemRawId = item.rawId || (item.id ? item.id.split(':')[0] : '');
                return sourceIdSet.has(itemRawId);
            });
            if (alreadyAtEnd) {
                // Already at the end of its group
                return;
            }
            await this.executeMove(sourceIds, null);
            return;
        }

        const targetRawId = target.rawId || (target.id ? target.id.split(':')[0] : '');

        // Cannot drop onto one of the dragged items
        if (sourceIds.includes(targetRawId)) {
            return;
        }

        const canonicalTarget = currentItems.find(i => (i.rawId || i.id) === (target.rawId || target.id));
        if (!canonicalTarget) {
            return;
        }

        // Prevent cross-group drops between favorites and non-favorites
        if (Boolean(canonicalTarget.isFavorite) !== sourceIsFavorite) {
            return;
        }

        const targetGroupIndex = groupItems.findIndex(i => (i.rawId || i.id) === (canonicalTarget.rawId || canonicalTarget.id));
        if (targetGroupIndex === -1) {
            return;
        }

        const sourceGroupIndices = canonicalSources.map(s => groupItems.findIndex(i => (i.rawId || i.id) === (s.rawId || s.id)));
        const isDownward = Math.min(...sourceGroupIndices) < targetGroupIndex;

        let beforeWorkspaceId: string | null = null;

        if (isDownward) {
            // Dragged downwards: place after target within the same group (before the next non-source item in group)
            let nextNonSourceItem: HerdrWorkspaceTreeItem | undefined;
            for (let i = targetGroupIndex + 1; i < groupItems.length; i++) {
                const item = groupItems[i];
                if (!item) continue;
                const nextRawId = item.rawId || (item.id ? item.id.split(':')[0] : '');
                if (!sourceIds.includes(nextRawId)) {
                    nextNonSourceItem = item;
                    break;
                }
            }
            beforeWorkspaceId = nextNonSourceItem ? (nextNonSourceItem.rawId || (nextNonSourceItem.id ? nextNonSourceItem.id.split(':')[0] : null)) : null;
        } else {
            // Dragged upwards: place before target
            beforeWorkspaceId = targetRawId;
        }

        await this.executeMove(sourceIds, beforeWorkspaceId);
    }

    private async executeMove(workspaceIds: string[], beforeWorkspaceId: string | null): Promise<void> {
        const client = this.client;
        if (!client || !client.isConnected) {
            vscode.window.showWarningMessage(l10n.t('Herdr socket is not connected. Unable to reorder workspaces.'));
            return;
        }

        try {
            await client.moveWorkspaces(workspaceIds, beforeWorkspaceId);
            this.onDidReorder?.();
        } catch (err: any) {
            vscode.window.showErrorMessage(l10n.t('Failed to reorder workspace: {0}', err.message || String(err)));
        }
    }
}

export interface SelectionCandidate {
    id?: string;
    rawId?: string;
    cwd?: string;
    workspaceId?: string;
    isFocused?: boolean;
}

export interface AutoSelectionState {
    lastFocusedWorkspaceId?: string;
}

/**
 * Resolves whether the workspaces TreeView should automatically reveal/select the
 * Herdr-focused workspace, preserving intentional user selection of other workspaces
 * unless no valid selection exists or Herdr focus moved to a different workspace.
 */
export function resolveWorkspaceAutoSelection<T extends SelectionCandidate>(
    workspaces: T[],
    currentSelection: T | undefined,
    state: AutoSelectionState
): { target: T | undefined; focusChanged: boolean } {
    if (workspaces.length === 0) {
        state.lastFocusedWorkspaceId = undefined;
        return { target: undefined, focusChanged: false };
    }

    const focusedWs = workspaces.find(w => w.isFocused) || workspaces[0];
    const focusedId = focusedWs.rawId || focusedWs.id;
    const focusChanged = state.lastFocusedWorkspaceId !== undefined && state.lastFocusedWorkspaceId !== focusedId;
    state.lastFocusedWorkspaceId = focusedId;

    const currentId = currentSelection ? (currentSelection.rawId || currentSelection.id) : undefined;
    const currentStillExists = Boolean(currentId && workspaces.some(w => (w.rawId || w.id) === currentId));

    if ((!currentStillExists || focusChanged) && currentId !== focusedId) {
        return { target: focusedWs, focusChanged };
    }
    return { target: undefined, focusChanged };
}

/**
 * Resolves whether the agents TreeView should automatically reveal/select the
 * matching agent for the focused workspace, preserving existing valid selections
 * unless no valid selection exists or workspace focus changed.
 */
export function resolveAgentAutoSelection<T extends SelectionCandidate>(
    agents: T[],
    focusedWorkspace: SelectionCandidate | undefined,
    currentSelection: T | undefined,
    workspaceFocusChanged: boolean
): T | undefined {
    if (agents.length === 0 || !focusedWorkspace) {
        return undefined;
    }

    const focusedId = focusedWorkspace.rawId || focusedWorkspace.id;
    const matchingAgent = agents.find(a =>
        (a.workspaceId && a.workspaceId === focusedId) ||
        isSameResolvedPath(a.cwd, focusedWorkspace.cwd)
    );
    if (!matchingAgent) {
        return undefined;
    }

    const currentId = currentSelection ? (currentSelection.rawId || currentSelection.id) : undefined;
    const currentStillExists = Boolean(currentId && agents.some(a => (a.rawId || a.id) === currentId));
    const matchingId = matchingAgent.rawId || matchingAgent.id;

    if ((!currentStillExists || workspaceFocusChanged) && currentId !== matchingId) {
        return matchingAgent;
    }
    return undefined;
}
