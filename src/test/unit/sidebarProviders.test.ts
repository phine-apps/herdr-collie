/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import cp = require('child_process');
import { resetMockState } from '../helpers/mockVscode';
import { HerdrWorkspaceProvider } from '../../sidebarProviders';
import { WorkspaceHUD } from '../../workspaceHUD';
import { HerdrSocketClient } from '../../socketClient';
import { ParsedAgent } from '../../parsers';
import { HerdrWorkspaceTreeItem } from '../../workspaceDragAndDrop';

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
});
