/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import * as l10n from '@vscode/l10n';
import cp = require('child_process');
import { mockState, mockVscode, resetMockState } from '../helpers/mockVscode';
import {
    FavoriteStorageMemento,
    WorkspaceFavoritesStore,
    sanitizeFavoriteWorkspacesMap
} from '../../workspaceFavorites';
import { HerdrTabTreeItem, HerdrWorkspaceTreeItem, WorkspaceDragAndDropController } from '../../workspaceDragAndDrop';
import { HerdrWorkspaceProvider } from '../../sidebarProviders';
import { registerSessionCommands } from '../../commands/sessionCommands';
import { CommandContext } from '../../commands/types';
import { HerdrSocketClient } from '../../socketClient';

function createDeferredMemento(initial?: Record<string, unknown>) {
    const data = new Map<string, unknown>(Object.entries(initial || {}));
    const pendingResolvers: Array<() => void> = [];
    const waiters: Array<() => void> = [];
    const memento: FavoriteStorageMemento & {
        data: Map<string, unknown>;
        updateCalls: number;
        flushNextAsync(): Promise<void>;
    } = {
        data,
        updateCalls: 0,
        get<T>(key: string, defaultValue: T): T {
            return data.has(key) ? (data.get(key) as T) : defaultValue;
        },
        update(key: string, value: unknown): Promise<void> {
            memento.updateCalls++;
            data.set(key, value);
            return new Promise<void>((resolve) => {
                pendingResolvers.push(resolve);
                const waiter = waiters.shift();
                waiter?.();
            });
        },
        async flushNextAsync(): Promise<void> {
            if (pendingResolvers.length === 0) {
                await new Promise<void>((resolve) => waiters.push(resolve));
            }
            pendingResolvers.shift()?.();
        }
    };
    return memento;
}

