/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install mock
import { expect } from 'chai';
import * as net from 'net';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { HerdrSocketClient } from '../../socketClient';
import { AgentHUD } from '../../agentHUD';
import { mockState, resetMockState, mockVscode } from '../helpers/mockVscode';

function getTestSocketDir(): string {
    return process.env['HERDR_TEST_SOCKET_DIR'] || os.tmpdir();
}

function makeTestSocketPath(sockDir: string, name: string): string {
    if (process.platform === 'win32') {
        return `\\\\.\\pipe\\${name}`;
    }
    return path.join(sockDir, name);
}

function unlinkSocketIfNeeded(sockPath: string): void {
    if (!sockPath || sockPath.startsWith('\\\\.\\pipe\\')) return;
    try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch {}
}

function assertUnixSocketSupported(sockDir: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const probePath = makeTestSocketPath(sockDir, `herdr-hud-probe-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
        const probeServer = net.createServer((s) => s.destroy());
        const cleanup = () => {
            try { probeServer.close(); } catch {}
            unlinkSocketIfNeeded(probePath);
        };
        probeServer.once('error', (err: NodeJS.ErrnoException) => {
            cleanup();
            reject(new Error(`Unix domain socket unavailable in test environment (${err.code || err.message}). Run outside sandbox or set HERDR_TEST_SOCKET_DIR.`));
        });
        probeServer.listen(probePath, () => {
            const client = net.createConnection(probePath);
            client.once('connect', () => {
                client.destroy();
                cleanup();
                resolve();
            });
            client.once('error', (err: NodeJS.ErrnoException) => {
                client.destroy();
                cleanup();
                reject(new Error(`Unix domain socket connection blocked in test environment (${err.code || err.message}). Run outside sandbox or set HERDR_TEST_SOCKET_DIR.`));
            });
        });
    });
}

describe('Agent Attention HUD & Real-time Socket Integration Tests (H-01 ~ H-05, H-09, A-01)', function() {
    this.timeout(10000);

    let mockServer: net.Server;
    let tempSockPath: string;
    let activeSockets: Set<net.Socket> = new Set();
    let receivedCommands: any[] = [];
    let currentMockAgents: any[] = [];
    const createdClients: HerdrSocketClient[] = [];
    const createdHuds: AgentHUD[] = [];

    const createClient = (sockPath: string): HerdrSocketClient => {
        const client = HerdrSocketClient.fromSocketPath(sockPath);
        client.on('error', () => {});
        createdClients.push(client);
        return client;
    };

    const createHud = (client: HerdrSocketClient, getSession: () => string): AgentHUD => {
        const hud = new AgentHUD(client, getSession);
        createdHuds.push(hud);
        return hud;
    };

    before(async () => {
        await assertUnixSocketSupported(getTestSocketDir());
    });

    beforeEach((done) => {
        resetMockState();
        receivedCommands = [];
        activeSockets.clear();
        currentMockAgents = [
            { id: 'agent-1', name: 'Claude-Worker', status: 'running' },
            { id: 'agent-2', name: 'Agy-Worker', status: 'idle' }
        ];

        tempSockPath = makeTestSocketPath(getTestSocketDir(), `collie-hud-test-${Date.now()}-${Math.random().toString(36).substring(7)}.sock`);

        mockServer = net.createServer((socket) => {
            activeSockets.add(socket);
            socket.on('close', () => activeSockets.delete(socket));
            socket.on('error', () => {});
            socket.on('data', (data) => {
                const lines = data.toString().split('\n').filter(Boolean);
                for (const line of lines) {
                    try {
                        const msg = JSON.parse(line);
                        receivedCommands.push(msg);
                        if (!socket.destroyed) {
                            if (msg.method === 'events.subscribe') {
                                socket.write(JSON.stringify({ id: msg.id, result: { subscribed: true } }) + '\n');
                            } else if (msg.method === 'session.snapshot') {
                                socket.write(JSON.stringify({
                                    id: msg.id,
                                    result: {
                                        snapshot: {
                                            workspaces: [
                                                { workspace_id: 'ws-1', label: 'Primary', cwd: '/workspace/project', focused: true }
                                            ],
                                            agents: currentMockAgents
                                        }
                                    }
                                }) + '\n');
                            } else if (msg.method === 'pane.send_keys' || msg.method === 'pane.send_text' || msg.method === 'pane.send_input' || msg.method === 'agent.send_keys' || msg.method === 'agent.prompt') {
                                socket.write(JSON.stringify({ id: msg.id, result: { sent: true } }) + '\n');
                            }
                        }
                    } catch (e) {}
                }
            });
        });

        mockServer.once('error', (err) => done(err));
        mockServer.listen(tempSockPath, () => done());
    });

    afterEach(async () => {
        while (createdHuds.length > 0) {
            try {
                createdHuds.pop()!.dispose();
            } catch {}
        }
        while (createdClients.length > 0) {
            try {
                createdClients.pop()!.dispose();
            } catch {}
        }

        for (const sock of activeSockets) {
            try {
                sock.destroy();
            } catch (e) {}
        }
        activeSockets.clear();

        if (mockServer) {
            await new Promise<void>((resolve) => {
                mockServer.close(() => {
                    unlinkSocketIfNeeded(tempSockPath);
                    resolve();
                });
            });
        }
    });

    it('updates StatusBar HUD and tooltip when connected and receiving snapshots (H-01, H-02)', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        const hud = createHud(client, () => 'test-session');

        // Wait for connect & snapshot processing
        await new Promise((resolve) => setTimeout(resolve, 150));

        const statusBarItem = mockState.statusBarItems[0];
        expect(statusBarItem).to.not.be.undefined;
        expect(statusBarItem.visible).to.be.true;

        // 1 working, 1 idle
        expect(statusBarItem.text).to.include('1 Working');

        // Check rich markdown tooltip
        expect(statusBarItem.tooltip).to.not.be.undefined;
        const tooltip = statusBarItem.tooltip as any;
        expect(tooltip.isTrusted).to.be.false;
        const tooltipText = tooltip.value || '';
        expect(tooltipText).to.include('Herdr Agents (2 active)');
        expect(tooltipText).to.include('Claude-Worker');
        expect(tooltipText).to.include('Agy-Worker');

        hud.dispose();
        client.dispose();
    });

    it('sanitizes malicious agent names and status text in tooltip (CRIT-01)', async () => {
        currentMockAgents = [
            { 
                id: 'agent-malicious', 
                name: 'Evil | Agent\n[Click Me](command:workbench.action.terminal.sendSequence)', 
                status: 'waiting | `malicious`' 
            }
        ];

        const client = createClient(tempSockPath);
        client.connect();

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 150));

        const statusBarItem = mockState.statusBarItems[0];
        const tooltip = statusBarItem.tooltip as any;
        expect(tooltip.isTrusted).to.be.false;
        const tooltipText = tooltip.value || '';

        // Verify pipes are escaped and newlines / command brackets removed
        expect(tooltipText).to.include('Evil \\| Agent');
        expect(tooltipText).to.not.include('\n[Click Me]');
        expect(tooltipText).to.include("'malicious'");
        expect(tooltipText).to.not.include('`malicious`');

        hud.dispose();
        client.dispose();
    });

    it('displays Alert in StatusBar and triggers interactive popup on agent.blocked (H-01, H-03)', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        mockState.warningMessageResponse = 'Approve (y)';

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Update server mock agents to reflect blocked status on subsequent snapshot refresh
        currentMockAgents = [
            { id: 'agent-1', name: 'Claude-Worker', status: 'blocked' },
            { id: 'agent-2', name: 'Agy-Worker', status: 'idle' }
        ];

        // Push agent.blocked event from server
        for (const sock of activeSockets) {
            if (!sock.destroyed) {
                sock.write(JSON.stringify({
                    event: 'agent.blocked',
                    pane_id: 'agent-1',
                    name: 'Claude-Worker',
                    agent_status: 'blocked'
                }) + '\n');
            }
        }

        // Wait for event and refresh processing
        await new Promise((resolve) => setTimeout(resolve, 200));

        // Status bar should highlight waiting state
        const statusBarItem = mockState.statusBarItems[0];
        expect(statusBarItem.text).to.include('Waiting');

        // Warning notification should have been shown
        expect(mockState.lastWarningMessage).to.not.be.undefined;
        expect(mockState.lastWarningMessage?.message).to.include("Agent 'Claude-Worker' requires input / confirmation");
        expect(mockState.lastWarningMessage?.items).to.include('Approve (y)');
        expect(mockState.lastWarningMessage?.items).to.include('Deny (n)');
        expect(mockState.lastWarningMessage?.items).to.include('Quick Reply...');

        // Verify that ['y', 'enter'] was sent to pane.send_keys
        const sendInputCalls = receivedCommands.filter(c => c.method === 'pane.send_keys' || c.method === 'pane.send_text' || c.method === 'pane.send_input');
        expect(sendInputCalls.length).to.be.at.least(1);
        const lastCall = sendInputCalls[sendInputCalls.length - 1];
        expect(lastCall.method).to.equal('pane.send_keys');
        expect(lastCall.params.keys).to.deep.equal(['y', 'enter']);
        expect(lastCall.params.pane_id).to.equal('agent-1');

        hud.dispose();
        client.dispose();
    });

    it('sends n and enter to agent pane when Deny (n) is selected (H-04)', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        mockState.warningMessageResponse = 'Deny (n)';

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 100));

        currentMockAgents = [
            { id: 'agent-1', name: 'Claude-Worker', status: 'blocked' }
        ];

        for (const sock of activeSockets) {
            if (!sock.destroyed) {
                sock.write(JSON.stringify({
                    event: 'agent.blocked',
                    pane_id: 'agent-1',
                    name: 'Claude-Worker',
                    agent_status: 'blocked'
                }) + '\n');
            }
        }

        await new Promise((resolve) => setTimeout(resolve, 200));

        const sendInputCalls = receivedCommands.filter(c => c.method === 'pane.send_keys' || c.method === 'pane.send_text' || c.method === 'pane.send_input');
        expect(sendInputCalls.length).to.be.at.least(1);
        const lastCall = sendInputCalls[sendInputCalls.length - 1];
        expect(lastCall.method).to.equal('pane.send_keys');
        expect(lastCall.params.keys).to.deep.equal(['n', 'enter']);

        hud.dispose();
        client.dispose();
    });

    it('sends text and enter to agent pane when Quick Reply is submitted', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        mockState.warningMessageResponse = 'Quick Reply...';
        mockState.inputBoxResponse = 'proceed with build';

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 100));

        currentMockAgents = [
            { id: 'agent-1', name: 'Claude-Worker', status: 'blocked' }
        ];

        for (const sock of activeSockets) {
            if (!sock.destroyed) {
                sock.write(JSON.stringify({
                    event: 'agent.blocked',
                    pane_id: 'agent-1',
                    name: 'Claude-Worker',
                    agent_status: 'blocked'
                }) + '\n');
            }
        }

        await new Promise((resolve) => setTimeout(resolve, 200));

        const sendInputCalls = receivedCommands.filter(c => c.method === 'pane.send_keys' || c.method === 'pane.send_text' || c.method === 'pane.send_input');
        expect(sendInputCalls.length).to.be.at.least(1);
        const lastCall = sendInputCalls[sendInputCalls.length - 1];
        expect(lastCall.method).to.equal('pane.send_input');
        expect(lastCall.params.text).to.equal('proceed with build');
        expect(lastCall.params.keys).to.deep.equal(['enter']);

        hud.dispose();
        client.dispose();
    });

    it('resets status bar when socket disconnects (H-01)', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Close server-side socket to trigger client disconnect event
        for (const sock of activeSockets) {
            sock.destroy();
        }
        await new Promise((resolve) => setTimeout(resolve, 100));

        const statusBarItem = mockState.statusBarItems[0];
        expect(statusBarItem.text).to.equal('$(hubot) Herdr');

        hud.dispose();
        client.dispose();
    });

    it('triggers attachWorkspace with unique agent ID and display name on Focus Terminal for same-named agents', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        mockState.warningMessageResponse = 'Focus Terminal';

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Two agents with the exact same name 'agy' in the same workspace
        currentMockAgents = [
            { id: 'pane-1', name: 'agy', status: 'blocked', workspace_id: 'ws-1' },
            { id: 'pane-2', name: 'agy', status: 'running', workspace_id: 'ws-1' }
        ];

        // Trigger blocked notification for pane-1
        for (const sock of activeSockets) {
            if (!sock.destroyed) {
                sock.write(JSON.stringify({
                    event: 'agent.blocked',
                    pane_id: 'pane-1',
                    name: 'agy',
                    agent_status: 'blocked',
                    workspace_id: 'ws-1'
                }) + '\n');
            }
        }

        await new Promise((resolve) => setTimeout(resolve, 200));

        // Verify that attachWorkspace was invoked with pane-1 id
        const attachCalls = mockState.executedCommands.filter(c => c.command === 'herdr-collie.attachWorkspace');
        expect(attachCalls.length).to.be.at.least(1);
        const lastAttach = attachCalls[attachCalls.length - 1];
        expect(lastAttach.args[0]).to.equal('pane-1');
        expect(lastAttach.args[1]).to.be.true; // isAgent
        expect(lastAttach.args[2]).to.include('agy');
        expect(lastAttach.args[3]).to.equal('test-session');
        expect(lastAttach.args[4]).to.equal('ws-1');

        hud.dispose();
        client.dispose();
    });

    it('updates onDidChangeBlockedCount and Activity Bar treeView badge when agent blocks and resumes', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        const hud = createHud(client, () => 'test-session');
        const treeView = mockVscode.window.createTreeView('herdr-collie.agents');

        let lastEventCount = -1;
        hud.onDidChangeBlockedCount((count: number) => {
            lastEventCount = count;
            if (count > 0) {
                treeView.badge = {
                    value: count,
                    tooltip: `${count} agents waiting for confirmation`
                };
            } else {
                treeView.badge = undefined;
            }
        });

        await new Promise((resolve) => setTimeout(resolve, 100));

        // Initially no agents are blocked
        expect(hud.getBlockedCount()).to.equal(0);
        expect(treeView.badge).to.be.undefined;

        // Change server mock to have 2 blocked agents
        currentMockAgents = [
            { id: 'agent-1', name: 'Claude-Worker', status: 'blocked' },
            { id: 'agent-2', name: 'Agy-Worker', status: 'waiting' }
        ];

        // Trigger refresh
        await hud.refresh();

        expect(hud.getBlockedCount()).to.equal(2);
        expect(lastEventCount).to.equal(2);
        expect(treeView.badge).to.not.be.undefined;
        expect(treeView.badge?.value).to.equal(2);
        expect(treeView.badge?.tooltip).to.include('2 agents waiting');

        // Resume agents (e.g. approved)
        currentMockAgents = [
            { id: 'agent-1', name: 'Claude-Worker', status: 'running' },
            { id: 'agent-2', name: 'Agy-Worker', status: 'idle' }
        ];

        await hud.refresh();

        expect(hud.getBlockedCount()).to.equal(0);
        expect(lastEventCount).to.equal(0);
        expect(treeView.badge).to.be.undefined;

        hud.dispose();
        client.dispose();
    });

    it('offers to send remaining errors back to agent in prompt mode when working -> done with errors', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'prompt');
        mockState.warningMessageResponse = 'Send Errors to Agent (2)';

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Simulate 2 compiler errors in workspace
        const fileUri = mockVscode.Uri.file('/workspace/project/src/service.ts');
        mockState.workspaceDiagnostics = [
            [
                fileUri,
                [
                    new mockVscode.Diagnostic(new mockVscode.Range(10, 0, 10, 5), 'Type string is not assignable to number', mockVscode.DiagnosticSeverity.Error),
                    new mockVscode.Diagnostic(new mockVscode.Range(24, 0, 24, 5), 'Missing return statement', mockVscode.DiagnosticSeverity.Error)
                ]
            ]
        ];

        // Transition agent-1 from running -> done
        currentMockAgents = [
            { id: 'agent-1', name: 'Claude-Worker', status: 'done', workspace_id: 'ws-1' },
            { id: 'agent-2', name: 'Agy-Worker', status: 'idle', workspace_id: 'ws-1' }
        ];

        await hud.refresh();
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(mockState.lastWarningMessage).to.not.be.undefined;
        expect(mockState.lastWarningMessage?.message).to.include("Agent 'Claude-Worker' finished, but 2 error(s) remain in workspace.");
        expect(mockState.lastWarningMessage?.items).to.include('Send Errors to Agent (2)');

        const promptCalls = receivedCommands.filter(c => c.method === 'agent.prompt');
        expect(promptCalls.length).to.equal(1);
        expect(promptCalls[0].params.target).to.equal('agent-1');
        expect(promptCalls[0].params.text).to.include('Type string is not assignable to number');
        expect(promptCalls[0].params.text).to.include('Missing return statement');

        hud.dispose();
        client.dispose();
    });

    it('automatically dispatches errors up to maxRetries in auto mode and trips circuit breaker on exhaustion', async () => {
        const client = createClient(tempSockPath);
        client.connect();

        mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'auto');
        mockState.configurations.set('herdr-collie.agentHUD.autoVerifyMaxRetries', 2);

        const hud = createHud(client, () => 'test-session');
        await new Promise((resolve) => setTimeout(resolve, 100));

        const fileUri = mockVscode.Uri.file('/workspace/project/src/service.ts');
        mockState.workspaceDiagnostics = [
            [
                fileUri,
                [new mockVscode.Diagnostic(new mockVscode.Range(5, 0, 5, 10), 'Syntax error', mockVscode.DiagnosticSeverity.Error)]
            ]
        ];

        // 1st completion: working -> done (should trigger Auto-Verify 1/2)
        currentMockAgents = [{ id: 'agent-1', name: 'Claude-Worker', status: 'done', workspace_id: 'ws-1' }];
        await hud.refresh();
        await new Promise((resolve) => setTimeout(resolve, 80));

        expect(hud.getAutoVerifyRetryCount('agent-1')).to.equal(1);
        let promptCalls = receivedCommands.filter(c => c.method === 'agent.prompt');
        expect(promptCalls.length).to.equal(1);
        expect(promptCalls[0].params.target).to.equal('agent-1');
        expect(promptCalls[0].params.text).to.include('[Auto-Verify Loop 1/2]');

        // Agent resumes working, then finishes 2nd time with error still present (should trigger Auto-Verify 2/2)
        currentMockAgents = [{ id: 'agent-1', name: 'Claude-Worker', status: 'running', workspace_id: 'ws-1' }];
        await hud.refresh();
        currentMockAgents = [{ id: 'agent-1', name: 'Claude-Worker', status: 'done', workspace_id: 'ws-1' }];
        await hud.refresh();
        await new Promise((resolve) => setTimeout(resolve, 80));

        expect(hud.getAutoVerifyRetryCount('agent-1')).to.equal(2);
        promptCalls = receivedCommands.filter(c => c.method === 'agent.prompt');
        expect(promptCalls.length).to.equal(2);
        expect(promptCalls[1].params.target).to.equal('agent-1');
        expect(promptCalls[1].params.text).to.include('[Auto-Verify Loop 2/2]');

        // Agent resumes working, then finishes 3rd time with error STILL present -> circuit breaker trips!
        mockState.warningMessageResponse = 'Dismiss';
        currentMockAgents = [{ id: 'agent-1', name: 'Claude-Worker', status: 'running', workspace_id: 'ws-1' }];
        await hud.refresh();
        currentMockAgents = [{ id: 'agent-1', name: 'Claude-Worker', status: 'done', workspace_id: 'ws-1' }];
        await hud.refresh();
        await new Promise((resolve) => setTimeout(resolve, 80));

        // Counter reset and no 3rd auto-prompt sent; escalated to warning message
        expect(hud.getAutoVerifyRetryCount('agent-1')).to.equal(0);
        promptCalls = receivedCommands.filter(c => c.method === 'agent.prompt');
        expect(promptCalls.length).to.equal(2);
        expect(mockState.lastWarningMessage?.message).to.include("Agent 'Claude-Worker' finished, but 1 error(s) remain in workspace.");

        hud.dispose();
        client.dispose();
    });

    it('tracks working -> done and working -> error transitions end-to-end across StatusBar, jumpToNextAttention, and acknowledgeAgent', async () => {
        const errorsShown: Array<{ message: string; items: string[] }> = [];
        const origShowError = mockVscode.window.showErrorMessage;
        (mockVscode.window as any).showErrorMessage = async (msg: string, ...items: string[]) => {
            errorsShown.push({ message: msg, items });
            return undefined;
        };

        const client = createClient(tempSockPath);
        client.connect();

        const hud = createHud(client, () => 'test-session');
        try {
            await new Promise((resolve) => setTimeout(resolve, 120));

            // Initial snapshot has agent-1 running, agent-2 idle -> set agent-2 running too
            currentMockAgents = [
                { id: 'agent-1', name: 'Claude-Worker', status: 'running', workspace_id: 'ws-1' },
                { id: 'agent-2', name: 'Agy-Worker', status: 'running', workspace_id: 'ws-1' }
            ];
            await hud.refresh();
            expect(hud.getUrgentCount()).to.equal(0);

            // Transition agent-1 working -> error, agent-2 working -> done
            currentMockAgents = [
                { id: 'agent-1', name: 'Claude-Worker', status: 'error', status_message: 'Tests failed', workspace_id: 'ws-1' },
                { id: 'agent-2', name: 'Agy-Worker', status: 'done', workspace_id: 'ws-1' }
            ];
            await hud.refresh();
            await new Promise((resolve) => setTimeout(resolve, 80));

            const statusBarItem = mockState.statusBarItems[0];
            expect(statusBarItem.text).to.equal('$(error) 1 Error • $(pass-filled) 1 Done');
            expect(statusBarItem.backgroundColor?.id).to.equal('statusBarItem.errorBackground');
            expect(hud.getUrgentCount()).to.equal(1);
            expect(hud.getAttentionSummary()).to.deep.equal({
                blockedCount: 0,
                errorCount: 1,
                urgentCount: 1,
                unreadDoneCount: 1,
                totalAttentionCount: 2
            });
            expect(errorsShown).to.have.lengthOf(1);
            expect(errorsShown[0].message).to.include('Tests failed');

            // jumpToNextAttention picks Tier 1 error first, then Tier 2 unreadDone
            const jump1 = await hud.jumpToNextAttention();
            expect(jump1?.agent.id).to.equal('agent-1');
            expect(jump1?.reason).to.equal('error');

            expect(hud.acknowledgeAgent('agent-1')).to.be.true;
            expect(hud.getUrgentCount()).to.equal(0);
            expect(statusBarItem.text).to.equal('$(pass-filled) 1 Done');
            expect(statusBarItem.backgroundColor).to.be.undefined;

            const jump2 = await hud.jumpToNextAttention();
            expect(jump2?.agent.id).to.equal('agent-2');
            expect(jump2?.reason).to.equal('unreadDone');

            expect(hud.acknowledgeAgent('agent-2')).to.be.true;
            expect(hud.getAttentionSummary().totalAttentionCount).to.equal(0);
            expect(statusBarItem.text).to.include('1 Idle');
        } finally {
            mockVscode.window.showErrorMessage = origShowError;
            hud.dispose();
            client.dispose();
        }
    });

    it('keeps fast Acknowledge on socket agent.error sticky across automatic 30ms snapshot refresh', async () => {
        const errorsShown: string[] = [];
        const origShowError = mockVscode.window.showErrorMessage;
        (mockVscode.window as any).showErrorMessage = async (msg: string) => {
            errorsShown.push(msg);
            return 'Acknowledge';
        };

        const client = createClient(tempSockPath);
        client.connect();

        const hud = createHud(client, () => 'test-session');
        try {
            await new Promise((resolve) => setTimeout(resolve, 120));

            currentMockAgents = [
                { id: 'agent-1', name: 'Claude-Worker', status: 'error', status_message: 'Crashed', workspace_id: 'ws-1' },
                { id: 'agent-2', name: 'Agy-Worker', status: 'idle', workspace_id: 'ws-1' }
            ];

            for (const sock of activeSockets) {
                if (!sock.destroyed) {
                    sock.write(JSON.stringify({
                        event: 'agent.error',
                        pane_id: 'agent-1',
                        name: 'Claude-Worker',
                        agent_status: 'error',
                        status_message: 'Crashed',
                        workspace_id: 'ws-1'
                    }) + '\n');
                }
            }

            // Wait past both the immediate toast Acknowledge and the 30ms scheduleEventRefresh
            await new Promise((resolve) => setTimeout(resolve, 150));

            expect(errorsShown).to.have.lengthOf(1);
            expect(hud.getUrgentCount()).to.equal(0);
            expect(hud.getAttentionSummary().errorCount).to.equal(0);
            expect(mockState.statusBarItems[0].text).to.include('1 Idle');
        } finally {
            mockVscode.window.showErrorMessage = origShowError;
            hud.dispose();
            client.dispose();
        }
    });
});
