/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import cp = require('child_process');
import { resetMockState } from '../helpers/mockVscode';
import { HerdrWorkspaceProvider, matchesSearchFilter, formatFilterQueryPreview } from '../../sidebarProviders';
import { WorkspaceHUD } from '../../workspaceHUD';
import { HerdrSocketClient } from '../../socketClient';
import { ParsedAgent } from '../../parsers';
import { HerdrWorkspaceTreeItem } from '../../workspaceDragAndDrop';
import { WorkspaceFavoritesStore } from '../../workspaceFavorites';
import { invalidateWorktreeCache } from '../../gitContext';

describe('sidebarProviders Unit Tests', () => {
    beforeEach(() => {
        resetMockState();
    });

    it('fires onDidUpdateItems when socket snapshot returns empty workspaces or agents', async () => {
        const fakeSocket = {
            isConnected: true,
            getSnapshot: async () => ({
                workspaces: [],
                panes: [],
                agents: []
            })
        } as unknown as HerdrSocketClient;

        const wsProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode');
        const agentProvider = new HerdrWorkspaceProvider('agents', fakeSocket, () => 'vscode');

        try {
            let wsUpdateCount = 0;
            let agentUpdateCount = 0;
            const wsSub = wsProvider.onDidUpdateItems(() => { wsUpdateCount++; });
            const agentSub = agentProvider.onDidUpdateItems(() => { agentUpdateCount++; });

            const wsItems = await wsProvider.getChildren();
            const agentItems = await agentProvider.getChildren();

            wsSub.dispose();
            agentSub.dispose();

            expect(wsUpdateCount).to.equal(1);
            expect(wsProvider.getCurrentItems()).to.deep.equal([]);
            expect(wsItems).to.have.lengthOf(1);
            expect(String(wsItems[0].label)).to.include('No workspaces found');

            expect(agentUpdateCount).to.equal(1);
            expect(agentProvider.getCurrentItems()).to.deep.equal([]);
            expect(agentItems).to.have.lengthOf(1);
            expect(String(agentItems[0].label)).to.include('No agents running');
        } finally {
            wsProvider.dispose();
            agentProvider.dispose();
        }
    });

    it('passes skipAutoStart on passive CLI fallback refreshes when socket is disconnected', async () => {
        const origExecFile = cp.execFile;
        const origSpawn = cp.spawn;
        const execCalls: string[][] = [];
        let spawnCalls = 0;

        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execCalls.push(args);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(new Error('server_not_running'), '', 'error: server_not_running');
            return {} as any;
        };
        (cp as any).spawn = () => {
            spawnCalls++;
            return { unref: () => {}, on: () => {} } as any;
        };

        const disconnectedSocket = {
            on: () => {},
            off: () => {},
            isConnected: false,
            getSnapshot: async () => null
        } as unknown as HerdrSocketClient;

        const wsProvider = new HerdrWorkspaceProvider('workspaces', disconnectedSocket, () => 'vscode');
        const agentProvider = new HerdrWorkspaceProvider('agents', disconnectedSocket, () => 'vscode');
        const wsHud = new WorkspaceHUD(disconnectedSocket, () => 'vscode', async () => []);

        try {
            await wsProvider.getChildren();
            await agentProvider.getChildren();
            await wsHud.refresh();

            expect(execCalls.some(a => a.includes('workspace') && a.includes('list'))).to.be.true;
            expect(execCalls.some(a => a.includes('agent') && a.includes('list'))).to.be.true;
            expect(spawnCalls).to.equal(0);
        } finally {
            (cp as any).execFile = origExecFile;
            (cp as any).spawn = origSpawn;
            wsProvider.dispose();
            agentProvider.dispose();
            wsHud.dispose();
        }
    });

    it('sets contextValue for blocked, error, unreadDone, and normal agents and enriches workspaces in socket snapshot mode', async () => {
        const fakeSocket = {
            isConnected: true,
            getSnapshot: async () => ({
                workspaces: [
                    { id: 'w1', label: 'ws-unread-done', cwd: '/tmp/ws1', focused: false },
                    { id: 'w2', label: 'ws-unread-err', cwd: '/tmp/ws2', focused: false },
                    { id: 'w3', label: 'ws-acked-err', cwd: '/tmp/ws3', focused: false },
                    { id: 'w4', label: 'ws-blocked', cwd: '/tmp/ws4', focused: false }
                ],
                panes: [],
                agents: [
                    { pane_id: 'w1:p1', workspace_id: 'w1', name: 'claude', agent_status: 'done' },
                    { pane_id: 'w2:p1', workspace_id: 'w2', name: 'codex', agent_status: 'idle' },
                    { pane_id: 'w3:p1', workspace_id: 'w3', name: 'cursor', agent_status: 'error' },
                    { pane_id: 'w4:p1', workspace_id: 'w4', name: 'aider', agent_status: 'blocked', blocked_kind: 'question' },
                    { pane_id: 'w1:p2', workspace_id: 'w1', name: 'worker', agent_status: 'working' }
                ]
            })
        } as unknown as HerdrSocketClient;

        const enrichAgents = (agents: ParsedAgent[]): ParsedAgent[] =>
            agents.map(a => {
                if (a.id === 'w1:p1') {
                    return { ...a, unacknowledged: true, unacknowledgedReason: 'done' };
                }
                if (a.id === 'w2:p1') {
                    return { ...a, unacknowledged: true, unacknowledgedReason: 'error' };
                }
                if (a.id === 'w3:p1') {
                    return { ...a, unacknowledged: false, errorAcknowledged: true };
                }
                return { ...a, unacknowledged: false };
            });

        const wsProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode', undefined, enrichAgents);
        const agentProvider = new HerdrWorkspaceProvider('agents', fakeSocket, () => 'vscode', undefined, enrichAgents);

        try {
            const agentItems = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
            const byId = new Map(agentItems.map(item => [item.rawId, item]));

            expect(byId.get('w4:p1')?.contextValue).to.equal('blockedAgent');
            expect(byId.get('w2:p1')?.contextValue).to.equal('errorAgent');
            expect(byId.get('w1:p1')?.contextValue).to.equal('unreadDoneAgent');
            expect(byId.get('w3:p1')?.contextValue).to.equal('agent');
            expect(byId.get('w1:p2')?.contextValue).to.equal('agent');

            expect(String((byId.get('w1:p1')?.iconPath as any)?.fsPath || (byId.get('w1:p1')?.iconPath as any)?.path)).to.include('status-blue.svg');
            expect(String((byId.get('w2:p1')?.iconPath as any)?.fsPath || (byId.get('w2:p1')?.iconPath as any)?.path)).to.include('status-red.svg');
            expect(String((byId.get('w3:p1')?.iconPath as any)?.fsPath || (byId.get('w3:p1')?.iconPath as any)?.path)).to.include('status-gray.svg');

            const wsItems = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
            const wsById = new Map(wsItems.map(item => [item.rawId, item]));

            expect(String((wsById.get('w1')?.iconPath as any)?.fsPath || (wsById.get('w1')?.iconPath as any)?.path)).to.include('status-blue.svg');
            expect(String((wsById.get('w2')?.iconPath as any)?.fsPath || (wsById.get('w2')?.iconPath as any)?.path)).to.include('status-red.svg');
            expect(String((wsById.get('w3')?.iconPath as any)?.fsPath || (wsById.get('w3')?.iconPath as any)?.path)).to.include('status-gray.svg');
            expect(String((wsById.get('w4')?.iconPath as any)?.fsPath || (wsById.get('w4')?.iconPath as any)?.path)).to.include('status-red.svg');
        } finally {
            wsProvider.dispose();
            agentProvider.dispose();
        }
    });

    it('applies enrichAgents and attention contextValue in CLI fallback mode', async () => {
        const origExecFile = cp.execFile;
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (args.includes('workspace')) {
                callback?.(null, JSON.stringify({ workspaces: [{ id: 'w1', label: 'ws-1', cwd: '/tmp/ws1', focused: true }] }), '');
            } else if (args.includes('agent')) {
                callback?.(null, JSON.stringify({
                    agents: [
                        { pane_id: 'w1:p1', workspace_id: 'w1', name: 'claude', agent_status: 'done' },
                        { pane_id: 'w1:p2', workspace_id: 'w1', name: 'codex', agent_status: 'error' }
                    ]
                }), '');
            } else if (args.includes('pane')) {
                callback?.(null, JSON.stringify({ panes: [] }), '');
            } else {
                callback?.(null, JSON.stringify({ tabs: [] }), '');
            }
            return {} as any;
        };

        const disconnectedSocket = {
            on: () => {},
            off: () => {},
            isConnected: false,
            getSnapshot: async () => null
        } as unknown as HerdrSocketClient;

        const enrichAgents = (agents: ParsedAgent[]): ParsedAgent[] =>
            agents.map(a => a.id === 'w1:p1' ? { ...a, unacknowledged: true, unacknowledgedReason: 'done' } : a);

        const wsProvider = new HerdrWorkspaceProvider('workspaces', disconnectedSocket, () => 'vscode', undefined, enrichAgents);
        const agentProvider = new HerdrWorkspaceProvider('agents', disconnectedSocket, () => 'vscode', undefined, enrichAgents);

        try {
            const agentItems = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
            const byId = new Map(agentItems.map(item => [item.rawId, item]));
            expect(byId.get('w1:p1')?.contextValue).to.equal('unreadDoneAgent');
            expect(byId.get('w1:p2')?.contextValue).to.equal('errorAgent');

            const wsItems = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
            expect(String((wsItems[0]?.iconPath as any)?.fsPath || (wsItems[0]?.iconPath as any)?.path)).to.include('status-red.svg');
            expect(String(wsItems[0]?.description)).to.include('claude ✅');
        } finally {
            (cp as any).execFile = origExecFile;
            wsProvider.dispose();
            agentProvider.dispose();
        }
    });

    it('clears currentItems and drops stale in-flight socket and CLI getChildren results after updateSocketClient or dispose', async () => {
        const origExecFile = cp.execFile;
        const pendingCliCallbacks: Array<(err: Error | null, stdout: string, stderr: string) => void> = [];
        (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            pendingCliCallbacks.push(callback);
            return {} as any;
        };

        let resolveStaleSnap!: (val: any) => void;
        let callIdx = 0;
        const socketA = {
            isConnected: true,
            getSnapshot: () => {
                callIdx++;
                if (callIdx === 1) {
                    return Promise.resolve({
                        workspaces: [{ id: 'w1', label: 'initial-ws', cwd: '/tmp/ws1', focused: true }],
                        panes: [],
                        agents: []
                    });
                }
                return new Promise(resolve => { resolveStaleSnap = resolve; });
            }
        } as unknown as HerdrSocketClient;

        const disconnectedSocket = {
            isConnected: false,
            getSnapshot: async () => null
        } as unknown as HerdrSocketClient;

        const wsProvider = new HerdrWorkspaceProvider('workspaces', socketA, () => 'vscode');
        let updateEvents = 0;
        const sub = wsProvider.onDidUpdateItems(() => { updateEvents++; });

        try {
            // 1. Populate initial items
            await wsProvider.getChildren();
            expect(wsProvider.getCurrentItems()).to.have.lengthOf(1);
            expect(updateEvents).to.equal(1);

            // 2. Start in-flight socket getChildren(), then switch socket via updateSocketClient()
            const staleSocketFetch = wsProvider.getChildren();
            wsProvider.updateSocketClient(disconnectedSocket, { refresh: false });
            expect(wsProvider.getCurrentItems()).to.deep.equal([]);

            resolveStaleSnap({
                workspaces: [{ id: 'w-stale', label: 'stale-ws', cwd: '/tmp/stale', focused: true }],
                panes: [],
                agents: []
            });
            const staleItems = await staleSocketFetch;
            expect(staleItems).to.deep.equal([]);
            expect(wsProvider.getCurrentItems()).to.deep.equal([]);
            expect(updateEvents).to.equal(1);

            // 3. Start in-flight CLI fallback getChildren(), then dispose() before callbacks resolve
            const cliFetch = wsProvider.getChildren();
            expect(pendingCliCallbacks).to.have.lengthOf(4);
            wsProvider.dispose();

            for (const cb of pendingCliCallbacks) {
                cb(null, JSON.stringify({ workspaces: [{ id: 'w-late', label: 'late', cwd: '/tmp/late' }], panes: [], agents: [], tabs: [] }), '');
            }
            const lateCliItems = await cliFetch;
            expect(lateCliItems).to.deep.equal([]);
            expect(wsProvider.getCurrentItems()).to.deep.equal([]);
            expect(updateEvents).to.equal(1);
        } finally {
            (cp as any).execFile = origExecFile;
            sub.dispose();
            wsProvider.dispose();
        }
    });

    it('preserves last rendered items when a concurrent refresh supersedes an in-flight getChildren call', async () => {
        let resolveSupersededSnap!: (val: any) => void;
        let callIdx = 0;
        const fakeSocket = {
            isConnected: true,
            getSnapshot: () => {
                callIdx++;
                if (callIdx === 1) {
                    return Promise.resolve({
                        workspaces: [{ id: 'w1', label: 'initial-ws', cwd: '/tmp/ws1', focused: true }],
                        panes: [],
                        agents: []
                    });
                }
                if (callIdx === 2) {
                    return new Promise(resolve => { resolveSupersededSnap = resolve; });
                }
                return Promise.resolve({
                    workspaces: [{ id: 'w2', label: 'latest-ws', cwd: '/tmp/ws2', focused: true }],
                    panes: [],
                    agents: []
                });
            }
        } as unknown as HerdrSocketClient;

        const wsProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode');
        let updateEvents = 0;
        const sub = wsProvider.onDidUpdateItems(() => { updateEvents++; });

        try {
            const initialItems = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
            expect(initialItems).to.have.lengthOf(1);
            expect(initialItems[0].rawId).to.equal('w1');
            expect(updateEvents).to.equal(1);

            // Start an in-flight getChildren(), then trigger a refresh() before it resolves
            const supersededFetch = wsProvider.getChildren();
            wsProvider.refresh();

            resolveSupersededSnap({
                workspaces: [{ id: 'w-stale', label: 'stale-ws', cwd: '/tmp/stale', focused: true }],
                panes: [],
                agents: []
            });

            // Stale fetch must return the previous items (not []) so VS Code does not flash viewsWelcome
            const fallbackItems = await supersededFetch as HerdrWorkspaceTreeItem[];
            expect(fallbackItems).to.have.lengthOf(1);
            expect(fallbackItems[0].rawId).to.equal('w1');
            expect(wsProvider.getCurrentItems()[0].rawId).to.equal('w1');
            expect(updateEvents).to.equal(1);

            // Subsequent fetch completes with the fresh data
            const latestItems = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
            expect(latestItems).to.have.lengthOf(1);
            expect(latestItems[0].rawId).to.equal('w2');
            expect(wsProvider.getCurrentItems()[0].rawId).to.equal('w2');
            expect(updateEvents).to.equal(2);
        } finally {
            sub.dispose();
            wsProvider.dispose();
        }
    });

    describe('Search / Filter (matchesSearchFilter & HerdrWorkspaceProvider)', () => {
        it('matchesSearchFilter supports case-insensitive and multi-token AND matching across fields', () => {
            expect(matchesSearchFilter('', ['backend'])).to.be.true;
            expect(matchesSearchFilter('   ', ['backend'])).to.be.true;
            expect(matchesSearchFilter('BACK', ['backend-api', 'main'])).to.be.true;
            expect(matchesSearchFilter('claude feat', ['claude', 'feat/auth'])).to.be.true;
            expect(matchesSearchFilter('claude fix', ['claude', 'feat/auth'])).to.be.false;
            expect(matchesSearchFilter('api', [undefined, null, ''])).to.be.false;
        });

        it('filters workspaces by label, path, or id while preserving full currentItems', async () => {
            const fakeSocket = {
                isConnected: true,
                getSnapshot: async () => ({
                    workspaces: [
                        { id: 'w1', label: 'backend-api', cwd: '/tmp/repo-backend', focused: true },
                        { id: 'w2', label: 'frontend-web', cwd: '/tmp/repo-frontend', focused: false },
                        { id: 'w3', label: 'docs-site', cwd: '/tmp/repo-docs', focused: false }
                    ],
                    panes: [],
                    agents: []
                })
            } as unknown as HerdrSocketClient;

            const wsProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode');
            try {
                wsProvider.setFilterQuery('front');
                expect(wsProvider.hasActiveFilter()).to.be.true;
                expect(wsProvider.getFilterQuery()).to.equal('front');

                const filtered = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(filtered).to.have.lengthOf(1);
                expect(filtered[0].rawId).to.equal('w2');
                expect(wsProvider.getVisibleItems()).to.have.lengthOf(1);
                // Unfiltered currentItems must remain intact for D&D and cross-view lookups
                expect(wsProvider.getCurrentItems()).to.have.lengthOf(3);

                // Non-matching filter returns a clickable clear-filter placeholder
                wsProvider.setFilterQuery('nonexistent');
                const noMatch = await wsProvider.getChildren();
                expect(noMatch).to.have.lengthOf(1);
                expect(String(noMatch[0].label)).to.include('nonexistent');
                expect(noMatch[0].command?.command).to.equal('herdr-collie.clearWorkspaceFilter');
                expect(wsProvider.getVisibleItems()).to.have.lengthOf(0);
                expect(wsProvider.getCurrentItems()).to.have.lengthOf(3);

                // Clearing filter restores all items
                wsProvider.clearFilter();
                expect(wsProvider.hasActiveFilter()).to.be.false;
                const restored = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(restored).to.have.lengthOf(3);
                expect(wsProvider.getVisibleItems()).to.have.lengthOf(3);
            } finally {
                wsProvider.dispose();
            }
        });

        it('filters agents by name, workspace label, or status while preserving full currentItems', async () => {
            const fakeSocket = {
                isConnected: true,
                getSnapshot: async () => ({
                    workspaces: [
                        { id: 'w1', label: 'auth-service', cwd: '/tmp/auth', focused: true },
                        { id: 'w2', label: 'billing-ui', cwd: '/tmp/billing', focused: false }
                    ],
                    panes: [],
                    agents: [
                        { pane_id: 'w1:p1', workspace_id: 'w1', name: 'claude', agent_status: 'blocked', blocked_kind: 'question' },
                        { pane_id: 'w1:p2', workspace_id: 'w1', name: 'codex', agent_status: 'working' },
                        { pane_id: 'w2:p1', workspace_id: 'w2', name: 'claude', agent_status: 'idle' }
                    ]
                })
            } as unknown as HerdrSocketClient;

            const agentProvider = new HerdrWorkspaceProvider('agents', fakeSocket, () => 'vscode');
            try {
                // Multi-token filter: agent name + workspace label
                agentProvider.setFilterQuery('claude billing');
                const filtered = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(filtered).to.have.lengthOf(1);
                expect(filtered[0].rawId).to.equal('w2:p1');
                expect(agentProvider.getVisibleItems()).to.have.lengthOf(1);
                expect(agentProvider.getCurrentItems()).to.have.lengthOf(3);

                // Filter by status
                agentProvider.setFilterQuery('blocked');
                const blockedOnly = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(blockedOnly).to.have.lengthOf(1);
                expect(blockedOnly[0].rawId).to.equal('w1:p1');

                // No match returns clickable clearAgentFilter placeholder
                agentProvider.setFilterQuery('missing-agent');
                const noMatch = await agentProvider.getChildren();
                expect(noMatch).to.have.lengthOf(1);
                expect(String(noMatch[0].label)).to.include('missing-agent');
                expect(noMatch[0].command?.command).to.equal('herdr-collie.clearAgentFilter');
                expect(agentProvider.getVisibleItems()).to.have.lengthOf(0);
                expect(agentProvider.getCurrentItems()).to.have.lengthOf(3);
            } finally {
                agentProvider.dispose();
            }
        });

        it('re-filters cached items in memory without spawning CLI processes during live filter updates', async () => {
            const origExecFile = cp.execFile;
            let herdrExecCallCount = 0;
            let totalExecCallCount = 0;
            (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                totalExecCallCount++;
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (file !== 'herdr') {
                    callback?.(null, '', '');
                    return {} as any;
                }
                herdrExecCallCount++;
                if (args.includes('workspace')) {
                    callback?.(null, JSON.stringify({
                        workspaces: [
                            { id: 'w1', label: 'backend-api', cwd: '/tmp/backend', focused: true },
                            { id: 'w2', label: 'frontend-ui', cwd: '/tmp/frontend', focused: false }
                        ]
                    }), '');
                } else if (args.includes('agent')) {
                    callback?.(null, JSON.stringify({ agents: [] }), '');
                } else if (args.includes('pane')) {
                    callback?.(null, JSON.stringify({ panes: [] }), '');
                } else {
                    callback?.(null, JSON.stringify({ tabs: [] }), '');
                }
                return {} as any;
            };

            const disconnectedSocket = {
                isConnected: false,
                getSnapshot: async () => null
            } as unknown as HerdrSocketClient;
            const wsProvider = new HerdrWorkspaceProvider('workspaces', disconnectedSocket, () => 'vscode');

            try {
                // Initial load fetches via CLI (4 herdr calls)
                const initial = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(initial).to.have.lengthOf(2);
                const herdrAfterInitial = herdrExecCallCount;
                const totalAfterInitial = totalExecCallCount;
                expect(herdrAfterInitial).to.equal(4);

                // Subsequent live filter keystrokes & clear must re-filter in memory with 0 CLI or git calls
                wsProvider.setFilterQuery('f');
                await wsProvider.getChildren();
                wsProvider.setFilterQuery('fr');
                const filtered = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(filtered).to.have.lengthOf(1);
                expect(filtered[0].rawId).to.equal('w2');

                wsProvider.clearFilter();
                const restored = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(restored).to.have.lengthOf(2);
                expect(herdrExecCallCount).to.equal(herdrAfterInitial);
                expect(totalExecCallCount).to.equal(totalAfterInitial);

                // Explicit refresh() still fetches fresh data from CLI
                wsProvider.refresh();
                await wsProvider.getChildren();
                expect(herdrExecCallCount).to.equal(herdrAfterInitial + 4);
            } finally {
                (cp as any).execFile = origExecFile;
                wsProvider.dispose();
            }
        });

        it('matches agents by normalized statusType, blockedKind, and unacknowledgedReason, and truncates long filter previews', async () => {
            const fakeSocket = {
                isConnected: true,
                getSnapshot: async () => ({
                    workspaces: [{ id: 'w1', label: 'core', cwd: '/tmp/core', focused: true }],
                    panes: [],
                    agents: [
                        { pane_id: 'w1:p1', workspace_id: 'w1', name: 'claude', agent_status: 'waiting', blocked_kind: 'permission' },
                        { pane_id: 'w1:p2', workspace_id: 'w1', name: 'codex', agent_status: 'failed' },
                        { pane_id: 'w1:p3', workspace_id: 'w1', name: 'gemini', agent_status: 'idle' }
                    ]
                })
            } as unknown as HerdrSocketClient;

            const enrichAgents = (agents: ParsedAgent[]): ParsedAgent[] =>
                agents.map(a => a.id === 'w1:p3' ? { ...a, unacknowledged: true, unacknowledgedReason: 'error' } : a);

            const agentProvider = new HerdrWorkspaceProvider('agents', fakeSocket, () => 'vscode', undefined, enrichAgents);
            try {
                // Raw 'waiting' agent must match normalized 'blocked' and blockedKind 'permission'
                agentProvider.setFilterQuery('blocked');
                const blockedItems = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(blockedItems.map(i => i.rawId)).to.deep.equal(['w1:p1']);

                agentProvider.setFilterQuery('permission');
                const permItems = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(permItems.map(i => i.rawId)).to.deep.equal(['w1:p1']);

                // Raw 'failed' and enriched unread error ('idle' + unacknowledgedReason='error') both match 'error'
                agentProvider.setFilterQuery('error');
                const errorItems = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(errorItems.map(i => i.rawId)).to.deep.equal(['w1:p2', 'w1:p3']);

                // Long non-matching query is truncated in the placeholder label while full query is preserved
                const longQuery = 'very-long-nonexistent-filter-query-for-testing-truncation';
                agentProvider.setFilterQuery(longQuery);
                const noMatch = await agentProvider.getChildren();
                expect(agentProvider.getFilterQuery()).to.equal(longQuery);
                expect(formatFilterQueryPreview(longQuery)).to.equal('very-long-nonexistent-filter-qu…');
                expect(String(noMatch[0].label)).to.include('very-long-nonexistent-filter-qu…');
                expect(String(noMatch[0].label)).to.not.include(longQuery);
            } finally {
                agentProvider.dispose();
            }
        });

        it('pins favorite workspaces to top, toggles circle-to-star status SVG icons, sets favorite contextValue, and prioritizes grouped agents', async () => {
            const fakeSocket = {
                isConnected: true,
                getSnapshot: async () => ({
                    workspaces: [
                        { id: 'w1', label: 'alpha', cwd: '/tmp/alpha', focused: false },
                        { id: 'w2', label: 'beta', cwd: '/tmp/beta', focused: false },
                        { id: 'w3', label: 'gamma', cwd: '/tmp/gamma', focused: false }
                    ],
                    panes: [],
                    agents: [
                        { pane_id: 'w1:p1', workspace_id: 'w1', name: 'claude', agent_status: 'working' },
                        { pane_id: 'w3:p1', workspace_id: 'w3', name: 'codex', agent_status: 'idle' }
                    ]
                })
            } as unknown as HerdrSocketClient;

            const favoritesStore = new WorkspaceFavoritesStore();
            await favoritesStore.setFavorite('vscode', 'w3', true);
            await favoritesStore.setFavorite('vscode', 'w2', true);

            const wsProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode', undefined, undefined, favoritesStore);
            const agentProvider = new HerdrWorkspaceProvider('agents', fakeSocket, () => 'vscode', undefined, undefined, favoritesStore);

            try {
                const wsItems = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                // Favorite w2 and w3 come first, preserving relative Herdr order (w2 before w3), followed by w1
                expect(wsItems.map(i => i.rawId)).to.deep.equal(['w2', 'w3', 'w1']);
                expect(wsItems[0].isFavorite).to.be.true;
                expect(wsItems[0].contextValue).to.equal('favoriteWorkspace');
                expect(String((wsItems[0].iconPath as any)?.fsPath || wsItems[0].iconPath)).to.include('status-star-none.svg');

                expect(wsItems[1].isFavorite).to.be.true;
                expect(wsItems[1].contextValue).to.equal('favoriteWorkspace');
                expect(String((wsItems[1].iconPath as any)?.fsPath || wsItems[1].iconPath)).to.include('status-star-yellow.svg');

                expect(wsItems[2].isFavorite).to.be.false;
                expect(wsItems[2].contextValue).to.equal('workspace');
                expect(String((wsItems[2].iconPath as any)?.fsPath || wsItems[2].iconPath)).to.include('status-green.svg');

                // Filter by 'favorite' matches only starred workspaces
                wsProvider.setFilterQuery('favorite');
                const favFiltered = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(favFiltered.map(i => i.rawId)).to.deep.equal(['w2', 'w3']);
                wsProvider.clearFilter();

                // Grouped agents prioritize favorite workspace w3 ('gamma') over non-favorite w1 ('alpha')
                agentProvider.setSortOrder('grouped');
                const groupedAgents = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(groupedAgents.map(i => i.rawId)).to.deep.equal(['w3:p1', 'w1:p1']);
            } finally {
                wsProvider.dispose();
                agentProvider.dispose();
            }
        });

        it('applies favorite ordering, favoriteWorktreeWorkspace contextValue, star icons, and grouped agent ordering in CLI fallback mode', async () => {
            const origExecFile = cp.execFile;
            const mainPath = '/tmp/collie-cli-fav-main';
            const wtPath = '/tmp/collie-cli-fav-wt';

            invalidateWorktreeCache();
            (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (file === 'git' && args.includes('--show-toplevel')) {
                    callback?.(null, `${mainPath}\n`, '');
                    return {} as any;
                }
                if (file === 'git' && args.includes('worktree')) {
                    const porcelain = [
                        `worktree ${mainPath}`,
                        'HEAD 1111111',
                        'branch refs/heads/main',
                        '',
                        `worktree ${wtPath}`,
                        'HEAD 2222222',
                        'branch refs/heads/feat/star'
                    ].join('\n');
                    callback?.(null, porcelain, '');
                    return {} as any;
                }
                if (file === 'herdr') {
                    if (args.includes('workspace')) {
                        callback?.(null, JSON.stringify({
                            workspaces: [
                                { workspace_id: 'w-main', label: 'alpha-main', cwd: mainPath },
                                { workspace_id: 'w-wt', label: 'zeta-wt', cwd: wtPath }
                            ]
                        }), '');
                        return {} as any;
                    }
                    if (args.includes('pane')) {
                        callback?.(null, JSON.stringify({
                            panes: [
                                { pane_id: 'w-main:p1', workspace_id: 'w-main', cwd: mainPath },
                                { pane_id: 'w-wt:p1', workspace_id: 'w-wt', cwd: wtPath }
                            ]
                        }), '');
                        return {} as any;
                    }
                    if (args.includes('agent')) {
                        callback?.(null, JSON.stringify({
                            agents: [
                                { pane_id: 'w-main:p1', workspace_id: 'w-main', name: 'claude', agent_status: 'working' },
                                { pane_id: 'w-wt:p1', workspace_id: 'w-wt', name: 'codex', agent_status: 'working' }
                            ]
                        }), '');
                        return {} as any;
                    }
                    if (args.includes('tab')) {
                        callback?.(null, JSON.stringify({ tabs: [] }), '');
                        return {} as any;
                    }
                }
                callback?.(null, '', '');
                return {} as any;
            };

            const disconnectedSocket = {
                isConnected: false,
                getSnapshot: async () => null
            } as unknown as HerdrSocketClient;

            const favoritesStore = new WorkspaceFavoritesStore();
            await favoritesStore.setFavorite('vscode', 'w-wt', true);

            const wsProvider = new HerdrWorkspaceProvider('workspaces', disconnectedSocket, () => 'vscode', undefined, undefined, favoritesStore);
            const agentProvider = new HerdrWorkspaceProvider('agents', disconnectedSocket, () => 'vscode', undefined, undefined, favoritesStore);

            try {
                const wsItems = await wsProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(wsItems.map(i => i.rawId)).to.deep.equal(['w-wt', 'w-main']);
                expect(wsItems[0].isFavorite).to.be.true;
                expect(wsItems[0].contextValue).to.equal('favoriteWorktreeWorkspace');
                expect(String((wsItems[0].iconPath as any)?.fsPath || wsItems[0].iconPath)).to.include('status-star-green.svg');
                expect(wsItems[1].isFavorite).to.be.false;
                expect(wsItems[1].contextValue).to.equal('workspace');

                agentProvider.setSortOrder('grouped');
                const groupedAgents = await agentProvider.getChildren() as HerdrWorkspaceTreeItem[];
                expect(groupedAgents.map(i => i.rawId)).to.deep.equal(['w-wt:p1', 'w-main:p1']);
            } finally {
                (cp as any).execFile = origExecFile;
                invalidateWorktreeCache();
                wsProvider.dispose();
                agentProvider.dispose();
            }
        });
    });
});