describe('Adversarial QA: Workspace Favorites Red-Team Suite', () => {
    let originalRegisterCommand: any;
    let registeredHandlers: Map<string, (...args: any[]) => any>;

    beforeEach(() => {
        resetMockState();
        registeredHandlers = new Map();
        originalRegisterCommand = (mockVscode.commands as any).registerCommand;
        (mockVscode.commands as any).registerCommand = (commandId: string, handler: (...args: any[]) => any) => {
            registeredHandlers.set(commandId, handler);
            return { dispose: () => registeredHandlers.delete(commandId) };
        };
    });

    afterEach(() => {
        resetMockState();
        if (originalRegisterCommand !== undefined) {
            (mockVscode.commands as any).registerCommand = originalRegisterCommand;
        } else {
            delete (mockVscode.commands as any).registerCommand;
        }
    });

    describe('1. Prototype & Serialization Boundaries (WorkspaceFavoritesStore)', () => {
        it('[Confirmed Bug] preserves __proto__ session key without prototype corruption or silent data loss on round-trip', async () => {
            const backing = new Map<string, unknown>();
            const memento: FavoriteStorageMemento = {
                get<T>(key: string, defaultValue: T): T {
                    return backing.has(key) ? (backing.get(key) as T) : defaultValue;
                },
                async update(key: string, value: unknown): Promise<void> {
                    backing.set(key, value);
                }
            };

            const store = new WorkspaceFavoritesStore(memento);
            const changed = await store.setFavorite('__proto__', 'w1', true);
            expect(changed).to.be.true;
            expect(store.isFavorite('__proto__', 'w1')).to.be.true;

            const serialized = store.toSerializableMap();
            // Assigning out['__proto__'] = ['w1'] on a plain {} mutates [[Prototype]] instead of defining an own property
            expect(Object.prototype.hasOwnProperty.call(serialized, '__proto__')).to.be.true;
            expect(Array.isArray(Object.getPrototypeOf(serialized))).to.be.false;

            const reloaded = new WorkspaceFavoritesStore(memento);
            expect(reloaded.isFavorite('__proto__', 'w1')).to.be.true;
        });

        it('[Confirmed Bug] merges whitespace-padded duplicate session keys in sanitizeFavoriteWorkspacesMap without clobbering or double-counting MAX_SESSIONS', () => {
            const raw: Record<string, unknown> = {
                vscode: ['w1', 'w2'],
                ' vscode ': ['w3']
            };
            const sanitized = sanitizeFavoriteWorkspacesMap(raw);
            expect(Array.from(sanitized.get('vscode') || [])).to.have.members(['w1', 'w2', 'w3']);

            // 100 whitespace-padded aliases of a single session must not exhaust MAX_SESSIONS and drop a distinct session
            const paddedRaw: Record<string, unknown> = {};
            for (let i = 0; i < 100; i++) {
                paddedRaw[`${' '.repeat(i)}vscode${' '.repeat(i)}`] = [`w${i}`];
            }
            paddedRaw['work'] = ['w-work'];

            const paddedSanitized = sanitizeFavoriteWorkspacesMap(paddedRaw);
            expect(paddedSanitized.has('work')).to.be.true;
            expect(paddedSanitized.get('work')?.has('w-work')).to.be.true;
        });

        it('[Resilience] handles Unicode, CJK, surrogate pairs, and zero-width characters in session/workspace IDs deterministically', async () => {
            const backing = new Map<string, unknown>();
            const memento: FavoriteStorageMemento = {
                get<T>(key: string, defaultValue: T): T {
                    return backing.has(key) ? (backing.get(key) as T) : defaultValue;
                },
                async update(key: string, value: unknown): Promise<void> {
                    backing.set(key, value);
                }
            };

            const store = new WorkspaceFavoritesStore(memento);
            const unicodeSession = 'セッション🚀';
            const unicodeWsId = 'ws-日本語-🧪';

            expect(await store.setFavorite(unicodeSession, unicodeWsId, true)).to.be.true;
            const reloaded = new WorkspaceFavoritesStore(memento);
            expect(reloaded.isFavorite(unicodeSession, unicodeWsId)).to.be.true;
            expect(reloaded.isFavorite(`  ${unicodeSession}  `, ` ${unicodeWsId} `)).to.be.true;
        });
    });

    describe('2. Concurrency & Double-Toggle Races', () => {
        it('[Confirmed Bug] returns accurate per-call state when toggleFavorite is invoked concurrently during async persistence', async () => {
            const memento = createDeferredMemento();
            const store = new WorkspaceFavoritesStore(memento);

            const p1 = store.toggleFavorite('vscode', 'w1'); // false -> true
            const p2 = store.toggleFavorite('vscode', 'w1'); // true -> false

            // Flush both queued writes in order
            await memento.flushNextAsync();
            await memento.flushNextAsync();

            const [firstResult, secondResult] = await Promise.all([p1, p2]);
            expect(firstResult).to.equal(true);
            expect(secondResult).to.equal(false);
            expect(store.isFavorite('vscode', 'w1')).to.be.false;
        });

        it('[Confirmed Bug] emits matching Added then Removed status bar messages on rapid double-toggle command invocations', async () => {
            const memento = createDeferredMemento();
            const favoritesStore = new WorkspaceFavoritesStore(memento);
            const statusMessages: string[] = [];

            const origSetStatusBarMessage = (mockVscode.window as any).setStatusBarMessage;
            (mockVscode.window as any).setStatusBarMessage = (msg: string) => {
                statusMessages.push(msg);
                return { dispose: () => {} };
            };

            const fakeContext = { subscriptions: [] } as any;
            const cmdCtx: CommandContext = {
                getActiveSidebarSession: () => 'vscode',
                getSocketClient: () => ({ isConnected: false } as any),
                refreshAllProviders: () => {},
                updateTreeViewDescriptions: () => {},
                openOrAttachTerminal: async () => {},
                sendToHerdr: async () => true,
                switchToSession: async () => {},
                performDeleteSession: async () => {},
                getActiveRepoRoot: async () => null,
                resolveMainRepoRoot: async () => null,
                loadWorktreeScorecards: async () => new Map(),
                activateWorktreeReviewTarget: async () => {},
                getAgentItems: () => [],
                sessionProvider: {} as any,
                workspaceProvider: { getCurrentItems: () => [], refresh: () => {} } as any,
                agentProvider: { refresh: () => {} } as any,
                workspaceFavorites: favoritesStore,
                agentHUD: {} as any,
                reviewController: {} as any,
                reviewChangesProvider: {} as any,
                terminalShellMonitor: {} as any,
                getConflictRadar: () => undefined
            };
            registerSessionCommands(fakeContext, cmdCtx);

            try {
                const toggleCmd = registeredHandlers.get('herdr-collie.toggleFavoriteWorkspace')!;
                const item = { rawId: 'w1', label: 'alpha' };

                const c1 = toggleCmd(item);
                const c2 = toggleCmd(item);

                await memento.flushNextAsync();
                await memento.flushNextAsync();

                await Promise.all([c1, c2]);

                expect(statusMessages).to.deep.equal([
                    'Added "alpha" to favorites',
                    'Removed "alpha" from favorites'
                ]);
            } finally {
                (mockVscode.window as any).setStatusBarMessage = origSetStatusBarMessage;
            }
        });
    });

    describe('3. Command Input Validation & Non-Workspace Target Guards', () => {
        it('[Confirmed Bug] rejects Agent TreeItems instead of starring pane IDs as ghost favorite workspaces', async () => {
            const favoritesStore = new WorkspaceFavoritesStore();
            const fakeContext = { subscriptions: [] } as any;
            const cmdCtx: CommandContext = {
                getActiveSidebarSession: () => 'vscode',
                getSocketClient: () => ({ isConnected: false } as any),
                refreshAllProviders: () => {},
                updateTreeViewDescriptions: () => {},
                openOrAttachTerminal: async () => {},
                sendToHerdr: async () => true,
                switchToSession: async () => {},
                performDeleteSession: async () => {},
                getActiveRepoRoot: async () => null,
                resolveMainRepoRoot: async () => null,
                loadWorktreeScorecards: async () => new Map(),
                activateWorktreeReviewTarget: async () => {},
                getAgentItems: () => [],
                sessionProvider: {} as any,
                workspaceProvider: { getCurrentItems: () => [], refresh: () => {} } as any,
                agentProvider: { refresh: () => {} } as any,
                workspaceFavorites: favoritesStore,
                agentHUD: {} as any,
                reviewController: {} as any,
                reviewChangesProvider: {} as any,
                terminalShellMonitor: {} as any,
                getConflictRadar: () => undefined
            };
            registerSessionCommands(fakeContext, cmdCtx);

            const agentTreeItem = new HerdrWorkspaceTreeItem(
                'claude',
                'w1:p1',
                mockVscode.TreeItemCollapsibleState.None,
                'agent',
                '/tmp/alpha',
                undefined,
                false,
                false,
                false,
                'w1'
            );

            await registeredHandlers.get('herdr-collie.favoriteWorkspace')!(agentTreeItem);
            // Must never store a pane ID ('w1:p1') in workspace favorites
            expect(favoritesStore.isFavorite('vscode', 'w1:p1')).to.be.false;
        });

        it('[Regression] rejects all non-workspace contextValues and trims whitespace-only strings so QuickPick guard is not bypassed', async () => {
            const favoritesStore = new WorkspaceFavoritesStore();
            let quickPickInvocations = 0;
            const origShowQuickPick = mockVscode.window.showQuickPick;
            (mockVscode.window as any).showQuickPick = async (items: any[]) => {
                quickPickInvocations++;
                return items[0];
            };

            const fakeContext = { subscriptions: [] } as any;
            const wsItem = new HerdrWorkspaceTreeItem('alpha', 'w1', mockVscode.TreeItemCollapsibleState.None, 'workspace', '/tmp/alpha');
            const cmdCtx: CommandContext = {
                getActiveSidebarSession: () => 'vscode',
                getSocketClient: () => ({ isConnected: false } as any),
                refreshAllProviders: () => {},
                updateTreeViewDescriptions: () => {},
                openOrAttachTerminal: async () => {},
                sendToHerdr: async () => true,
                switchToSession: async () => {},
                performDeleteSession: async () => {},
                getActiveRepoRoot: async () => null,
                resolveMainRepoRoot: async () => null,
                loadWorktreeScorecards: async () => new Map(),
                activateWorktreeReviewTarget: async () => {},
                getAgentItems: () => [],
                sessionProvider: {} as any,
                workspaceProvider: { getCurrentItems: () => [wsItem], refresh: () => {} } as any,
                agentProvider: { refresh: () => {} } as any,
                workspaceFavorites: favoritesStore,
                agentHUD: {} as any,
                reviewController: {} as any,
                reviewChangesProvider: {} as any,
                terminalShellMonitor: {} as any,
                getConflictRadar: () => undefined
            };
            registerSessionCommands(fakeContext, cmdCtx);

            try {
                const nonWorkspaceItems = [
                    new HerdrWorkspaceTreeItem('a1', 'w1:p1', mockVscode.TreeItemCollapsibleState.None, 'blockedAgent'),
                    new HerdrWorkspaceTreeItem('a2', 'w1:p2', mockVscode.TreeItemCollapsibleState.None, 'errorAgent'),
                    new HerdrWorkspaceTreeItem('a3', 'w1:p3', mockVscode.TreeItemCollapsibleState.None, 'unreadDoneAgent'),
                    new HerdrTabTreeItem('Tab 1', 't1', 'w1', true)
                ];

                for (const item of nonWorkspaceItems) {
                    await registeredHandlers.get('herdr-collie.favoriteWorkspace')!(item);
                    await registeredHandlers.get('herdr-collie.toggleFavoriteWorkspace')!(item);
                }
                expect(favoritesStore.getFavoriteIds('vscode').size).to.equal(0);
                expect(quickPickInvocations).to.equal(0);

                // Whitespace-only string must fall back to QuickPick instead of bypassing it
                await registeredHandlers.get('herdr-collie.toggleFavoriteWorkspace')!('   ');
                expect(quickPickInvocations).to.equal(1);
                expect(favoritesStore.isFavorite('vscode', 'w1')).to.be.true;
            } finally {
                (mockVscode.window as any).showQuickPick = origShowQuickPick;
            }
        });

        it('[Regression] awaits workspace favorite cleanup persistence in closeWorkspace before resolving', async () => {
            const memento = createDeferredMemento();
            const favoritesStore = new WorkspaceFavoritesStore(memento);
            const seedPromise = favoritesStore.setFavorite('vscode', 'ws-close', true);
            await memento.flushNextAsync();
            await seedPromise;

            const origExecFile = cp.execFile;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, '', '');
                return {} as any;
            };

            const fakeContext = { subscriptions: [] } as any;
            const cmdCtx: CommandContext = {
                getActiveSidebarSession: () => 'vscode',
                getSocketClient: () => ({ isConnected: false } as any),
                refreshAllProviders: () => {},
                updateTreeViewDescriptions: () => {},
                openOrAttachTerminal: async () => {},
                sendToHerdr: async () => true,
                switchToSession: async () => {},
                performDeleteSession: async () => {},
                getActiveRepoRoot: async () => null,
                resolveMainRepoRoot: async () => null,
                loadWorktreeScorecards: async () => new Map(),
                activateWorktreeReviewTarget: async () => {},
                getAgentItems: () => [],
                sessionProvider: {} as any,
                workspaceProvider: { getCurrentItems: () => [], refresh: () => {} } as any,
                agentProvider: { refresh: () => {} } as any,
                workspaceFavorites: favoritesStore,
                agentHUD: {} as any,
                reviewController: {} as any,
                reviewChangesProvider: {} as any,
                terminalShellMonitor: {} as any,
                getConflictRadar: () => undefined
            };
            registerSessionCommands(fakeContext, cmdCtx);

            try {
                mockState.warningMessageResponse = 'Close Workspace';
                let resolved = false;
                const closePromise = registeredHandlers.get('herdr-collie.closeWorkspace')!({ rawId: 'ws-close', label: 'Close Me' })
                    .then(() => { resolved = true; });

                // Wait a macrotask to confirm closeWorkspace waits on deferred memento persistence
                await new Promise(resolve => setTimeout(resolve, 10));
                expect(resolved).to.be.false;

                await memento.flushNextAsync();
                await closePromise;
                expect(resolved).to.be.true;
                expect(favoritesStore.isFavorite('vscode', 'ws-close')).to.be.false;
            } finally {
                (cp as any).execFile = origExecFile;
            }
        });
    });

    describe('4. Drag-and-Drop Duplicate Source & Stale State Resilience', () => {
        const makeTransfer = (items: HerdrWorkspaceTreeItem[]) => ({
            get: (mime: string) => mime === 'application/vnd.code.tree.herdr-collie.workspaces'
                ? { value: items }
                : undefined
        }) as any;

        it('[Confirmed Bug] deduplicates repeated source items before invoking moveWorkspaces', async () => {
            const fav1 = new HerdrWorkspaceTreeItem('Fav 1', 'w1', mockVscode.TreeItemCollapsibleState.None, 'favoriteWorkspace', undefined, undefined, false, false, false, undefined, undefined, undefined, true);
            const fav2 = new HerdrWorkspaceTreeItem('Fav 2', 'w2', mockVscode.TreeItemCollapsibleState.None, 'favoriteWorkspace', undefined, undefined, false, false, false, undefined, undefined, undefined, true);
            const reg1 = new HerdrWorkspaceTreeItem('Reg 1', 'w3', mockVscode.TreeItemCollapsibleState.None, 'workspace', undefined, undefined, false, false, false, undefined, undefined, undefined, false);

            const moveCalls: Array<{ ids: string[]; before: string | null }> = [];
            const fakeSocket = {
                isConnected: true,
                moveWorkspaces: async (ids: string[], before: string | null) => {
                    moveCalls.push({ ids, before });
                }
            } as unknown as HerdrSocketClient;

            const controller = new WorkspaceDragAndDropController(() => [fav1, fav2, reg1], fakeSocket);
            await controller.handleDrop(fav2, makeTransfer([fav1, fav1]), {} as any);

            expect(moveCalls).to.have.lengthOf(1);
            expect(moveCalls[0].ids).to.deep.equal(['w1']);

            // Drop to end with duplicated sources preserves first-seen order and deduplicates
            await controller.handleDrop(undefined, makeTransfer([fav2, fav1, fav2]), {} as any);
            expect(moveCalls).to.have.lengthOf(1); // [fav2, fav1] are already at end of favorites (and favorites blocked from dropping past non-favorites)

            const reg2 = new HerdrWorkspaceTreeItem('Reg 2', 'w4', mockVscode.TreeItemCollapsibleState.None, 'workspace', undefined, undefined, false, false, false, undefined, undefined, undefined, false);
            const reg3 = new HerdrWorkspaceTreeItem('Reg 3', 'w5', mockVscode.TreeItemCollapsibleState.None, 'workspace', undefined, undefined, false, false, false, undefined, undefined, undefined, false);
            const controller2 = new WorkspaceDragAndDropController(() => [reg1, reg2, reg3], fakeSocket);
            await controller2.handleDrop(undefined, makeTransfer([reg2, reg1, reg2]), {} as any);
            expect(moveCalls).to.have.lengthOf(2);
            expect(moveCalls[1]).to.deep.equal({ ids: ['w4', 'w3'], before: null });
        });

        it('[Resilience] blocks drop when a dragged item was unstarred mid-drag so stale DataTransfer flags cannot cross group boundaries', async () => {
            const staleDraggedFav = new HerdrWorkspaceTreeItem('Was Fav', 'w1', mockVscode.TreeItemCollapsibleState.None, 'favoriteWorkspace', undefined, undefined, false, false, false, undefined, undefined, undefined, true);
            const currentUnstarred = new HerdrWorkspaceTreeItem('Was Fav', 'w1', mockVscode.TreeItemCollapsibleState.None, 'workspace', undefined, undefined, false, false, false, undefined, undefined, undefined, false);
            const activeFav = new HerdrWorkspaceTreeItem('Still Fav', 'w2', mockVscode.TreeItemCollapsibleState.None, 'favoriteWorkspace', undefined, undefined, false, false, false, undefined, undefined, undefined, true);

            let moveCount = 0;
            const fakeSocket = {
                isConnected: true,
                moveWorkspaces: async () => { moveCount++; }
            } as unknown as HerdrSocketClient;

            const controller = new WorkspaceDragAndDropController(() => [activeFav, currentUnstarred], fakeSocket);
            await controller.handleDrop(activeFav, makeTransfer([staleDraggedFav]), {} as any);
            expect(moveCount).to.equal(0);
        });
    });

    describe('5. Sidebar Filter & Favorite State Transitions', () => {
        it('[Resilience] updates filtered "favorite" view immediately after unstarring the last favorite workspace', async () => {
            const fakeSocket = {
                isConnected: true,
                getSnapshot: async () => ({
                    workspaces: [
                        { id: 'w1', label: 'alpha', cwd: '/tmp/alpha', focused: false },
                        { id: 'w2', label: 'beta', cwd: '/tmp/beta', focused: false }
                    ],
                    panes: [],
                    agents: []
                })
            } as unknown as HerdrSocketClient;

            const favoritesStore = new WorkspaceFavoritesStore();
            await favoritesStore.setFavorite('vscode', 'w1', true);

            const wsProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode', undefined, undefined, favoritesStore);
            try {
                wsProvider.setFilterQuery('favorite');
                const initial = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(initial.map(i => i.rawId)).to.deep.equal(['w1']);

                await favoritesStore.setFavorite('vscode', 'w1', false);
                wsProvider.refresh({ maxAgeMs: 2000 });
                const afterUnstar = await wsProvider.getChildren();
                expect(wsProvider.getVisibleItems()).to.be.empty;
                expect(String(afterUnstar[0].label)).to.include('favorite');
            } finally {
                wsProvider.dispose();
            }
        });

        it('[Regression] indexes localized l10n Favorite label in both socket and CLI workspace filter paths', async () => {
            const origExecFile = cp.execFile;
            const favoritesStore = new WorkspaceFavoritesStore();
            await favoritesStore.setFavorite('vscode', 'w1', true);

            const fakeSocket = {
                isConnected: true,
                getSnapshot: async () => ({
                    workspaces: [
                        { id: 'w1', label: 'alpha', cwd: '/tmp/alpha', focused: false },
                        { id: 'w2', label: 'beta', cwd: '/tmp/beta', focused: false }
                    ],
                    panes: [],
                    agents: []
                })
            } as unknown as HerdrSocketClient;

            const disconnectedSocket = {
                isConnected: false,
                getSnapshot: async () => null
            } as unknown as HerdrSocketClient;

            (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (file === 'herdr') {
                    if (args.includes('workspace')) {
                        callback?.(null, JSON.stringify({
                            workspaces: [
                                { workspace_id: 'w1', label: 'alpha', cwd: '/tmp/alpha' },
                                { workspace_id: 'w2', label: 'beta', cwd: '/tmp/beta' }
                            ]
                        }), '');
                        return {} as any;
                    }
                    callback?.(null, JSON.stringify({ panes: [], agents: [], tabs: [] }), '');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            };

            l10n.config({ contents: { Favorite: 'お気に入り' } });
            const socketProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode', undefined, undefined, favoritesStore);
            const cliProvider = new HerdrWorkspaceProvider('workspaces', disconnectedSocket, () => 'vscode', undefined, undefined, favoritesStore);

            try {
                socketProvider.setFilterQuery('お気に入り');
                const socketMatches = await socketProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(socketMatches.map(i => i.rawId)).to.deep.equal(['w1']);

                cliProvider.setFilterQuery('お気に入り');
                const cliMatches = await cliProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(cliMatches.map(i => i.rawId)).to.deep.equal(['w1']);
            } finally {
                l10n.config({ contents: {} });
                (cp as any).execFile = origExecFile;
                socketProvider.dispose();
                cliProvider.dispose();
            }
        });
    });
});
