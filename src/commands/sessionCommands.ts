/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import * as os from 'os';
import * as path from 'path';
import { execHerdr } from '../executors';
import { formatAgentDisplay, formatWorkspaceDisplay } from '../formatters';
import {
    parseWorkspaces,
    parseAgents,
    parsePanes,
    parseSnapshotWorkspaces,
    parseSnapshotTabs,
    parseSnapshotAgents,
    isAgentBlocked,
    ParsedAgent
} from '../parsers';
import { HerdrSessionSnapshot, validateSessionName, isSafeCliTargetId } from '../socketClient';
import { listGitWorktrees, getRepoRoot, openWorkspaceFolderInWindow } from '../worktreeManager';
import { HerdrWorkspaceTreeItem, HerdrTabTreeItem } from '../workspaceDragAndDrop';
import { partitionWorkspacesByFavorite } from '../workspaceFavorites';
import { ensureWorkspaceTrustedForAction, isWorkspaceTrusted } from '../workspaceTrust';
import { getWorktreesForCwds } from '../gitContext';
import { fetchActiveSessions, fetchRunningSessions, TargetQuickPickItem, SessionQuickPickItem } from '../herdrBridge';
import { FocusHistoryEntry } from '../focusHistory';
import {
    AGENT_PEEK_SCHEME,
    AgentPeekProvider,
    PEEK_LINE_COUNTS,
    PeekLineCount,
    buildAgentPeekUri,
    isSafePeekTargetId,
    parseAgentPeekUri
} from '../agentPeekProvider';
import { CommandContext } from './types';

function extractAgentTargetId(item: unknown): string | undefined {
    if (typeof item === 'string') {
        return item;
    }
    if (item && typeof item === 'object') {
        if ('rawId' in item && typeof (item as { rawId?: unknown }).rawId === 'string') {
            return (item as { rawId: string }).rawId;
        }
        if ('targetId' in item && typeof (item as { targetId?: unknown }).targetId === 'string') {
            return (item as { targetId: string }).targetId;
        }
    }
    return undefined;
}

const ALLOWED_WORKSPACE_CONTEXT_VALUES = new Set([
    'workspace',
    'favoriteWorkspace',
    'worktreeWorkspace',
    'favoriteWorktreeWorkspace'
]);

function hasRejectedWorkspaceContextValue(item: unknown): boolean {
    if (!item || typeof item !== 'object' || !('contextValue' in item)) {
        return false;
    }
    const contextValue = (item as { contextValue?: unknown }).contextValue;
    if (contextValue === undefined) {
        return false;
    }
    return typeof contextValue !== 'string' || !ALLOWED_WORKSPACE_CONTEXT_VALUES.has(contextValue);
}

function extractWorkspaceTargetId(item: unknown): string | undefined {
    if (typeof item === 'string') {
        const trimmed = item.trim();
        return trimmed || undefined;
    }
    if (!item || typeof item !== 'object' || hasRejectedWorkspaceContextValue(item)) {
        return undefined;
    }
    if ('rawId' in item && typeof (item as { rawId?: unknown }).rawId === 'string') {
        const trimmed = (item as { rawId: string }).rawId.trim();
        if (trimmed) return trimmed;
    }
    if ('targetId' in item && typeof (item as { targetId?: unknown }).targetId === 'string') {
        const trimmed = (item as { targetId: string }).targetId.trim();
        if (trimmed) return trimmed;
    }
    if ('id' in item && typeof (item as { id?: unknown }).id === 'string') {
        const trimmed = (item as { id: string }).id.split(':')[0].trim();
        if (trimmed) return trimmed;
    }
    return undefined;
}

function extractWorkspaceDisplayName(item: unknown, fallbackId: string): string {
    if (item && typeof item === 'object' && 'label' in item && typeof (item as { label?: unknown }).label === 'string') {
        const label = (item as { label: string }).label.trim();
        if (label) return label;
    }
    return fallbackId;
}

function isValidPeekLineCount(value: unknown): value is PeekLineCount {
    return value === 50 || value === 200 || value === 500;
}

function resolvePeekTarget(
    uriArg?: vscode.Uri | string
): { uri: vscode.Uri; sessionName: string; agentId: string } | null {
    let candidate: vscode.Uri | undefined;
    if (uriArg === undefined || uriArg === null) {
        candidate = vscode.window.activeTextEditor?.document?.uri;
    } else if (typeof uriArg === 'string') {
        const trimmed = uriArg.trim();
        if (!trimmed) {
            candidate = vscode.window.activeTextEditor?.document?.uri;
        } else {
            try {
                candidate = vscode.Uri.parse(trimmed, true);
            } catch {
                return null;
            }
        }
    } else if (typeof uriArg === 'object' && 'scheme' in uriArg) {
        candidate = uriArg as vscode.Uri;
    } else {
        return null;
    }

    const parsed = parseAgentPeekUri(candidate);
    if (!parsed) {
        return null;
    }
    return {
        uri: buildAgentPeekUri(parsed.sessionName, parsed.agentId),
        sessionName: parsed.sessionName,
        agentId: parsed.agentId
    };
}

function formatAgentFocusLabel(agent: ParsedAgent | undefined, agentId: string): string {
    if (!agent) {
        return agentId;
    }
    const agentName = agent.name?.trim() || agentId;
    const wsName = agent.workspaceLabel || (agent.workspaceId ? l10n.t('Workspace {0}', agent.workspaceId) : '');
    return wsName ? `${agentName} [${wsName}]` : agentName;
}

function createSnapshotLivenessChecker(
    snapshot: HerdrSessionSnapshot
): (entry: FocusHistoryEntry) => boolean {
    const parsedWorkspaces = parseSnapshotWorkspaces(snapshot);
    const parsedAgents = parseSnapshotAgents(snapshot, parsedWorkspaces);
    const parsedTabs = parseSnapshotTabs(snapshot);

    const liveWorkspaceIds = new Set<string>(parsedWorkspaces.map(w => w.id));
    if (Array.isArray(snapshot.panes)) {
        for (const pane of snapshot.panes) {
            if (pane && typeof pane.workspace_id === 'string' && pane.workspace_id) {
                liveWorkspaceIds.add(pane.workspace_id);
            }
        }
    }
    const liveAgentIds = new Set<string>(parsedAgents.map(a => a.id));
    const livePaneIds = new Set<string>(
        Array.isArray(snapshot.panes)
            ? snapshot.panes.filter(p => p && typeof p.pane_id === 'string').map(p => p.pane_id)
            : []
    );
    const hasAgentsArray = Array.isArray(snapshot.agents);
    const hasAgentsOrPanes = hasAgentsArray || Array.isArray(snapshot.panes);
    const hasWorkspacesOrPanes = Array.isArray(snapshot.workspaces) || Array.isArray(snapshot.panes);
    const hasTabsArray = Array.isArray(snapshot.tabs);
    const liveTabIds = new Set<string>(parsedTabs.map(t => t.id));

    return (entry: FocusHistoryEntry): boolean => {
        if (entry.isAgent) {
            if (!hasAgentsOrPanes) {
                return true;
            }
            if (liveAgentIds.has(entry.target)) {
                return true;
            }
            return !hasAgentsArray && liveAgentIds.size === 0 && livePaneIds.has(entry.target);
        }
        if (hasWorkspacesOrPanes && !liveWorkspaceIds.has(entry.target)) {
            return false;
        }
        if (entry.tabId && hasTabsArray && !liveTabIds.has(entry.tabId)) {
            return false;
        }
        return true;
    };
}

