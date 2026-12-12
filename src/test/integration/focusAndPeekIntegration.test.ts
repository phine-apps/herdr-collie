/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import cp = require('child_process');
import { AgentHUD } from '../../agentHUD';
import {
    AGENT_PEEK_SCHEME,
    AgentPeekProvider,
    buildAgentPeekUri
} from '../../agentPeekProvider';
import { registerSessionCommands } from '../../commands/sessionCommands';
import { CommandContext } from '../../commands/types';
import { recordNonProgrammaticCollieAttach } from '../../extension';
import { FocusHistory, FocusHistoryCoordinator } from '../../focusHistory';
import { HerdrSessionSnapshot, HerdrSocketClient } from '../../socketClient';
import { mockState, mockVscode, resetMockState } from '../helpers/mockVscode';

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
        const probePath = makeTestSocketPath(sockDir, `herdr-fp-probe-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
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

async function waitFor(
    predicate: () => boolean,
    timeoutMs: number = 3000,
    intervalMs: number = 15
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    if (!predicate()) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
}

function getLatestSetContextValue(key: string): unknown {
    for (let i = mockState.executedCommands.length - 1; i >= 0; i--) {
        const call = mockState.executedCommands[i];
        if (call.command === 'setContext' && call.args[0] === key) {
            return call.args[1];
        }
    }
    return undefined;
}

describe('Focus History & Actionable Peek End-to-End Integration Tests', function() {
    this.timeout(10000);

    let mockServer: net.Server | undefined;
    let tempSockDir = '';
    let tempSockPath = '';
    const activeSockets = new Set<net.Socket>();
    let receivedCommands: Array<{ id?: string; method?: string; params?: any }> = [];
    let currentSnapshot: HerdrSessionSnapshot = { workspaces: [], agents: [] };
    let subscribedAt = 0;

    let originalRegisterCommand: any;
    let patchedRegisterCommand = false;
    let originalExecFile: any;
    let registeredHandlers = new Map<string, (...args: any[]) => any>();

    const createdClients: HerdrSocketClient[] = [];
    const createdHuds: AgentHUD[] = [];
    const createdCoordinators: FocusHistoryCoordinator[] = [];
    const createdHistories: FocusHistory[] = [];
    const createdPeekProviders: AgentPeekProvider[] = [];
    const createdSubscriptions: Array<{ dispose: () => any }> = [];

    before(async () => {
        await assertUnixSocketSupported(getTestSocketDir());
    });

    beforeEach((done) => {
        resetMockState();
        receivedCommands = [];
        activeSockets.clear();
        currentSnapshot = { workspaces: [], agents: [] };
        subscribedAt = 0;
        registeredHandlers = new Map();

        originalRegisterCommand = (mockVscode.commands as any).registerCommand;
        patchedRegisterCommand = true;
        (mockVscode.commands as any).registerCommand = (commandId: string, handler: (...args: any[]) => any) => {
            registeredHandlers.set(commandId, handler);
            return { dispose: () => registeredHandlers.delete(commandId) };
        };
        originalExecFile = cp.execFile;

        tempSockDir = fs.mkdtempSync(path.join(getTestSocketDir(), 'cfp-'));
        tempSockPath = process.platform === 'win32'
            ? makeTestSocketPath(tempSockDir, `herdr-fp-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`)
            : path.join(tempSockDir, 'h.sock');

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
                        if (socket.destroyed) continue;

                        if (msg.method === 'events.subscribe') {
                            subscribedAt = Date.now();
                            socket.write(JSON.stringify({ id: msg.id, result: { subscribed: true } }) + '\n');
                        } else if (msg.method === 'session.snapshot') {
                            socket.write(JSON.stringify({
                                id: msg.id,
                                result: { snapshot: currentSnapshot }
                            }) + '\n');
                        } else if (
                            msg.method === 'pane.send_keys'
                            || msg.method === 'pane.send_text'
                            || msg.method === 'pane.send_input'
                            || msg.method === 'agent.send_keys'
                            || msg.method === 'agent.prompt'
                        ) {
                            socket.write(JSON.stringify({ id: msg.id, result: { sent: true } }) + '\n');
                        }
                    } catch {
                        // Ignore malformed JSON frames
                    }
                }
            });
        });

        mockServer.once('error', onStartupError);
        mockServer.listen(tempSockPath, () => {
            mockServer?.off('error', onStartupError);
            done();
        });

        function onStartupError(err: Error) {
            done(err);
        }
    });

    afterEach(async () => {
        if (patchedRegisterCommand) {
            patchedRegisterCommand = false;
            if (originalRegisterCommand !== undefined) {
                (mockVscode.commands as any).registerCommand = originalRegisterCommand;
            } else if (mockVscode.commands) {
                delete (mockVscode.commands as any).registerCommand;
            }
        }
        if (originalExecFile !== undefined) {
            (cp as any).execFile = originalExecFile;
        }

        while (createdSubscriptions.length > 0) {
            try { createdSubscriptions.pop()!.dispose(); } catch {}
        }
        while (createdCoordinators.length > 0) {
            try { createdCoordinators.pop()!.dispose(); } catch {}
        }
        while (createdPeekProviders.length > 0) {
            try { createdPeekProviders.pop()!.dispose(); } catch {}
        }
        while (createdHuds.length > 0) {
            try { createdHuds.pop()!.dispose(); } catch {}
        }
        while (createdClients.length > 0) {
            try { createdClients.pop()!.dispose(); } catch {}
        }
        while (createdHistories.length > 0) {
            try { createdHistories.pop()!.reset(); } catch {}
        }

        for (const sock of activeSockets) {
            try { sock.destroy(); } catch {}
        }
        activeSockets.clear();

        if (mockServer) {
            const serverToClose = mockServer;
            mockServer = undefined;
            await new Promise<void>((resolve) => {
                serverToClose.close(() => resolve());
            });
        }

        if (tempSockDir) {
            try {
                fs.rmSync(tempSockDir, { recursive: true, force: true });
            } catch {}
            tempSockDir = '';
            tempSockPath = '';
        }
    });

    const pushSocketEvent = (payload: Record<string, unknown>) => {
        const frame = JSON.stringify(payload) + '\n';
        for (const sock of activeSockets) {
            if (!sock.destroyed) {
                sock.write(frame);
            }
        }
    };

    const setupPipeline = () => {
        const sessionName = 'vscode';
        const client = HerdrSocketClient.fromSocketPath(tempSockPath);
        client.on('error', () => {});
        createdClients.push(client);

        const hud = new AgentHUD(client, () => sessionName);
        createdHuds.push(hud);

        const focusHistory = new FocusHistory();
        createdHistories.push(focusHistory);

        const syncFocusHistoryContext = () => {
            const summary = focusHistory.getSummary(sessionName);
            void Promise.resolve(
                mockVscode.commands.executeCommand('setContext', 'herdr-collie.canFocusBack', summary.canGoBack)
            ).catch(() => {});
            void Promise.resolve(
                mockVscode.commands.executeCommand('setContext', 'herdr-collie.canFocusForward', summary.canGoForward)
            ).catch(() => {});
        };

        const settledEvents: Array<{ sessionName: string; changed: boolean }> = [];
        const focusHistoryCoordinator = new FocusHistoryCoordinator(focusHistory, undefined, {
            onSettled: (settledSession, changed) => {
                settledEvents.push({ sessionName: settledSession, changed });
                if (changed && settledSession === sessionName) {
                    syncFocusHistoryContext();
                }
            }
        });
        createdCoordinators.push(focusHistoryCoordinator);

        const agentPeekProvider = new AgentPeekProvider({
            resolveAgentMetadata: (reqSession, agentId) => {
                if (reqSession !== sessionName) {
                    return undefined;
                }
                return hud.getLatestEnrichedAgents().find((a) => a.id === agentId);
            }
        });
        createdPeekProviders.push(agentPeekProvider);

        const attachCalls: Array<{
            target: string;
            isAgent: boolean;
            displayLabel: string;
            targetSession: string;
            targetWorkspaceId?: string;
            targetTabId?: string;
            sawProgrammaticLock: boolean;
            recordedWhileLocked: boolean;
        }> = [];
        const snapshotEvents: number[] = [];

        const fakeContext = { subscriptions: createdSubscriptions } as any;
        createdSubscriptions.push(
            mockVscode.workspace.registerTextDocumentContentProvider(AGENT_PEEK_SCHEME, agentPeekProvider),
            mockVscode.languages.registerCodeLensProvider({ scheme: AGENT_PEEK_SCHEME }, agentPeekProvider),
            mockVscode.workspace.onDidCloseTextDocument((doc) => {
                if (doc?.uri?.scheme === AGENT_PEEK_SCHEME) {
                    const remainingUris = mockVscode.workspace.textDocuments
                        .filter((d) => d !== doc && Boolean(d?.uri))
                        .map((d) => d.uri);
                    agentPeekProvider.handleDocumentClosed(doc.uri, remainingUris);
                }
            }),
            hud.onDidUpdateSnapshot(({ snapshot, agents, sessionName: snapSession }) => {
                snapshotEvents.push(Date.now());
                agentPeekProvider.syncAgentMetadata(snapSession, agents);
                if (snapSession === sessionName) {
                    focusHistoryCoordinator.scheduleSnapshot(snapshot, agents, snapSession);
                    syncFocusHistoryContext();
                }
            }),
            hud.onDidChangeAttentionState(() => {
                agentPeekProvider.syncAgentMetadata(sessionName, hud.getLatestEnrichedAgents());
            })
        );

        const commandCtx: CommandContext = {
            getActiveSidebarSession: () => sessionName,
            getSocketClient: () => client,
            refreshAllProviders: () => {},
            updateTreeViewDescriptions: () => {},
            openOrAttachTerminal: async (
                target: string,
                isAgent: boolean,
                displayLabel: string,
                targetSession: string,
                targetWorkspaceId?: string,
                targetTabId?: string
            ) => {
                const sawProgrammaticLock = focusHistory.isNavigatingProgrammatically(targetSession);
                const recordedWhileLocked = recordNonProgrammaticCollieAttach({
                    focusHistory,
                    focusHistoryCoordinator,
                    target,
                    isAgent,
                    displayLabel,
                    targetSession,
                    activeSidebarSession: sessionName,
                    targetWorkspaceId,
                    targetTabId,
                    activeSessionAgents: targetSession === sessionName ? hud.getLatestEnrichedAgents() : undefined,
                    onRecordedActiveSession: syncFocusHistoryContext
                });
                attachCalls.push({
                    target,
                    isAgent,
                    displayLabel,
                    targetSession,
                    targetWorkspaceId,
                    targetTabId,
                    sawProgrammaticLock,
                    recordedWhileLocked
                });
                return true;
            },
            sendToHerdr: async () => true,
            switchToSession: async () => {},
            performDeleteSession: async () => {},
            getActiveRepoRoot: async () => null,
            resolveMainRepoRoot: async () => null,
            loadWorktreeScorecards: async () => new Map(),
            activateWorktreeReviewTarget: async () => {},
            getAgentItems: () => [],
            sessionProvider: {} as any,
            agentProvider: {} as any,
            agentHUD: hud,
            reviewController: {} as any,
            reviewChangesProvider: {} as any,
            terminalShellMonitor: {} as any,
            getConflictRadar: () => undefined,
            focusHistory,
            focusHistoryCoordinator,
            agentPeekProvider,
            syncFocusHistoryContext
        };

        registerSessionCommands(fakeContext, commandCtx);
        syncFocusHistoryContext();

        return {
            sessionName,
            client,
            hud,
            focusHistory,
            focusHistoryCoordinator,
            agentPeekProvider,
            syncFocusHistoryContext,
            settledEvents,
            attachCalls,
            snapshotEvents
        };
    };

    it('records workspace attach, coalesces initial snapshot to ws-1:p1, shifts to ws-1:p2 after 250ms settle, and navigates Back/Forward with echo suppression', async () => {
        currentSnapshot = {
            workspaces: [
                { workspace_id: 'ws-1', label: 'Workspace One', focused: false }
            ],
            panes: [
                { pane_id: 'ws-1:p1', workspace_id: 'ws-1', cwd: '/workspace/ws-1', name: 'Claude-1', agent_status: 'running' },
                { pane_id: 'ws-1:p2', workspace_id: 'ws-1', cwd: '/workspace/ws-1', name: 'Codex-2', agent_status: 'idle' }
            ],
            agents: [
                { id: 'ws-1:p1', pane_id: 'ws-1:p1', name: 'Claude-1', status: 'running' },
                { id: 'ws-1:p2', pane_id: 'ws-1:p2', name: 'Codex-2', status: 'idle' }
            ]
        };

        const {
            sessionName,
            client,
            hud,
            focusHistory,
            focusHistoryCoordinator,
            syncFocusHistoryContext,
            settledEvents,
            attachCalls,
            snapshotEvents
        } = setupPipeline();

        try {
            client.connect();

            // Wait for initial connect refresh and events.subscribe ack cleanly
            await waitFor(
                () => client.isConnected
                    && subscribedAt > 0
                    && snapshotEvents.length >= 1
            );

            expect(focusHistory.getEntries(sessionName)).to.be.empty;
            expect(getLatestSetContextValue('herdr-collie.canFocusBack')).to.be.false;
            expect(getLatestSetContextValue('herdr-collie.canFocusForward')).to.be.false;

            // 1. Attach workspace ws-1 via recordNonProgrammaticCollieAttach
            const attachedWs = recordNonProgrammaticCollieAttach({
                focusHistory,
                focusHistoryCoordinator,
                target: 'ws-1',
                isAgent: false,
                displayLabel: 'Workspace One',
                targetSession: sessionName,
                activeSidebarSession: sessionName,
                targetWorkspaceId: 'ws-1',
                activeSessionAgents: hud.getLatestEnrichedAgents(),
                onRecordedActiveSession: syncFocusHistoryContext
            });
            expect(attachedWs).to.be.true;
            expect(focusHistory.getEntries(sessionName)).to.have.lengthOf(1);
            expect(focusHistory.getEntries(sessionName)[0].coalescedFromWorkspaceId).to.equal('ws-1');

            // 2. Socket pushes focus snapshot settling on ws-1:p1 -> upgrades ws-1 in-place
            currentSnapshot = {
                focused_workspace_id: 'ws-1',
                focused_pane_id: 'ws-1:p1',
                workspaces: [
                    { workspace_id: 'ws-1', label: 'Workspace One', focused: true }
                ],
                panes: [
                    { pane_id: 'ws-1:p1', workspace_id: 'ws-1', cwd: '/workspace/ws-1', focused: true, name: 'Claude-1', agent_status: 'running' },
                    { pane_id: 'ws-1:p2', workspace_id: 'ws-1', cwd: '/workspace/ws-1', focused: false, name: 'Codex-2', agent_status: 'idle' }
                ],
                agents: [
                    { id: 'ws-1:p1', pane_id: 'ws-1:p1', name: 'Claude-1', status: 'running' },
                    { id: 'ws-1:p2', pane_id: 'ws-1:p2', name: 'Codex-2', status: 'idle' }
                ]
            };
            pushSocketEvent({ event: 'pane.focused', pane_id: 'ws-1:p1', workspace_id: 'ws-1' });

            await waitFor(() => settledEvents.length >= 1, 3000);
            expect(settledEvents[0]).to.deep.equal({ sessionName: 'vscode', changed: true });
            const entriesAfterCoalesce = focusHistory.getEntries(sessionName);
            expect(entriesAfterCoalesce).to.have.lengthOf(1);
            expect(entriesAfterCoalesce[0]).to.include({
                target: 'ws-1:p1',
                isAgent: true,
                workspaceId: 'ws-1',
                coalescedFromWorkspaceId: 'ws-1',
                displayLabel: 'Claude-1 [Workspace One]',
                source: 'collie'
            });
            expect(getLatestSetContextValue('herdr-collie.canFocusBack')).to.be.false;
            expect(getLatestSetContextValue('herdr-collie.canFocusForward')).to.be.false;

            // 3. Socket shifts focus to ws-1:p2 -> after 250ms settle, pushes second entry and enables Back
            currentSnapshot = {
                ...currentSnapshot,
                focused_pane_id: 'ws-1:p2'
            };
            pushSocketEvent({ event: 'pane.focused', pane_id: 'ws-1:p2', workspace_id: 'ws-1' });

            await waitFor(() => settledEvents.length >= 2, 3000);
            expect(settledEvents[1]).to.deep.equal({ sessionName: 'vscode', changed: true });
            expect(focusHistory.getEntries(sessionName).map((e) => e.target)).to.deep.equal(['ws-1:p1', 'ws-1:p2']);
            expect(focusHistory.getSummary(sessionName)).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 2,
                cursor: 1
            });
            expect(getLatestSetContextValue('herdr-collie.canFocusBack')).to.be.true;
            expect(getLatestSetContextValue('herdr-collie.canFocusForward')).to.be.false;

            // 4. Run focusHistoryBack -> attaches ws-1:p1 under programmatic lock and starts 800ms echo window
            const backHandler = registeredHandlers.get('herdr-collie.focusHistoryBack');
            const forwardHandler = registeredHandlers.get('herdr-collie.focusHistoryForward');
            expect(backHandler).to.be.a('function');
            expect(forwardHandler).to.be.a('function');

            await backHandler!();
            expect(attachCalls).to.have.lengthOf(1);
            expect(attachCalls[0]).to.include({
                target: 'ws-1:p1',
                isAgent: true,
                displayLabel: 'Claude-1 [Workspace One]',
                targetSession: 'vscode',
                targetWorkspaceId: 'ws-1',
                sawProgrammaticLock: true,
                recordedWhileLocked: false
            });
            expect(focusHistory.isNavigatingProgrammatically(sessionName)).to.be.false;
            expect(focusHistory.getSummary(sessionName)).to.deep.equal({
                canGoBack: false,
                canGoForward: true,
                length: 2,
                cursor: 0
            });
            expect(getLatestSetContextValue('herdr-collie.canFocusBack')).to.be.false;
            expect(getLatestSetContextValue('herdr-collie.canFocusForward')).to.be.true;

            // Socket echoes ws-1:p1 focus back within 800ms window -> must NOT overwrite or clear Forward
            currentSnapshot = {
                ...currentSnapshot,
                focused_pane_id: 'ws-1:p1'
            };
            pushSocketEvent({ event: 'pane.focused', pane_id: 'ws-1:p1', workspace_id: 'ws-1' });

            await waitFor(() => settledEvents.length >= 3, 3000);
            expect(settledEvents[2]).to.deep.equal({ sessionName: 'vscode', changed: false });
            expect(focusHistory.getEntries(sessionName).map((e) => e.target)).to.deep.equal(['ws-1:p1', 'ws-1:p2']);
            expect(focusHistory.getSummary(sessionName)).to.deep.equal({
                canGoBack: false,
                canGoForward: true,
                length: 2,
                cursor: 0
            });
            expect(getLatestSetContextValue('herdr-collie.canFocusBack')).to.be.false;
            expect(getLatestSetContextValue('herdr-collie.canFocusForward')).to.be.true;

            // 5. Run focusHistoryForward -> attaches ws-1:p2 and updates context keys
            await forwardHandler!();
            expect(attachCalls).to.have.lengthOf(2);
            expect(attachCalls[1]).to.include({
                target: 'ws-1:p2',
                isAgent: true,
                displayLabel: 'Codex-2 [Workspace One]',
                targetSession: 'vscode',
                targetWorkspaceId: 'ws-1',
                sawProgrammaticLock: true,
                recordedWhileLocked: false
            });
            expect(focusHistory.getSummary(sessionName)).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 2,
                cursor: 1
            });
            expect(getLatestSetContextValue('herdr-collie.canFocusBack')).to.be.true;
            expect(getLatestSetContextValue('herdr-collie.canFocusForward')).to.be.false;
        } finally {
            focusHistoryCoordinator.dispose();
            hud.dispose();
            client.dispose();
        }
    });

    it('opens ANSI-stripped Peek document, updates header & CodeLenses live on socket agent.blocked, approves over socket with deferred refresh, and cleans up on close', async () => {
        currentSnapshot = {
            focused_workspace_id: 'w1',
            focused_pane_id: 'w1:p1',
            workspaces: [
                { workspace_id: 'w1', label: 'feat-auth', focused: true }
            ],
            panes: [
                { pane_id: 'w1:p1', workspace_id: 'w1', cwd: '/workspace/feat-auth', focused: true, name: 'claude', agent_status: 'working', status_message: 'Running unit tests' }
            ],
            agents: [
                {
                    id: 'w1:p1',
                    pane_id: 'w1:p1',
                    name: 'claude',
                    status: 'working',
                    status_message: 'Running unit tests'
                }
            ]
        };

        const cliReadCalls: Array<{ file: string; args: string[]; options: any }> = [];
        let cliReadOutput =
            '\x1b]7501;state=working\x07' +
            '\x1b[36mRunning unit tests...\x1b[0m\r\n' +
            '\x1b]0;claude\x1b\\' +
            '\x1b[32mStep 1 complete\x1b[0m\n';

        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            const options = typeof optionsOrCb === 'function' ? undefined : optionsOrCb;
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            cliReadCalls.push({ file, args: [...args], options });
            callback?.(null, cliReadOutput, '');
            return {} as any;
        };

        const {
            client,
            hud,
            agentPeekProvider,
            snapshotEvents
        } = setupPipeline();

        const peekChangedUris: string[] = [];
        let codeLensChangeCount = 0;
        createdSubscriptions.push(
            agentPeekProvider.onDidChange((uri) => peekChangedUris.push(uri.toString())),
            agentPeekProvider.onDidChangeCodeLenses(() => { codeLensChangeCount++; })
        );

        try {
            client.connect();
            await waitFor(
                () => client.isConnected
                    && subscribedAt > 0
                    && snapshotEvents.length >= 1
            );

            // 1. Open Peek via registered command -> canonical URI + stripped ANSI output
            const peekHandler = registeredHandlers.get('herdr-collie.peekAgentOutput');
            const approveHandler = registeredHandlers.get('herdr-collie.approveFromPeek');
            expect(peekHandler).to.be.a('function');
            expect(approveHandler).to.be.a('function');

            await peekHandler!('w1:p1');

            const canonicalUri = buildAgentPeekUri('vscode', 'w1:p1');
            expect(canonicalUri.toString()).to.equal('herdr-peek:///vscode/w1%3Ap1.log');
            expect(cliReadCalls).to.have.lengthOf(1);
            expect(cliReadCalls[0].file).to.equal('herdr');
            expect(cliReadCalls[0].args).to.deep.equal([
                '--session', 'vscode', 'agent', 'read', 'w1:p1',
                '--source', 'recent-unwrapped', '--lines', '50'
            ]);
            expect(cliReadCalls[0].options?.skipAutoStart).to.be.true;

            expect(mockState.openTextDocuments).to.have.lengthOf(1);
            const openedDoc = mockState.openTextDocuments[0];
            expect(openedDoc.uri.toString()).to.equal('herdr-peek:///vscode/w1%3Ap1.log');
            expect(mockState.activeTextEditor?.document).to.equal(openedDoc);

            const initialText = openedDoc.getText();
            expect(initialText).to.include('=== Herdr Agent Peek: claude (w1:p1) ===');
            expect(initialText).to.include('Session: vscode | Workspace: feat-auth | Status: 🟢 working | Lines: 50');
            expect(initialText).to.include('Message: Running unit tests');
            expect(initialText).to.include('Running unit tests...');
            expect(initialText).to.include('Step 1 complete');
            expect(initialText).to.not.include('\x1b');
            expect(initialText).to.not.include('7501');

            const initialLenses = agentPeekProvider.provideCodeLenses(openedDoc).map((l) => l.command?.command);
            expect(initialLenses).to.deep.equal([
                'herdr-collie.refreshPeekOutput',
                'herdr-collie.changePeekLines',
                'herdr-collie.replyFromPeek',
                'herdr-collie.focusFromPeek'
            ]);

            // 2. Socket emits agent.blocked (permission) & snapshot updates AgentHUD -> live tab header + CodeLens sync
            const changedBeforeBlocked = peekChangedUris.length;
            const lensesBeforeBlocked = codeLensChangeCount;

            currentSnapshot = {
                ...currentSnapshot,
                panes: [
                    {
                        pane_id: 'w1:p1',
                        workspace_id: 'w1',
                        cwd: '/workspace/feat-auth',
                        focused: true,
                        name: 'claude',
                        agent_status: 'blocked',
                        blocked_kind: 'permission',
                        status_message: 'Allow pnpm test?'
                    }
                ],
                agents: [
                    {
                        id: 'w1:p1',
                        pane_id: 'w1:p1',
                        name: 'claude',
                        status: 'blocked',
                        blocked_kind: 'permission',
                        status_message: 'Allow pnpm test?'
                    }
                ]
            };
            pushSocketEvent({
                event: 'agent.blocked',
                pane_id: 'w1:p1',
                name: 'claude',
                agent_status: 'blocked',
                blocked_kind: 'permission',
                status_message: 'Allow pnpm test?',
                workspace_id: 'w1'
            });

            await waitFor(
                () => agentPeekProvider.getCachedState(canonicalUri as any)?.agentSnapshot?.statusType === 'blocked'
                    && peekChangedUris.length > changedBeforeBlocked
                    && codeLensChangeCount > lensesBeforeBlocked,
                3000
            );

            expect(mockState.lastWarningMessage?.message).to.include("Agent 'claude' requires input / confirmation");
            const liveBlockedText = agentPeekProvider.provideTextDocumentContent(canonicalUri as any);
            expect(liveBlockedText).to.include('Status: 🔴 blocked:permission');
            expect(liveBlockedText).to.include('Message: Allow pnpm test?');

            const liveBlockedLenses = agentPeekProvider.provideCodeLenses(openedDoc);
            expect(liveBlockedLenses.map((l) => l.command?.title)).to.include('$(check) Approve (y)');
            expect(liveBlockedLenses.map((l) => l.command?.title)).to.include('$(close) Deny (n)');
            expect(liveBlockedLenses.map((l) => l.command?.command)).to.deep.equal([
                'herdr-collie.refreshPeekOutput',
                'herdr-collie.changePeekLines',
                'herdr-collie.replyFromPeek',
                'herdr-collie.approveFromPeek',
                'herdr-collie.denyFromPeek',
                'herdr-collie.focusFromPeek'
            ]);

            // 3. Approve from Peek -> sends ['y', 'enter'] via real HerdrSocketClient & triggers deferred Peek refresh
            const changedBeforeApprove = peekChangedUris.length;
            cliReadOutput = '\x1b[32mApproved! Resuming test run...\x1b[0m\n';

            await approveHandler!(canonicalUri);

            const sendKeyCalls = receivedCommands.filter((c) => c.method === 'pane.send_keys');
            expect(sendKeyCalls).to.have.lengthOf(1);
            expect(sendKeyCalls[0].params).to.deep.equal({
                pane_id: 'w1:p1',
                keys: ['y', 'enter']
            });
            expect(mockState.lastInformationMessage?.message).to.include("Approved tool execution for 'claude' (Sent 'y')");

            await waitFor(
                () => cliReadCalls.length >= 2 && peekChangedUris.length > changedBeforeApprove,
                3000
            );

            const refreshedText = agentPeekProvider.provideTextDocumentContent(canonicalUri as any);
            expect(refreshedText).to.include('Approved! Resuming test run...');
            expect(refreshedText).to.not.include('\x1b');

            // 4. Trigger onDidCloseTextDocument -> cache evicted & subsequent deferred refreshes skipped
            expect(agentPeekProvider.getCachedState(canonicalUri as any)).to.exist;
            const docIdx = mockState.openTextDocuments.indexOf(openedDoc);
            if (docIdx >= 0) {
                mockState.openTextDocuments.splice(docIdx, 1);
            }
            for (const listener of [...mockState.closeTextDocumentListeners]) {
                listener(openedDoc);
            }

            expect(agentPeekProvider.getCachedState(canonicalUri as any)).to.be.undefined;
            agentPeekProvider.scheduleDeferredRefresh(canonicalUri as any, 15);
            await new Promise((resolve) => setTimeout(resolve, 40));
            expect(cliReadCalls).to.have.lengthOf(2);
            expect(agentPeekProvider.getCachedState(canonicalUri as any)).to.be.undefined;
        } finally {
            agentPeekProvider.dispose();
            hud.dispose();
            client.dispose();
        }
    });
});