export function registerSessionCommands(context: vscode.ExtensionContext, ctx: CommandContext): void {
    let fallbackPeekProvider: AgentPeekProvider | undefined;

    const getPeekProvider = (createIfMissing: boolean): AgentPeekProvider | undefined => {
        if (ctx.agentPeekProvider) {
            return ctx.agentPeekProvider;
        }
        if (!createIfMissing) {
            return fallbackPeekProvider;
        }
        if (!fallbackPeekProvider) {
            fallbackPeekProvider = new AgentPeekProvider({
                resolveAgentMetadata: (sessionName, agentId) => {
                    if (sessionName !== ctx.getActiveSidebarSession()) {
                        return undefined;
                    }
                    return ctx.agentHUD?.getLatestEnrichedAgents?.()?.find(a => a.id === agentId);
                }
            });
            context.subscriptions?.push(fallbackPeekProvider);
            if (typeof vscode.workspace?.registerTextDocumentContentProvider === 'function') {
                context.subscriptions?.push(
                    vscode.workspace.registerTextDocumentContentProvider(AGENT_PEEK_SCHEME, fallbackPeekProvider)
                );
            }
            if (typeof vscode.languages?.registerCodeLensProvider === 'function') {
                context.subscriptions?.push(
                    vscode.languages.registerCodeLensProvider({ scheme: AGENT_PEEK_SCHEME }, fallbackPeekProvider)
                );
            }
            if (typeof vscode.workspace?.onDidCloseTextDocument === 'function') {
                const providerRef = fallbackPeekProvider;
                context.subscriptions?.push(
                    vscode.workspace.onDidCloseTextDocument((doc) => {
                        if (doc?.uri?.scheme === AGENT_PEEK_SCHEME) {
                            const remainingUris = (vscode.workspace.textDocuments || [])
                                .filter(d => d !== doc && Boolean(d?.uri))
                                .map(d => d.uri);
                            providerRef.handleDocumentClosed(doc.uri, remainingUris);
                        }
                    })
                );
            }
        }
        return fallbackPeekProvider;
    };

    const resolvePeekAgentSnapshot = (
        sessionName: string,
        agentId: string,
        uri: vscode.Uri
    ): ParsedAgent | undefined => {
        const cached = getPeekProvider(false)?.getCachedState(uri)?.agentSnapshot;
        if (cached) {
            return cached;
        }
        if (sessionName === ctx.getActiveSidebarSession()) {
            return ctx.agentHUD?.getLatestEnrichedAgents?.()?.find(a => a.id === agentId);
        }
        return undefined;
    };

    const syncFocusContext = (sessionName: string): void => {
        if (ctx.syncFocusHistoryContext) {
            ctx.syncFocusHistoryContext();
            return;
        }
        if (!ctx.focusHistory) {
            return;
        }
        const summary = ctx.focusHistory.getSummary(sessionName);
        void Promise.resolve(
            vscode.commands.executeCommand('setContext', 'herdr-collie.canFocusBack', summary.canGoBack)
        ).catch(() => {});
        void Promise.resolve(
            vscode.commands.executeCommand('setContext', 'herdr-collie.canFocusForward', summary.canGoForward)
        ).catch(() => {});
    };

    const resolveSnapshotLivenessChecker = async (
        capturedSession: string
    ): Promise<((entry: FocusHistoryEntry) => boolean) | undefined | 'session_changed'> => {
        const socketClient = ctx.getSocketClient();
        let snapshot: HerdrSessionSnapshot | null = null;
        if (socketClient?.isConnected) {
            if (typeof socketClient.getSnapshot === 'function') {
                snapshot = await socketClient.getSnapshot().catch(() => null);
                if (capturedSession !== ctx.getActiveSidebarSession()) {
                    return 'session_changed';
                }
            }
            if (!snapshot && typeof ctx.agentHUD?.getLatestSnapshot === 'function') {
                snapshot = ctx.agentHUD.getLatestSnapshot();
            }
        }
        return snapshot ? createSnapshotLivenessChecker(snapshot) : undefined;
    };

    const getCurrentFocusAnchor = (
        focusHistory: NonNullable<CommandContext['focusHistory']>,
        sessionName: string
    ): FocusHistoryEntry | number | undefined => {
        const entries = focusHistory.getEntries(sessionName);
        const summary = focusHistory.getSummary(sessionName);
        if (summary.cursor >= 0 && summary.cursor < entries.length) {
            return entries[summary.cursor];
        }
        return summary.cursor;
    };

    const navigateAndAttach = async (
        targetSession: string,
        targetEntry: FocusHistoryEntry | undefined,
        emptyMessage: string,
        previousAnchor?: FocusHistoryEntry | number
    ): Promise<void> => {
        if (!targetEntry) {
            syncFocusContext(targetSession);
            vscode.window.showInformationMessage(emptyMessage);
            return;
        }
        const focusHistory = ctx.focusHistory!;
        const lockToken = focusHistory.beginProgrammaticNavigation(targetSession, targetEntry);
        let navigationSucceeded = false;
        try {
            const attached = await ctx.openOrAttachTerminal(
                targetEntry.target,
                targetEntry.isAgent,
                targetEntry.displayLabel,
                targetSession,
                targetEntry.workspaceId,
                targetEntry.tabId
            );
            if (attached !== false && targetSession === ctx.getActiveSidebarSession()) {
                navigationSucceeded = true;
            }
        } finally {
            if (navigationSucceeded) {
                focusHistory.endProgrammaticNavigation(targetSession);
            } else {
                focusHistory.abortProgrammaticNavigation(targetSession, lockToken, previousAnchor);
            }
            syncFocusContext(ctx.getActiveSidebarSession());
        }
    };

    const handleDirectionalFocusNavigation = async (direction: 'back' | 'forward'): Promise<void> => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const emptyMessage = direction === 'back'
            ? l10n.t('No previous focus target in history.')
            : l10n.t('No forward focus target in history.');
        const focusHistory = ctx.focusHistory;
        if (!focusHistory) {
            vscode.window.showInformationMessage(emptyMessage);
            return;
        }

        const capturedSession = ctx.getActiveSidebarSession();
        const livenessResult = await resolveSnapshotLivenessChecker(capturedSession);
        if (livenessResult === 'session_changed') {
            return;
        }

        const previousAnchor = getCurrentFocusAnchor(focusHistory, capturedSession);
        const targetEntry = focusHistory.navigate(direction, capturedSession, livenessResult);
        await navigateAndAttach(capturedSession, targetEntry, emptyMessage, previousAnchor);
    };

    const handlePeekKeyAction = async (
        uriArg: vscode.Uri | string | undefined,
        keys: string[],
        approved: boolean
    ): Promise<void> => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const target = resolvePeekTarget(uriArg);
        if (!target) return;

        const agent = resolvePeekAgentSnapshot(target.sessionName, target.agentId, target.uri);
        const agentName = agent?.name || target.agentId;
        const sent = typeof ctx.agentHUD?.sendKeyActionToAgent === 'function'
            ? await ctx.agentHUD.sendKeyActionToAgent(target.agentId, keys, target.sessionName)
            : false;

        if (!sent) {
            vscode.window.showErrorMessage(l10n.t("Failed to send input to '{0}'.", agentName));
            return;
        }

        vscode.window.showInformationMessage(
            approved
                ? l10n.t("Approved tool execution for '{0}' (Sent 'y')", agentName)
                : l10n.t("Denied tool execution for '{0}' (Sent 'n')", agentName)
        );
        getPeekProvider(false)?.scheduleDeferredRefresh(target.uri, 400);
    };

    const attachWorkspaceDisposable = vscode.commands.registerCommand(
        'herdr-collie.attachWorkspace',
        async (targetArg?: string, isAgentArg?: boolean, labelArg?: string, sessionArg?: string, workspaceIdArg?: string) => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;

            let target = targetArg;
            let isAgent = isAgentArg || false;
            let displayLabel = labelArg || target || '';
            const defaultSession = ctx.getActiveSidebarSession();
            let targetSession = sessionArg || defaultSession;
            let targetWorkspaceId = workspaceIdArg;
            const socketClient = ctx.getSocketClient();

            if (!target) {
                const targetItems: TargetQuickPickItem[] = [];

                if (socketClient.isConnected) {
                    const snapshot = await socketClient.getSnapshot();
                    if (snapshot) {
                        const parsedWorkspaces = partitionWorkspacesByFavorite(
                            parseSnapshotWorkspaces(snapshot, os.homedir()),
                            ws => Boolean(ctx.workspaceFavorites?.isFavorite(defaultSession, ws.id))
                        );
                        parsedWorkspaces.forEach(ws => {
                            const isFav = Boolean(ctx.workspaceFavorites?.isFavorite(defaultSession, ws.id));
                            const wsIcon = isFav ? '$(star-full)' : '$(window)';
                            targetItems.push({
                                label: `[${defaultSession}] ${wsIcon} ${l10n.t('Workspace: {0}', ws.label)}`,
                                description: ws.cwd ? ws.cwd : `ID: ${ws.id}`,
                                targetId: ws.id,
                                sessionName: defaultSession,
                                isAgent: false,
                                displayLabel: ws.label,
                                workspaceId: ws.id
                            });
                        });

                        const parsedAg = parseSnapshotAgents(snapshot, parsedWorkspaces);
                        parsedAg.forEach(a => {
                            const agentName = a.name && a.name !== a.id ? a.name : 'Agent';
                            const wsName = a.workspaceLabel || (a.workspaceId ? l10n.t('Workspace {0}', a.workspaceId) : '');
                            const itemLabel = wsName ? `${agentName} [${wsName}]` : agentName;
                            targetItems.push({
                                label: `[${defaultSession}] ${a.statusIcon} ${l10n.t('Agent: {0}', agentName)}`,
                                description: `${a.status} (ID: ${a.id})`,
                                targetId: a.id,
                                sessionName: defaultSession,
                                isAgent: true,
                                displayLabel: itemLabel,
                                workspaceId: a.workspaceId
                            });
                        });
                    }
                }

                if (targetItems.length === 0) {
                    const sessions = await fetchRunningSessions();
                    await Promise.all(sessions.map(sessionName => {
                        return new Promise<void>((resolve) => {
                            const sessionArgs = ['--session', sessionName];
                            let pending = 3;
                            let rawWs = '';
                            let rawPanes = '';
                            let rawAgents = '';

                            const checkDone = () => {
                                pending--;
                                if (pending === 0) {
                                    const parsedPanes = parsePanes(rawPanes);
                                    const parsedWs = partitionWorkspacesByFavorite(
                                        parseWorkspaces(rawWs, parsedPanes, os.homedir()),
                                        ws => Boolean(ctx.workspaceFavorites?.isFavorite(sessionName, ws.id))
                                    );
                                    parsedWs.forEach(ws => {
                                        const isFav = Boolean(ctx.workspaceFavorites?.isFavorite(sessionName, ws.id));
                                        const wsIcon = isFav ? '$(star-full)' : '$(window)';
                                        targetItems.push({
                                            label: `[${sessionName}] ${wsIcon} ${l10n.t('Workspace: {0}', ws.label)}`,
                                            description: ws.id,
                                            targetId: ws.id,
                                            sessionName,
                                            isAgent: false,
                                            displayLabel: ws.label,
                                            workspaceId: ws.id
                                        });
                                    });

                                    const parsedAg = parseAgents(rawAgents, parsedWs);
                                    parsedAg.forEach(a => {
                                        const agentName = a.name && a.name !== a.id ? a.name : 'Agent';
                                        const wsName = a.workspaceLabel || (a.workspaceId ? l10n.t('Workspace {0}', a.workspaceId) : '');
                                        const itemLabel = wsName ? `${agentName} [${wsName}]` : agentName;
                                        targetItems.push({
                                            label: `[${sessionName}] $(hubot) ${l10n.t('Agent: {0}', agentName)}`,
                                            description: `ID: ${a.id}`,
                                            targetId: a.id,
                                            sessionName,
                                            isAgent: true,
                                            displayLabel: itemLabel,
                                            workspaceId: a.workspaceId
                                        });
                                    });

                                    resolve();
                                }
                            };

                            execHerdr([...sessionArgs, 'workspace', 'list'], { skipAutoStart: true }, (err, out) => {
                                if (!err && out) rawWs = out;
                                checkDone();
                            });

                            execHerdr([...sessionArgs, 'pane', 'list'], { skipAutoStart: true }, (err, out) => {
                                if (!err && out) rawPanes = out;
                                checkDone();
                            });

                            execHerdr([...sessionArgs, 'agent', 'list'], { skipAutoStart: true }, (err, out) => {
                                if (!err && out) rawAgents = out;
                                checkDone();
                            });
                        });
                    }));

                    // Partition across all sessions after Promise.all completes so favorites always appear first
                    const orderedTargetItems = partitionWorkspacesByFavorite(
                        targetItems,
                        item => !item.isAgent && Boolean(item.sessionName && ctx.workspaceFavorites?.isFavorite(item.sessionName, item.targetId))
                    );
                    targetItems.length = 0;
                    targetItems.push(...orderedTargetItems);
                }

                targetItems.push({
                    label: `$(terminal) ${l10n.t('Launch Herdr ({0})', defaultSession)}`,
                    description: l10n.t('Attach to {0} session', defaultSession),
                    targetId: 'DEFAULT_HERDR',
                    sessionName: defaultSession,
                    isAgent: false,
                    displayLabel: defaultSession
                });

                const selected = await vscode.window.showQuickPick(targetItems, {
                    placeHolder: l10n.t('Select Herdr Agent or Workspace to Attach / Focus'),
                    title: l10n.t('Select Herdr Agent or Workspace to Attach / Focus')
                });

                if (!selected) return;
                target = selected.targetId === 'DEFAULT_HERDR' ? '' : selected.targetId;
                isAgent = selected.isAgent || false;
                targetSession = selected.sessionName || defaultSession;
                displayLabel = selected.displayLabel || target;
                targetWorkspaceId = selected.workspaceId;
            }

            const attached = await ctx.openOrAttachTerminal(target, isAgent, displayLabel, targetSession, targetWorkspaceId);
            if (attached !== false && targetSession === ctx.getActiveSidebarSession()) {
                if (isAgent && target) {
                    ctx.agentHUD?.acknowledgeAgent?.(target);
                } else if (!isAgent && (targetWorkspaceId || target)) {
                    ctx.agentHUD?.acknowledgeWorkspace?.(targetWorkspaceId || target);
                }
            }
        }
    );

    const selectAgentDisposable = vscode.commands.registerCommand('herdr-collie.selectAgent', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const sessionName = ctx.getActiveSidebarSession();
        const socketClient = ctx.getSocketClient();
        let agentItems: TargetQuickPickItem[] = [];

        if (socketClient.isConnected) {
            const snapshot = await socketClient.getSnapshot();
            if (snapshot) {
                const parsedWorkspaces = parseSnapshotWorkspaces(snapshot, os.homedir());
                const parsedAgents = parseSnapshotAgents(snapshot, parsedWorkspaces);
                const worktrees = await getWorktreesForCwds(parsedAgents.map(a => a.workspaceCwd));

                agentItems = parsedAgents.map(a => {
                    const displayInfo = formatAgentDisplay(a, worktrees);
                    return {
                        label: displayInfo.label,
                        description: displayInfo.description,
                        detail: a.workspaceCwd ? l10n.t('Path: {0}', a.workspaceCwd) : undefined,
                        targetId: a.id,
                        sessionName,
                        isAgent: true,
                        displayLabel: displayInfo.displayLabel,
                        workspaceId: a.workspaceId
                    };
                });
            }
        }

        if (agentItems.length === 0 && !socketClient.isConnected) {
            const sessions = await fetchRunningSessions();
            await Promise.all(sessions.map(s => {
                return new Promise<void>((resolve) => {
                    const sessionArgs = ['--session', s];
                    let rawWs = '';
                    let rawPanes = '';
                    let rawAgents = '';
                    let pending = 2;
                    const checkDone = async () => {
                        pending--;
                        if (pending === 0) {
                            const parsedPanes = parsePanes(rawPanes);
                            const parsedWs = parseWorkspaces(rawWs, parsedPanes, os.homedir());
                            const parsedAg = parseAgents(rawAgents, parsedWs);
                            const worktrees = await getWorktreesForCwds(parsedAg.map(a => a.workspaceCwd));
                            parsedAg.forEach(a => {
                                const displayInfo = formatAgentDisplay(a, worktrees);
                                agentItems.push({
                                    label: `[${s}] ${displayInfo.label}`,
                                    description: displayInfo.description,
                                    detail: a.workspaceCwd ? l10n.t('Path: {0}', a.workspaceCwd) : undefined,
                                    targetId: a.id,
                                    sessionName: s,
                                    isAgent: true,
                                    displayLabel: displayInfo.displayLabel,
                                    workspaceId: a.workspaceId
                                });
                            });
                            resolve();
                        }
                    };
                    execHerdr([...sessionArgs, 'pane', 'list'], { skipAutoStart: true }, (err, out) => {
                        if (!err && out) rawPanes = out;
                        execHerdr([...sessionArgs, 'workspace', 'list'], { skipAutoStart: true }, (wErr, wOut) => {
                            if (!wErr && wOut) rawWs = wOut;
                            checkDone();
                        });
                    });
                    execHerdr([...sessionArgs, 'agent', 'list'], { skipAutoStart: true }, (err, out) => {
                        if (!err && out) rawAgents = out;
                        checkDone();
                    });
                });
            }));
        }

        if (agentItems.length === 0) {
            const launchNew = l10n.t('Launch New Agent...');
            const res = await vscode.window.showInformationMessage(l10n.t('No active Herdr agents found.'), launchNew);
            if (res === launchNew) {
                vscode.commands.executeCommand('herdr-collie.launchWorktreeAgent');
            }
            return;
        }

        const selected = await vscode.window.showQuickPick(agentItems, {
            placeHolder: l10n.t('Select Herdr Agent to Attach / Focus'),
            title: l10n.t('Select Herdr Agent to Attach / Focus')
        });

        if (!selected) return;
        await ctx.openOrAttachTerminal(
            selected.targetId,
            true,
            selected.displayLabel || selected.targetId,
            selected.sessionName || sessionName,
            selected.workspaceId
        );
    });

    const selectWorkspaceDisposable = vscode.commands.registerCommand('herdr-collie.selectWorkspace', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const sessionName = ctx.getActiveSidebarSession();
        const socketClient = ctx.getSocketClient();
        const currentFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        let wsItems: TargetQuickPickItem[] = [];

        if (socketClient.isConnected) {
            const snapshot = await socketClient.getSnapshot();
            if (snapshot) {
                const parsedWs = partitionWorkspacesByFavorite(
                    parseSnapshotWorkspaces(snapshot, os.homedir()),
                    ws => Boolean(ctx.workspaceFavorites?.isFavorite(sessionName, ws.id))
                );
                const parsedAg = parseSnapshotAgents(snapshot, parsedWs);
                const worktrees = await getWorktreesForCwds(parsedWs.map(w => w.cwd));
                wsItems = parsedWs.map(ws => {
                    const isFav = Boolean(ctx.workspaceFavorites?.isFavorite(sessionName, ws.id));
                    const displayInfo = formatWorkspaceDisplay(ws, worktrees, parsedAg, currentFolder, isFav);
                    const iconId = isFav ? 'star-full' : displayInfo.iconId;
                    return {
                        label: `$(${iconId}) ${displayInfo.label}`,
                        description: displayInfo.description,
                        detail: displayInfo.tooltip.split('\n')[0],
                        targetId: ws.id,
                        sessionName,
                        displayLabel: ws.label
                    };
                });
            }
        }

        if (wsItems.length === 0 && !socketClient.isConnected) {
            const sessions = await fetchRunningSessions();
            await Promise.all(sessions.map(sName => {
                return new Promise<void>((resolve) => {
                    const sessionArgs = ['--session', sName];
                    let pending = 3;
                    let rawWs = '';
                    let rawPanes = '';
                    let rawAgents = '';
                    const checkDone = async () => {
                        pending--;
                        if (pending === 0) {
                            const parsedPanes = parsePanes(rawPanes);
                            const parsedWs = partitionWorkspacesByFavorite(
                                parseWorkspaces(rawWs, parsedPanes, os.homedir()),
                                ws => Boolean(ctx.workspaceFavorites?.isFavorite(sName, ws.id))
                            );
                            const parsedAg = parseAgents(rawAgents, parsedWs);
                            const worktrees = await getWorktreesForCwds(parsedWs.map(w => w.cwd));
                            parsedWs.forEach(ws => {
                                const isFav = Boolean(ctx.workspaceFavorites?.isFavorite(sName, ws.id));
                                const displayInfo = formatWorkspaceDisplay(ws, worktrees, parsedAg, currentFolder, isFav);
                                const iconId = isFav ? 'star-full' : displayInfo.iconId;
                                wsItems.push({
                                    label: `[${sName}] $(${iconId}) ${displayInfo.label}`,
                                    description: displayInfo.description,
                                    detail: displayInfo.tooltip.split('\n')[0],
                                    targetId: ws.id,
                                    sessionName: sName,
                                    displayLabel: ws.label
                                });
                            });
                            resolve();
                        }
                    };
                    execHerdr([...sessionArgs, 'workspace', 'list'], { skipAutoStart: true }, (err, out) => {
                        if (!err && out) rawWs = out;
                        checkDone();
                    });
                    execHerdr([...sessionArgs, 'pane', 'list'], { skipAutoStart: true }, (err, out) => {
                        if (!err && out) rawPanes = out;
                        checkDone();
                    });
                    execHerdr([...sessionArgs, 'agent', 'list'], { skipAutoStart: true }, (err, out) => {
                        if (!err && out) rawAgents = out;
                        checkDone();
                    });
                });
            }));

            // Partition across all sessions after Promise.all completes so favorites always appear first
            wsItems = partitionWorkspacesByFavorite(
                wsItems,
                item => Boolean(item.sessionName && ctx.workspaceFavorites?.isFavorite(item.sessionName, item.targetId))
            );
        }

        if (wsItems.length === 0) {
            const createNew = l10n.t('Create New Workspace...');
            const res = await vscode.window.showInformationMessage(l10n.t('No Herdr workspaces found.'), createNew);
            if (res === createNew) {
                vscode.commands.executeCommand('herdr-collie.createWorkspace');
            }
            return;
        }

        const selected = await vscode.window.showQuickPick(wsItems, {
            placeHolder: l10n.t('Select Herdr Workspace to Focus'),
            title: l10n.t('Select Herdr Workspace to Focus')
        });

        if (!selected) return;
        await ctx.openOrAttachTerminal(selected.targetId, false, selected.displayLabel || selected.targetId, selected.sessionName || sessionName);
    });

    const toggleAgentSortDisposable = vscode.commands.registerCommand('herdr-collie.toggleAgentSort', () => {
        const newOrder = ctx.agentProvider.toggleSortOrder();
        ctx.updateTreeViewDescriptions();
        const orderLabel = newOrder === 'priority' ? l10n.t('Priority') : l10n.t('Grouped');
        vscode.window.setStatusBarMessage(l10n.t('Agent Sort: {0}', orderLabel), 3000);
    });

    type FilterableProvider = {
        getFilterQuery(): string;
        setFilterQuery(query: string): void;
        clearFilter(): void;
    };

    const filterSessionStates = new WeakMap<FilterableProvider, {
        revision: number;
        activeInputBox?: vscode.InputBox;
        suppressRevert: boolean;
    }>();

    const getFilterSessionState = (provider: FilterableProvider) => {
        let state = filterSessionStates.get(provider);
        if (!state) {
            state = { revision: 0, suppressRevert: false };
            filterSessionStates.set(provider, state);
        }
        return state;
    };

    const syncFilterUi = (): void => {
        if (ctx.syncFilterContext) {
            ctx.syncFilterContext();
        } else {
            void Promise.resolve(
                vscode.commands.executeCommand('setContext', 'herdr-collie.workspaceFilterActive', Boolean(ctx.workspaceProvider?.hasActiveFilter()))
            ).catch(() => {});
            void Promise.resolve(
                vscode.commands.executeCommand('setContext', 'herdr-collie.agentFilterActive', Boolean(ctx.agentProvider?.hasActiveFilter()))
            ).catch(() => {});
        }
        ctx.updateTreeViewDescriptions();
    };

    const clearProviderFilter = (provider: FilterableProvider | undefined): void => {
        if (!provider) return;
        const state = getFilterSessionState(provider);
        state.revision++;
        state.suppressRevert = true;
        if (state.activeInputBox) {
            const box = state.activeInputBox;
            state.activeInputBox = undefined;
            box.hide();
        }
        provider.clearFilter();
        syncFilterUi();
    };

    const applyProviderFilter = async (
        provider: FilterableProvider | undefined,
        options: { title: string; prompt: string; placeholder: string },
        queryArg?: unknown
    ): Promise<void> => {
        if (!provider) return;
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;

        const state = getFilterSessionState(provider);

        if (typeof queryArg === 'string') {
            state.revision++;
            state.suppressRevert = true;
            if (state.activeInputBox) {
                const box = state.activeInputBox;
                state.activeInputBox = undefined;
                box.hide();
            }
            provider.setFilterQuery(queryArg);
            syncFilterUi();
            return;
        }

        if (state.activeInputBox) {
            state.suppressRevert = true;
            const previousBox = state.activeInputBox;
            state.activeInputBox = undefined;
            previousBox.hide();
        }

        const previousQuery = provider.getFilterQuery();

        if (typeof vscode.window.createInputBox === 'function') {
            const sessionRevision = ++state.revision;
            state.suppressRevert = false;
            await new Promise<void>((resolve) => {
                const inputBox = vscode.window.createInputBox();
                state.activeInputBox = inputBox;
                inputBox.title = options.title;
                inputBox.prompt = options.prompt;
                inputBox.placeholder = options.placeholder;
                inputBox.value = previousQuery;
                inputBox.ignoreFocusOut = true;

                let accepted = false;
                let resolved = false;
                const finish = () => {
                    if (resolved) return;
                    resolved = true;
                    resolve();
                };

                const changeSub = inputBox.onDidChangeValue((value) => {
                    if (state.revision !== sessionRevision) return;
                    provider.setFilterQuery(value);
                    syncFilterUi();
                });

                const acceptSub = inputBox.onDidAccept(() => {
                    accepted = true;
                    if (state.revision === sessionRevision) {
                        provider.setFilterQuery(inputBox.value);
                        syncFilterUi();
                    }
                    inputBox.hide();
                });

                const hideSub = inputBox.onDidHide(() => {
                    if (state.activeInputBox === inputBox) {
                        state.activeInputBox = undefined;
                    }
                    if (!accepted && !state.suppressRevert && state.revision === sessionRevision) {
                        provider.setFilterQuery(previousQuery);
                        syncFilterUi();
                    }
                    changeSub.dispose();
                    acceptSub.dispose();
                    hideSub.dispose();
                    inputBox.dispose();
                    finish();
                });

                inputBox.show();
            });
            return;
        }

        const sessionRevision = ++state.revision;
        const input = await vscode.window.showInputBox({
            title: options.title,
            prompt: options.prompt,
            placeHolder: options.placeholder,
            value: previousQuery,
            ignoreFocusOut: true
        });
        if (input === undefined || state.revision !== sessionRevision) return;
        provider.setFilterQuery(input);
        syncFilterUi();
    };

    const filterWorkspacesDisposable = vscode.commands.registerCommand('herdr-collie.filterWorkspaces', async (queryArg?: string) => {
        await applyProviderFilter(
            ctx.workspaceProvider,
            {
                title: l10n.t('Filter Workspaces'),
                prompt: l10n.t('Filter workspaces by name, branch, or path (leave empty to clear)'),
                placeholder: l10n.t('e.g. backend, feat/auth')
            },
            queryArg
        );
    });

    const clearWorkspaceFilterDisposable = vscode.commands.registerCommand('herdr-collie.clearWorkspaceFilter', () => {
        clearProviderFilter(ctx.workspaceProvider);
    });

    const filterAgentsDisposable = vscode.commands.registerCommand('herdr-collie.filterAgents', async (queryArg?: string) => {
        await applyProviderFilter(
            ctx.agentProvider,
            {
                title: l10n.t('Filter Agents'),
                prompt: l10n.t('Filter agents by name, workspace, branch, or status (leave empty to clear)'),
                placeholder: l10n.t('e.g. claude, backend, blocked')
            },
            queryArg
        );
    });

    const clearAgentFilterDisposable = vscode.commands.registerCommand('herdr-collie.clearAgentFilter', () => {
        clearProviderFilter(ctx.agentProvider);
    });

    // Internal command invoked only from TreeItem.command; intentionally omitted from package.json contributes.commands.
    const switchSessionDirectDisposable = vscode.commands.registerCommand('herdr-collie.switchSessionDirect', async (targetSession: string) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        if (targetSession) {
            const validationError = validateSessionName(targetSession);
            if (validationError) {
                vscode.window.showWarningMessage(l10n.t('Invalid session name: {0}', validationError));
                return;
            }
            await ctx.switchToSession(targetSession.trim());
        }
    });

    const createSessionDisposable = vscode.commands.registerCommand('herdr-collie.createSession', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const input = await vscode.window.showInputBox({
            prompt: l10n.t('Enter name for new Herdr session'),
            placeHolder: l10n.t('e.g. feature-dev, debug-session'),
            validateInput: validateSessionName
        });
        if (!input || !input.trim()) return;
        await ctx.switchToSession(input.trim());
    });

    const refreshSessionsDisposable = vscode.commands.registerCommand('herdr-collie.refreshSessions', () => {
        ctx.sessionProvider.refresh();
    });

    const switchSessionDisposable = vscode.commands.registerCommand('herdr-collie.switchSession', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const activeSidebarSession = ctx.getActiveSidebarSession();
        const sessions = await fetchActiveSessions();
        const items: SessionQuickPickItem[] = sessions.map(name => ({
            label: name === activeSidebarSession ? `$(check) ${name}` : `$(server) ${name}`,
            description: name === activeSidebarSession ? l10n.t('Current session') : '',
            detail: name === 'default' ? l10n.t('Herdr default persistent session') : l10n.t('Herdr session: {0}', name),
            sessionName: name,
            buttons: name !== 'default' ? [{
                iconPath: new vscode.ThemeIcon('trash'),
                tooltip: l10n.t('Stop and delete session "{0}"', name)
            }] : []
        }));

        items.push({
            label: '$(plus) ' + l10n.t('Switch to custom session...'),
            description: l10n.t('Enter a custom session name'),
            detail: '',
            isCustom: true
        });

        const qp = vscode.window.createQuickPick<SessionQuickPickItem>();
        qp.items = items;
        qp.placeholder = l10n.t('Current session: {0}. Select session to switch sidebar view:', activeSidebarSession);
        qp.title = l10n.t('Switch Herdr Session');

        qp.onDidTriggerItemButton(async (e) => {
            qp.hide();
            if (e.item.sessionName) {
                await ctx.performDeleteSession(e.item.sessionName);
            }
        });

        qp.onDidAccept(async () => {
            const selected = qp.selectedItems[0];
            qp.hide();
            if (!selected) return;

            if (selected.isCustom) {
                const input = await vscode.window.showInputBox({
                    prompt: l10n.t('Enter Herdr session name to switch to'),
                    placeHolder: l10n.t('e.g. default, project-x, session-2'),
                    validateInput: validateSessionName
                });
                if (!input || !input.trim()) return;
                await ctx.switchToSession(input.trim());
            } else if (selected.sessionName) {
                await ctx.switchToSession(selected.sessionName);
            }
        });

        qp.onDidHide(() => {
            qp.dispose();
        });

        qp.show();
    });

    const deleteSessionDisposable = vscode.commands.registerCommand('herdr-collie.deleteSession', async (arg?: string | { sessionName?: string }) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        let sessionToDelete: string | undefined;
        if (typeof arg === 'string') {
            sessionToDelete = arg;
        } else if (arg && typeof arg.sessionName === 'string') {
            sessionToDelete = arg.sessionName;
        }
        if (!sessionToDelete) {
            const sessions = (await fetchActiveSessions()).filter(s => s !== 'default');
            if (sessions.length === 0) {
                vscode.window.showInformationMessage(l10n.t('No custom sessions available to delete.'));
                return;
            }
            const selected = await vscode.window.showQuickPick(sessions, {
                placeHolder: l10n.t('Select Herdr Session to delete'),
                title: l10n.t('Delete Session')
            });
            if (!selected) return;
            sessionToDelete = selected;
        }

        await ctx.performDeleteSession(sessionToDelete);
    });

    const refreshDisposable = vscode.commands.registerCommand('herdr-collie.refreshWorkspaces', () => {
        ctx.refreshAllProviders();
    });

    const validateWorkspaceLabel = (val: string): string | null => {
        if (val && val.trim().startsWith('-')) {
            return l10n.t('Workspace label cannot start with a hyphen (-)');
        }
        return null;
    };

    const createWorkspaceDisposable = vscode.commands.registerCommand('herdr-collie.createWorkspace', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const label = await vscode.window.showInputBox({
            prompt: l10n.t('Enter label / name for the new workspace'),
            placeHolder: l10n.t('e.g. backend, frontend, docs'),
            validateInput: validateWorkspaceLabel
        });

        if (label === undefined) return;
        const trimmedLabel = label.trim();
        if (trimmedLabel.startsWith('-')) {
            vscode.window.showWarningMessage(l10n.t('Workspace label cannot start with a hyphen (-)'));
            return;
        }

        const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        const createArgs = ['--session', ctx.getActiveSidebarSession(), 'workspace', 'create', '--cwd', cwd];
        if (trimmedLabel) {
            createArgs.push('--label', trimmedLabel);
        }

        await new Promise<void>((resolve) => {
            execHerdr(createArgs, (error) => {
                if (error) {
                    vscode.window.showErrorMessage(l10n.t('Failed to create workspace: {0}', error.message));
                    resolve();
                    return;
                }
                ctx.refreshAllProviders();
                resolve();
            });
        });
    });

    const renameWorkspaceDisposable = vscode.commands.registerCommand('herdr-collie.renameWorkspace', async (item: HerdrWorkspaceTreeItem) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        if (!item) return;
        const targetId = item.rawId || (item.id ? item.id.split(':')[0] : '');
        if (!isSafeCliTargetId(targetId)) return;

        const sessionName = ctx.getActiveSidebarSession();
        const currentLabel = item.label.replace('★ ', '').replace(/\(\d+ panes\)/, '').trim();

        const newLabel = await vscode.window.showInputBox({
            prompt: l10n.t('Enter new label for workspace "{0}"', item.label || targetId),
            value: currentLabel,
            validateInput: validateWorkspaceLabel
        });

        const trimmedLabel = newLabel?.trim();
        if (!trimmedLabel || trimmedLabel.startsWith('-')) return;

        await new Promise<void>((resolve) => {
            execHerdr(['--session', sessionName, 'workspace', 'rename', targetId, trimmedLabel], (error) => {
                if (error) {
                    vscode.window.showErrorMessage(l10n.t('Failed to rename workspace: {0}', error.message));
                    resolve();
                    return;
                }
                ctx.refreshAllProviders();
                resolve();
            });
        });
    });

    const closeWorkspaceDisposable = vscode.commands.registerCommand('herdr-collie.closeWorkspace', async (item: HerdrWorkspaceTreeItem) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        if (!item) return;
        const targetId = item.rawId || (item.id ? item.id.split(':')[0] : '');
        if (!isSafeCliTargetId(targetId)) return;
        const sessionName = ctx.getActiveSidebarSession();
        const closeBtn = l10n.t('Close Workspace');
        const confirm = await vscode.window.showWarningMessage(
            l10n.t('Are you sure you want to close workspace "{0}"? All running panes inside it will be terminated.', item.label || targetId),
            { modal: true },
            closeBtn
        );

        if (confirm !== closeBtn) return;

        await new Promise<void>((resolve) => {
            execHerdr(['--session', sessionName, 'workspace', 'close', targetId], { skipAutoStart: true }, async (error) => {
                try {
                    if (error) {
                        vscode.window.showErrorMessage(l10n.t('Failed to close workspace: {0}', error.message));
                        return;
                    }
                    await ctx.workspaceFavorites?.removeWorkspace(sessionName, targetId);
                    ctx.refreshAllProviders();
                } finally {
                    resolve();
                }
            });
        });
    });

    const applyWorkspaceFavoriteState = async (
        itemOrId: HerdrWorkspaceTreeItem | { targetId?: string; label?: string } | string | undefined,
        desiredState: boolean | 'toggle'
    ): Promise<void> => {
        const favoritesStore = ctx.workspaceFavorites;
        if (!favoritesStore || hasRejectedWorkspaceContextValue(itemOrId)) {
            return;
        }
        const sessionName = ctx.getActiveSidebarSession();
        let targetId = extractWorkspaceTargetId(itemOrId);
        let displayName = targetId ? extractWorkspaceDisplayName(itemOrId, targetId) : '';

        if (!targetId && desiredState === 'toggle') {
            type FavoritePickItem = vscode.QuickPickItem & { workspaceId: string; displayName: string };
            let candidates: Array<{ id: string; label: string; description?: string; cwd?: string }> =
                (ctx.workspaceProvider?.getCurrentItems() || []).map(ws => ({
                    id: ws.rawId || (ws.id ? ws.id.split(':')[0] : ''),
                    label: String(ws.label || ws.rawId || ''),
                    description: typeof ws.description === 'string' ? ws.description : undefined,
                    cwd: ws.cwd
                })).filter(c => Boolean(c.id));

            if (candidates.length === 0 && isWorkspaceTrusted(vscode)) {
                const socketClient = ctx.getSocketClient();
                if (socketClient?.isConnected) {
                    const snapshot = await socketClient.getSnapshot().catch(() => null);
                    if (sessionName !== ctx.getActiveSidebarSession()) {
                        return;
                    }
                    if (snapshot) {
                        candidates = parseSnapshotWorkspaces(snapshot, os.homedir()).map(ws => ({
                            id: ws.id,
                            label: ws.label,
                            description: ws.cwd || `ID: ${ws.id}`,
                            cwd: ws.cwd
                        }));
                    }
                }
            }

            if (candidates.length === 0) {
                vscode.window.showInformationMessage(l10n.t('No Herdr workspaces found.'));
                return;
            }

            const orderedCandidates = partitionWorkspacesByFavorite(
                candidates,
                c => favoritesStore.isFavorite(sessionName, c.id)
            );
            const picks: FavoritePickItem[] = orderedCandidates.map(c => {
                const isFav = favoritesStore.isFavorite(sessionName, c.id);
                return {
                    label: `${isFav ? '$(star-full)' : '$(star-empty)'} ${c.label}`,
                    description: isFav
                        ? (c.description ? `${l10n.t('Favorite')} • ${c.description}` : l10n.t('Favorite'))
                        : c.description,
                    detail: c.cwd,
                    workspaceId: c.id,
                    displayName: c.label
                };
            });

            const picked = await vscode.window.showQuickPick(picks, {
                title: l10n.t('Toggle Favorite Workspace'),
                placeHolder: l10n.t('Select a workspace to star or unstar')
            });
            if (!picked || sessionName !== ctx.getActiveSidebarSession()) {
                return;
            }
            targetId = picked.workspaceId;
            displayName = picked.displayName;
        }

        if (!targetId) {
            return;
        }

        const nextFavorite = desiredState === 'toggle'
            ? !favoritesStore.isFavorite(sessionName, targetId)
            : desiredState;
        const changed = await favoritesStore.setFavorite(sessionName, targetId, nextFavorite);
        if (!changed) {
            return;
        }

        ctx.workspaceProvider?.refresh({ maxAgeMs: 2000 });
        ctx.agentProvider?.refresh({ maxAgeMs: 2000 });

        if (typeof vscode.window.setStatusBarMessage === 'function') {
            const labelText = displayName || targetId;
            vscode.window.setStatusBarMessage(
                nextFavorite
                    ? l10n.t('Added "{0}" to favorites', labelText)
                    : l10n.t('Removed "{0}" from favorites', labelText),
                3000
            );
        }
    };

    const favoriteWorkspaceDisposable = vscode.commands.registerCommand(
        'herdr-collie.favoriteWorkspace',
        async (item?: HerdrWorkspaceTreeItem | { targetId?: string; label?: string } | string) => {
            await applyWorkspaceFavoriteState(item, true);
        }
    );

    const unfavoriteWorkspaceDisposable = vscode.commands.registerCommand(
        'herdr-collie.unfavoriteWorkspace',
        async (item?: HerdrWorkspaceTreeItem | { targetId?: string; label?: string } | string) => {
            await applyWorkspaceFavoriteState(item, false);
        }
    );

    const toggleFavoriteWorkspaceDisposable = vscode.commands.registerCommand(
        'herdr-collie.toggleFavoriteWorkspace',
        async (item?: HerdrWorkspaceTreeItem | { targetId?: string; label?: string } | string) => {
            await applyWorkspaceFavoriteState(item, 'toggle');
        }
    );

    const openWorkspaceInNewWindowDisposable = vscode.commands.registerCommand('herdr-collie.openWorkspaceInNewWindow', async (item?: HerdrWorkspaceTreeItem) => {
        let targetPath = item?.cwd;
        let targetLabel = item?.label || '';
        const socketClient = ctx.getSocketClient();

        if (!targetPath) {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            const currentFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            let candidates: { label: string; description: string; detail: string; cwd: string }[] = [];

            if (socketClient.isConnected) {
                const snapshot = await socketClient.getSnapshot();
                if (snapshot) {
                    const sessionName = ctx.getActiveSidebarSession();
                    const parsedWs = partitionWorkspacesByFavorite(
                        parseSnapshotWorkspaces(snapshot, os.homedir()),
                        ws => Boolean(ctx.workspaceFavorites?.isFavorite(sessionName, ws.id))
                    );
                    const parsedAg = parseSnapshotAgents(snapshot, parsedWs);
                    const worktrees = await getWorktreesForCwds(parsedWs.map(w => w.cwd));
                    for (const ws of parsedWs) {
                        if (!ws.cwd) continue;
                        const isFav = Boolean(ctx.workspaceFavorites?.isFavorite(sessionName, ws.id));
                        const displayInfo = formatWorkspaceDisplay(ws, worktrees, parsedAg, currentFolder, isFav);
                        const iconId = isFav ? 'star-full' : displayInfo.iconId;
                        candidates.push({
                            label: `$(${iconId}) ${displayInfo.label}`,
                            description: displayInfo.description,
                            detail: ws.cwd,
                            cwd: ws.cwd
                        });
                    }
                }
            }

            if (candidates.length === 0) {
                const workspaceFolders = vscode.workspace.workspaceFolders;
                if (workspaceFolders && workspaceFolders.length > 0) {
                    const repoRoot = await getRepoRoot(workspaceFolders[0].uri.fsPath);
                    if (repoRoot) {
                        const worktrees = await listGitWorktrees(repoRoot);
                        candidates = worktrees.map(wt => ({
                            label: `$(git-branch) ${wt.branch || path.basename(wt.worktree)}`,
                            description: wt.isMain ? l10n.t('(current branch)') : '',
                            detail: wt.worktree,
                            cwd: wt.worktree
                        }));
                    }
                }
            }

            if (candidates.length === 0) {
                vscode.window.showInformationMessage(l10n.t('No Herdr workspaces found.'));
                return;
            }

            const selected = await vscode.window.showQuickPick(candidates, {
                title: l10n.t('Open Workspace in New Window'),
                placeHolder: l10n.t('Select Herdr Workspace or Worktree to open in a new VS Code window')
            });
            if (!selected) return;
            targetPath = selected.cwd;
            targetLabel = selected.label;
        }

        const opened = await openWorkspaceFolderInWindow(targetPath, true);
        if (!opened) {
            vscode.window.showWarningMessage(
                l10n.t('Workspace directory path is not available or does not exist: {0}', targetPath || targetLabel || 'Unknown')
            );
        }
    });

    const focusTabDisposable = vscode.commands.registerCommand('herdr-collie.focusTab', async (tabId?: string, workspaceId?: string, sessionArg?: string) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        if (!tabId) return;
        const targetSession = sessionArg || ctx.getActiveSidebarSession();
        const wsId = workspaceId || (tabId.includes(':') ? tabId.split(':')[0] : '');
        await ctx.openOrAttachTerminal(wsId, false, l10n.t('Tab {0}', tabId), targetSession, undefined, tabId);
    });

    const createTabDisposable = vscode.commands.registerCommand('herdr-collie.createTab', async (item?: HerdrWorkspaceTreeItem) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const workspaceId = item?.rawId;
        if (workspaceId && !isSafeCliTargetId(workspaceId)) return;
        const sessionName = ctx.getActiveSidebarSession();
        const args = ['--session', sessionName, 'tab', 'create'];
        if (workspaceId) {
            args.push('--workspace', workspaceId);
        }
        await new Promise<void>((resolve) => {
            execHerdr(args, (err) => {
                if (err) {
                    vscode.window.showErrorMessage(l10n.t('Failed to create tab: {0}', err.message));
                    resolve();
                    return;
                }
                ctx.refreshAllProviders();
                vscode.window.showInformationMessage(l10n.t('Tab created successfully.'));
                resolve();
            });
        });
    });

    const closeTabDisposable = vscode.commands.registerCommand('herdr-collie.closeTab', async (item?: HerdrTabTreeItem) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        if (!item || !isSafeCliTargetId(item.tabId)) return;
        const sessionName = ctx.getActiveSidebarSession();
        const closeBtn = l10n.t('Close Tab');
        const confirm = await vscode.window.showWarningMessage(
            l10n.t('Are you sure you want to close tab "{0}"?', item.label || item.tabId),
            { modal: true },
            closeBtn
        );
        if (confirm !== closeBtn) return;

        await new Promise<void>((resolve) => {
            execHerdr(['--session', sessionName, 'tab', 'close', item.tabId], { skipAutoStart: true }, (err) => {
                if (err) {
                    vscode.window.showErrorMessage(l10n.t('Failed to close tab: {0}', err.message));
                    resolve();
                    return;
                }
                ctx.refreshAllProviders();
                resolve();
            });
        });
    });

    const peekAgentOutputDisposable = vscode.commands.registerCommand('herdr-collie.peekAgentOutput', async (item?: HerdrWorkspaceTreeItem | TargetQuickPickItem | string) => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const targetSession = ctx.getActiveSidebarSession();
        const socketClient = ctx.getSocketClient();
        let targetAgent = extractAgentTargetId(item);

        if (!targetAgent) {
            let candidates: ParsedAgent[] = [];
            const snapshot = socketClient.isConnected
                ? await socketClient.getSnapshot().catch(() => null)
                : null;
            if (snapshot) {
                const parsedWs = parseSnapshotWorkspaces(snapshot, os.homedir());
                const parsed = parseSnapshotAgents(snapshot, parsedWs);
                candidates = typeof ctx.agentHUD?.enrichAgentsWithStateMetadata === 'function'
                    ? ctx.agentHUD.enrichAgentsWithStateMetadata(parsed)
                    : parsed;
            } else if (typeof ctx.agentHUD?.getLatestEnrichedAgents === 'function') {
                candidates = ctx.agentHUD.getLatestEnrichedAgents();
            }

            if (candidates.length > 0) {
                const picked = await vscode.window.showQuickPick(
                    candidates.map(a => {
                        const displayInfo = formatAgentDisplay(a);
                        return {
                            label: displayInfo.label,
                            description: displayInfo.description,
                            detail: a.id,
                            agentId: a.id
                        };
                    }),
                    {
                        title: l10n.t('Peek Agent Output'),
                        placeHolder: l10n.t('Select agent to peek output:')
                    }
                );
                if (!picked) return;
                targetAgent = picked.agentId;
            }
        }

        if (!targetAgent || !isSafePeekTargetId(targetAgent)) {
            vscode.window.showInformationMessage(l10n.t('No active agent selected to inspect.'));
            return;
        }
        const safeTargetAgent = targetAgent.trim();
        const peekProvider = getPeekProvider(true);
        if (!peekProvider) {
            return;
        }

        const opened = await peekProvider.openPeek(safeTargetAgent, targetSession);
        if (opened && targetSession === ctx.getActiveSidebarSession()) {
            ctx.agentHUD?.acknowledgeAgent?.(safeTargetAgent);
            ctx.refreshAllProviders({ includeHUDs: true, includeSessions: false });
        }
    });

    const refreshPeekOutputDisposable = vscode.commands.registerCommand(
        'herdr-collie.refreshPeekOutput',
        async (uriArg?: vscode.Uri | string) => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            const target = resolvePeekTarget(uriArg);
            if (!target) return;

            const peekProvider = getPeekProvider(false);
            if (!peekProvider) return;
            await peekProvider.refreshPeek(target.uri);
        }
    );

    const changePeekLinesDisposable = vscode.commands.registerCommand(
        'herdr-collie.changePeekLines',
        async (uriArg?: vscode.Uri | string, explicitLines?: unknown) => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            const target = resolvePeekTarget(uriArg);
            if (!target) return;

            const peekProvider = getPeekProvider(false);
            if (!peekProvider) return;

            if (isValidPeekLineCount(explicitLines)) {
                await peekProvider.setPeekLines(target.uri, explicitLines);
                return;
            }

            const currentLines = peekProvider.getCachedState(target.uri)?.lines ?? 50;
            const picks = PEEK_LINE_COUNTS.map((lineCount) => ({
                label: lineCount === currentLines
                    ? `$(check) ${l10n.t('{0} lines', lineCount)}`
                    : `$(list-flat) ${l10n.t('{0} lines', lineCount)}`,
                description: lineCount === currentLines ? l10n.t('Current') : undefined,
                lines: lineCount
            }));

            const picked = await vscode.window.showQuickPick(picks, {
                title: l10n.t('Peek Output Lines'),
                placeHolder: l10n.t('Select number of output lines to display (current: {0})', currentLines)
            });
            if (!picked) return;
            await peekProvider.setPeekLines(target.uri, picked.lines);
        }
    );

    const replyFromPeekDisposable = vscode.commands.registerCommand(
        'herdr-collie.replyFromPeek',
        async (uriArg?: vscode.Uri | string) => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            const target = resolvePeekTarget(uriArg);
            if (!target) return;

            const agent = resolvePeekAgentSnapshot(target.sessionName, target.agentId, target.uri);
            const agentName = agent?.name || target.agentId;
            const isBlocked = Boolean(agent && isAgentBlocked(agent));

            const input = await vscode.window.showInputBox({
                title: isBlocked
                    ? l10n.t('Reply to Agent: {0}', agentName)
                    : l10n.t('Prompt Agent: {0}', agentName),
                prompt: isBlocked
                    ? l10n.t('Enter reply to send to the agent')
                    : l10n.t('Enter instructions for the agent'),
                placeHolder: l10n.t('e.g. yes, proceed with tests')
            });
            const trimmedInput = input?.trim();
            if (!trimmedInput) return;

            let sent = false;
            if (isBlocked) {
                if (typeof ctx.agentHUD?.sendReplyInputToAgent === 'function') {
                    sent = await ctx.agentHUD.sendReplyInputToAgent(target.agentId, trimmedInput, ['enter'], target.sessionName);
                }
            } else if (typeof ctx.agentHUD?.sendPromptToAgentPublic === 'function') {
                sent = await ctx.agentHUD.sendPromptToAgentPublic(
                    target.agentId,
                    trimmedInput,
                    agent?.workspaceCwd,
                    target.sessionName
                );
            }

            if (!sent) {
                vscode.window.showErrorMessage(l10n.t("Failed to send reply to '{0}'.", agentName));
                return;
            }

            vscode.window.showInformationMessage(
                isBlocked
                    ? l10n.t("Sent reply to '{0}'", agentName)
                    : l10n.t("Prompt sent to '{0}'", agentName)
            );
            getPeekProvider(false)?.scheduleDeferredRefresh(target.uri, 400);
        }
    );

    const approveFromPeekDisposable = vscode.commands.registerCommand(
        'herdr-collie.approveFromPeek',
        async (uriArg?: vscode.Uri | string) => {
            await handlePeekKeyAction(uriArg, ['y', 'enter'], true);
        }
    );

    const denyFromPeekDisposable = vscode.commands.registerCommand(
        'herdr-collie.denyFromPeek',
        async (uriArg?: vscode.Uri | string) => {
            await handlePeekKeyAction(uriArg, ['n', 'enter'], false);
        }
    );

    const acknowledgeFromPeekDisposable = vscode.commands.registerCommand(
        'herdr-collie.acknowledgeFromPeek',
        async (uriArg?: vscode.Uri | string) => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            const target = resolvePeekTarget(uriArg);
            if (!target) return;

            const activeSession = ctx.getActiveSidebarSession();
            if (target.sessionName !== activeSession) {
                vscode.window.showInformationMessage(
                    l10n.t(
                        'Cannot acknowledge agent from inactive session "{0}" (active session: "{1}").',
                        target.sessionName,
                        activeSession
                    )
                );
                return;
            }

            ctx.agentHUD?.acknowledgeAgent?.(target.agentId);
            if (typeof ctx.agentHUD?.getLatestEnrichedAgents === 'function') {
                getPeekProvider(false)?.syncAgentMetadata(activeSession, ctx.agentHUD.getLatestEnrichedAgents());
            }
            ctx.refreshAllProviders({ includeHUDs: false, includeSessions: false });
        }
    );

    const focusFromPeekDisposable = vscode.commands.registerCommand(
        'herdr-collie.focusFromPeek',
        async (uriArg?: vscode.Uri | string) => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            const target = resolvePeekTarget(uriArg);
            if (!target) return;

            const agent = resolvePeekAgentSnapshot(target.sessionName, target.agentId, target.uri);
            const displayLabel = formatAgentFocusLabel(agent, target.agentId);
            await ctx.openOrAttachTerminal(
                target.agentId,
                true,
                displayLabel,
                target.sessionName,
                agent?.workspaceId
            );
        }
    );

    const focusHistoryBackDisposable = vscode.commands.registerCommand(
        'herdr-collie.focusHistoryBack',
        async () => {
            await handleDirectionalFocusNavigation('back');
        }
    );

    const focusHistoryForwardDisposable = vscode.commands.registerCommand(
        'herdr-collie.focusHistoryForward',
        async () => {
            await handleDirectionalFocusNavigation('forward');
        }
    );

    const showFocusHistoryDisposable = vscode.commands.registerCommand(
        'herdr-collie.showFocusHistory',
        async () => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            const focusHistory = ctx.focusHistory;
            if (!focusHistory) {
                vscode.window.showInformationMessage(l10n.t('No focus history recorded for this session.'));
                return;
            }

            const capturedSession = ctx.getActiveSidebarSession();
            const entries = focusHistory.getEntries(capturedSession);
            const summary = focusHistory.getSummary(capturedSession);
            if (entries.length === 0) {
                syncFocusContext(capturedSession);
                vscode.window.showInformationMessage(l10n.t('No focus history recorded for this session.'));
                return;
            }

            const items: Array<vscode.QuickPickItem & { index: number; entrySnapshot: FocusHistoryEntry }> = [];
            for (let i = entries.length - 1; i >= 0; i--) {
                const entry = entries[i];
                const isCurrent = i === summary.cursor;
                const icon = isCurrent
                    ? '$(location)'
                    : (entry.isAgent ? '$(hubot)' : '$(window)');
                const kindLabel = entry.isAgent ? l10n.t('Agent') : l10n.t('Workspace');
                const descParts = [kindLabel, entry.target];
                if (entry.tabId) {
                    descParts.push(entry.tabId);
                }
                if (isCurrent) {
                    descParts.push(l10n.t('Current'));
                }
                items.push({
                    label: `${icon} ${entry.displayLabel}`,
                    description: descParts.join(' • '),
                    detail: new Date(entry.recordedAt).toLocaleTimeString(),
                    index: i,
                    entrySnapshot: { ...entry }
                });
            }

            const picked = await vscode.window.showQuickPick(items, {
                title: l10n.t('Herdr Focus History ({0})', capturedSession),
                placeHolder: l10n.t('Select a focus target to jump to')
            });
            if (!picked || capturedSession !== ctx.getActiveSidebarSession()) {
                return;
            }

            const livenessResult = await resolveSnapshotLivenessChecker(capturedSession);
            if (livenessResult === 'session_changed') {
                return;
            }

            const previousAnchor = getCurrentFocusAnchor(focusHistory, capturedSession);
            const currentEntries = focusHistory.getEntries(capturedSession);
            const targetSnap = picked.entrySnapshot;
            let reconciledIdx = currentEntries.findIndex((entry) =>
                entry.target === targetSnap.target
                && entry.isAgent === targetSnap.isAgent
                && (entry.tabId ?? '') === (targetSnap.tabId ?? '')
                && entry.recordedAt === targetSnap.recordedAt
            );
            if (reconciledIdx === -1) {
                reconciledIdx = currentEntries.findIndex((entry) =>
                    entry.target === targetSnap.target
                    && entry.isAgent === targetSnap.isAgent
                    && (entry.tabId ?? '') === (targetSnap.tabId ?? '')
                );
            }
            const targetEntry = reconciledIdx !== -1
                ? focusHistory.navigateToIndex(capturedSession, reconciledIdx, livenessResult)
                : undefined;
            await navigateAndAttach(
                capturedSession,
                targetEntry,
                l10n.t('Selected focus target is no longer active.'),
                previousAnchor
            );
        }
    );

    const showAgentHUDDisposable = vscode.commands.registerCommand('herdr-collie.showAgentHUD', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        await ctx.agentHUD.showHUDQuickPick();
    });

    const jumpToNextAttentionDisposable = vscode.commands.registerCommand('herdr-collie.jumpToNextAttention', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        const capturedSession = ctx.getActiveSidebarSession();
        const next = await ctx.agentHUD.jumpToNextAttention();
        if (capturedSession !== ctx.getActiveSidebarSession()) {
            return;
        }
        if (!next) {
            vscode.window.showInformationMessage(l10n.t('No agents currently need attention.'));
            return;
        }
        const agentName = next.agent.name && next.agent.name !== next.agent.id ? next.agent.name : 'Agent';
        const wsName = next.agent.workspaceLabel || (next.agent.workspaceId ? l10n.t('Workspace {0}', next.agent.workspaceId) : '');
        const displayLabel = wsName ? `${agentName} [${wsName}]` : agentName;
        await ctx.openOrAttachTerminal(
            next.agent.id,
            true,
            displayLabel,
            capturedSession,
            next.agent.workspaceId
        );
    });

    const acknowledgeAgentDisposable = vscode.commands.registerCommand(
        'herdr-collie.acknowledgeAgent',
        async (item?: HerdrWorkspaceTreeItem | { targetId?: string } | string) => {
            if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
            let targetId = extractAgentTargetId(item);

            if (!targetId) {
                const candidates = ctx.agentHUD.getUnacknowledgedAgents();
                if (candidates.length === 0) {
                    vscode.window.showInformationMessage(l10n.t('No unacknowledged agents found.'));
                    return;
                }
                const picked = await vscode.window.showQuickPick(
                    candidates.map(a => {
                        const displayInfo = formatAgentDisplay(a);
                        return {
                            label: displayInfo.label,
                            description: displayInfo.description,
                            detail: a.statusMessage || a.latestOutput,
                            targetId: a.id
                        };
                    }),
                    {
                        title: l10n.t('Acknowledge Agent'),
                        placeHolder: l10n.t('Select an agent to acknowledge')
                    }
                );
                if (!picked) return;
                targetId = picked.targetId;
            }

            ctx.agentHUD.acknowledgeAgent(targetId);
            ctx.refreshAllProviders({ includeHUDs: false, includeSessions: false });
        }
    );

    const acknowledgeAllAgentsDisposable = vscode.commands.registerCommand('herdr-collie.acknowledgeAllAgents', async () => {
        if (!(await ensureWorkspaceTrustedForAction(vscode))) return;
        ctx.agentHUD.acknowledgeAllAgents();
        ctx.refreshAllProviders({ includeHUDs: false, includeSessions: false });
    });

    context.subscriptions.push(
        attachWorkspaceDisposable,
        selectAgentDisposable,
        selectWorkspaceDisposable,
        toggleAgentSortDisposable,
        filterWorkspacesDisposable,
        clearWorkspaceFilterDisposable,
        filterAgentsDisposable,
        clearAgentFilterDisposable,
        switchSessionDirectDisposable,
        createSessionDisposable,
        refreshSessionsDisposable,
        switchSessionDisposable,
        deleteSessionDisposable,
        refreshDisposable,
        createWorkspaceDisposable,
        renameWorkspaceDisposable,
        closeWorkspaceDisposable,
        favoriteWorkspaceDisposable,
        unfavoriteWorkspaceDisposable,
        toggleFavoriteWorkspaceDisposable,
        openWorkspaceInNewWindowDisposable,
        focusTabDisposable,
        createTabDisposable,
        closeTabDisposable,
        peekAgentOutputDisposable,
        refreshPeekOutputDisposable,
        changePeekLinesDisposable,
        replyFromPeekDisposable,
        approveFromPeekDisposable,
        denyFromPeekDisposable,
        acknowledgeFromPeekDisposable,
        focusFromPeekDisposable,
        focusHistoryBackDisposable,
        focusHistoryForwardDisposable,
        showFocusHistoryDisposable,
        showAgentHUDDisposable,
        jumpToNextAttentionDisposable,
        acknowledgeAgentDisposable,
        acknowledgeAllAgentsDisposable
    );
}
