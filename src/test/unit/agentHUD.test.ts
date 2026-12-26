/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import '../helpers/mockVscode';
import { resetMockState, mockState, mockVscode, MockUri, MockRange, MockDiagnostic, MockDiagnosticSeverity } from '../helpers/mockVscode';
import { classifyAgentStatus, parseAgents } from '../../parsers';
import { AgentHUD, AgentDoneEvent, escapeMarkdownTableCell, collectWorkspaceErrorsForAgent, formatAutoVerifyDiagnosticsPrompt } from '../../agentHUD';
import { HerdrSocketClient } from '../../socketClient';

describe('AgentHUD & Status Classification Unit Tests', () => {
    beforeEach(() => {
        resetMockState();
    });
    describe('classifyAgentStatus', () => {
        it('classifies working/running states', () => {
            const r1 = classifyAgentStatus('running');
            expect(r1.statusType).to.equal('working');
            expect(r1.isWorking).to.be.true;
            expect(r1.isBlocked).to.be.false;
            expect(r1.statusIcon).to.equal('🟢');

            const r2 = classifyAgentStatus('executing');
            expect(r2.statusType).to.equal('working');
            expect(r2.isWorking).to.be.true;
        });

        it('classifies blocked/waiting/needs_input states', () => {
            const r1 = classifyAgentStatus('blocked');
            expect(r1.statusType).to.equal('blocked');
            expect(r1.isBlocked).to.be.true;
            expect(r1.isWorking).to.be.false;
            expect(r1.statusIcon).to.equal('🔴');

            const r2 = classifyAgentStatus('needs_input');
            expect(r2.statusType).to.equal('blocked');
            expect(r2.isBlocked).to.be.true;

            const r3 = classifyAgentStatus('waiting');
            expect(r3.statusType).to.equal('blocked');
            expect(r3.isBlocked).to.be.true;
        });

        it('classifies done/completed states', () => {
            const r1 = classifyAgentStatus('done');
            expect(r1.statusType).to.equal('done');
            expect(r1.statusIcon).to.equal('⚪');
            expect(r1.isWorking).to.be.false;
            expect(r1.isBlocked).to.be.false;

            const r2 = classifyAgentStatus('completed');
            expect(r2.statusType).to.equal('done');
        });

        it('defaults unknown/idle states to idle', () => {
            const r1 = classifyAgentStatus('idle');
            expect(r1.statusType).to.equal('idle');
            expect(r1.statusIcon).to.equal('🟡');
            expect(r1.isWorking).to.be.false;
            expect(r1.isBlocked).to.be.false;

            const r2 = classifyAgentStatus('some_random_state');
            expect(r2.statusType).to.equal('idle');
            expect(r2.statusIcon).to.equal('🟡');
        });

        it('classifies error/failed/crashed states', () => {
            for (const raw of ['error', 'failed', 'failure', 'crashed']) {
                const res = classifyAgentStatus(raw);
                expect(res.statusType).to.equal('error');
                expect(res.statusIcon).to.equal('❌');
                expect(res.isError).to.be.true;
                expect(res.isWorking).to.be.false;
                expect(res.isBlocked).to.be.false;
            }
        });
    });

    describe('escapeMarkdownTableCell', () => {
        it('replaces newlines and carriage returns with spaces', () => {
            const input = 'Agent\nLine 2\r\nLine 3';
            expect(escapeMarkdownTableCell(input)).to.equal('Agent Line 2 Line 3');
        });

        it('escapes pipes and backslashes to preserve markdown table formatting', () => {
            const input = 'Worker | Injected | Cell';
            expect(escapeMarkdownTableCell(input)).to.equal('Worker \\| Injected \\| Cell');

            const backslashInput = 'Worker \\ Subpath | Injected';
            expect(escapeMarkdownTableCell(backslashInput)).to.equal('Worker \\\\ Subpath \\| Injected');
        });

        it('sanitizes backticks and brackets', () => {
            const input = '`Dangerous` [Click](command:action)';
            expect(escapeMarkdownTableCell(input)).to.equal("'Dangerous' Click(command:action)");
        });

        it('handles empty and whitespace strings gracefully', () => {
            expect(escapeMarkdownTableCell('')).to.equal('-');
            expect(escapeMarkdownTableCell('   ')).to.equal('-');
            expect(escapeMarkdownTableCell(undefined as any)).to.equal('-');
        });
    });

    describe('Socket Event Listener Lifecycle', () => {
        it('cleans up old socket listeners on updateSocketClient and dispose', () => {
            const registeredListeners: { [event: string]: Function[] } = {};
            const removedListeners: { [event: string]: Function[] } = {};

            const client1: any = {
                on: (event: string, fn: Function) => {
                    registeredListeners[event] = registeredListeners[event] || [];
                    registeredListeners[event].push(fn);
                },
                off: (event: string, fn: Function) => {
                    removedListeners[event] = removedListeners[event] || [];
                    removedListeners[event].push(fn);
                },
                getSnapshot: async () => null,
                isConnected: false
            };

            const client2: any = {
                on: () => {},
                off: () => {},
                getSnapshot: async () => null,
                isConnected: false
            };

            const hud = new AgentHUD(client1 as unknown as HerdrSocketClient, () => 'default');
            expect(registeredListeners['connect']).to.have.lengthOf(1);
            expect(registeredListeners['event']).to.have.lengthOf(1);
            expect(registeredListeners['disconnect']).to.have.lengthOf(1);
            expect(registeredListeners['error']).to.have.lengthOf(1);

            // Update to new client without triggering immediate refresh
            let c2SnapshotCalls = 0;
            client2.getSnapshot = async () => {
                c2SnapshotCalls++;
                return null;
            };
            hud.updateSocketClient(client2 as unknown as HerdrSocketClient, { refresh: false });
            expect(removedListeners['connect']).to.have.lengthOf(1);
            expect(removedListeners['event']).to.have.lengthOf(1);
            expect(removedListeners['disconnect']).to.have.lengthOf(1);
            expect(removedListeners['error']).to.have.lengthOf(1);
            expect(c2SnapshotCalls).to.equal(0);

            // Dispose
            hud.dispose();
        });
    });

    describe('Closed-Loop Diagnostics Verification (collectWorkspaceErrorsForAgent & formatAutoVerifyDiagnosticsPrompt)', () => {
        it('returns empty summary when no diagnostics exist', () => {
            const summary = collectWorkspaceErrorsForAgent();
            expect(summary.totalErrors).to.equal(0);
            expect(summary.fileCount).to.equal(0);
            expect(summary.problemsByFile).to.deep.equal({});
            expect(formatAutoVerifyDiagnosticsPrompt(summary)).to.equal('');
        });

        it('collects only Error-severity diagnostics and ignores Warnings/Hints', () => {
            const uri = MockUri.file('/workspace/app/src/index.ts');
            const errDiag = new MockDiagnostic(new MockRange(9, 0, 9, 10), "Cannot find name 'foo'.", MockDiagnosticSeverity.Error);
            const warnDiag = new MockDiagnostic(new MockRange(14, 0, 14, 5), 'Unused variable.', MockDiagnosticSeverity.Warning);
            const hintDiag = new MockDiagnostic(new MockRange(20, 0, 20, 5), 'Convert to const.', MockDiagnosticSeverity.Hint);

            mockState.workspaceDiagnostics = [[uri, [errDiag, warnDiag, hintDiag]]];

            const summary = collectWorkspaceErrorsForAgent('/workspace/app');
            expect(summary.totalErrors).to.equal(1);
            expect(summary.fileCount).to.equal(1);
            expect(summary.problemsByFile['src/index.ts']).to.deep.equal([
                { line: 10, severity: 'Error', message: "Cannot find name 'foo'." }
            ]);
        });

        it('scopes diagnostics to agent workspace CWD and excludes other worktrees', () => {
            const wtAUri = MockUri.file('/workspace/repo-wt-a/src/auth.ts');
            const wtBUri = MockUri.file('/workspace/repo-wt-b/src/billing.ts');
            const untitledUri = { scheme: 'untitled', fsPath: 'Untitled-1', path: 'Untitled-1' };

            mockState.workspaceDiagnostics = [
                [wtAUri, [new MockDiagnostic(new MockRange(4, 0, 4, 8), 'Type error in auth', MockDiagnosticSeverity.Error)]],
                [wtBUri, [new MockDiagnostic(new MockRange(11, 0, 11, 8), 'Type error in billing', MockDiagnosticSeverity.Error)]],
                [untitledUri, [new MockDiagnostic(new MockRange(0, 0, 0, 5), 'Untitled error', MockDiagnosticSeverity.Error)]]
            ];

            const summaryA = collectWorkspaceErrorsForAgent('/workspace/repo-wt-a');
            expect(summaryA.totalErrors).to.equal(1);
            expect(summaryA.fileCount).to.equal(1);
            expect(summaryA.problemsByFile).to.have.property('src/auth.ts');
            expect(summaryA.problemsByFile).to.not.have.property('src/billing.ts');
            expect(summaryA.problemsByFile).to.not.have.property('Untitled-1');

            const unscopedSummary = collectWorkspaceErrorsForAgent(undefined);
            expect(unscopedSummary.totalErrors).to.equal(2);
            expect(Object.keys(unscopedSummary.problemsByFile)).to.not.include('Untitled-1');
        });

        it('formats auto-verify prompt with loop iteration header when attempt and maxRetries are provided', () => {
            const uri = MockUri.file('/workspace/app/src/calc.ts');
            mockState.workspaceDiagnostics = [
                [uri, [new MockDiagnostic(new MockRange(2, 0, 2, 5), 'Expected 2 arguments, but got 1.', MockDiagnosticSeverity.Error)]]
            ];

            const summary = collectWorkspaceErrorsForAgent('/workspace/app');
            const promptPromptMode = formatAutoVerifyDiagnosticsPrompt(summary);
            expect(promptPromptMode).to.include('### `src/calc.ts`');
            expect(promptPromptMode).to.include('**Line 3** [Error]: Expected 2 arguments, but got 1.');
            expect(promptPromptMode).to.not.include('[Auto-Verify Loop');

            const promptAutoMode = formatAutoVerifyDiagnosticsPrompt(summary, 1, 2);
            expect(promptAutoMode).to.include('[Auto-Verify Loop 1/2]');
            expect(promptAutoMode).to.include('### `src/calc.ts`');
        });
    });

    describe('Agent Time-in-State & Latest Output Enrichment', () => {
        it('retains statusChangedAt across refreshes when statusType does not change and resets on transition', async () => {
            let currentSnapshot: any = {
                agents: [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', last_output: 'Step 1: analyzing' }
                ]
            };
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => currentSnapshot
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            await hud.refresh();

            const enriched1 = hud.enrichAgentsWithStateMetadata([
                {
                    id: 'w1:p1',
                    name: 'claude',
                    status: 'working',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false
                }
            ]);
            expect(enriched1[0].statusChangedAt).to.be.a('number');
            expect(enriched1[0].latestOutput).to.equal('Step 1: analyzing');

            const firstTimestamp = enriched1[0].statusChangedAt!;
            await new Promise(r => setTimeout(r, 15));

            // Refresh with same statusType ('working') -> timestamp should be preserved
            await hud.refresh();
            const enriched2 = hud.enrichAgentsWithStateMetadata([
                {
                    id: 'w1:p1',
                    name: 'claude',
                    status: 'working',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false
                }
            ]);
            expect(enriched2[0].statusChangedAt).to.equal(firstTimestamp);

            // Transition to 'blocked' with new output -> timestamp updates and notification includes latest output
            currentSnapshot = {
                agents: [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'blocked', last_output: 'Allow rm -rf dist? (y/n)' }
                ]
            };
            await hud.refresh();
            const enriched3 = hud.enrichAgentsWithStateMetadata([
                {
                    id: 'w1:p1',
                    name: 'claude',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true
                }
            ]);
            expect(enriched3[0].statusChangedAt).to.be.greaterThan(firstTimestamp);
            expect(enriched3[0].latestOutput).to.equal('Allow rm -rf dist? (y/n)');
            expect(mockState.lastWarningMessage?.message).to.include("Agent 'claude' requires input / confirmation");
            expect(mockState.lastWarningMessage?.message).to.include('Allow rm -rf dist? (y/n)');

            hud.dispose();
        });

        it('coalesces bursty socket event refreshes into a single getSnapshot call', async () => {
            const { EventEmitter } = require('events');
            const emitterClient: any = new EventEmitter();
            emitterClient.isConnected = true;
            let snapshotCalls = 0;
            const recordedMaxAges: number[] = [];
            emitterClient.getSnapshot = async (maxAgeMs: number = 0) => {
                snapshotCalls++;
                recordedMaxAges.push(maxAgeMs);
                return { agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'working' }] };
            };

            const hud = new AgentHUD(emitterClient as unknown as HerdrSocketClient, () => 'test-session');
            emitterClient.emit('event', { type: 'pane.output' });
            emitterClient.emit('event', { type: 'pane.output' });
            emitterClient.emit('event', { type: 'pane.output' });

            await new Promise(r => setTimeout(r, 70));
            expect(snapshotCalls).to.equal(1);
            expect(recordedMaxAges).to.deep.equal([150]);

            // Direct explicit refresh() must bypass short-lived cache (maxAgeMs = 0)
            await hud.refresh();
            expect(snapshotCalls).to.equal(2);
            expect(recordedMaxAges[1]).to.equal(0);

            hud.dispose();
        });

        it('clears prior session tracking state on updateSocketClient so same pane IDs do not misfire', async () => {
            mockState.configurations.set('herdr-collie.agentHUD.enableNotifications', true);

            const makeClient = (agents: any[]) => ({
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => ({ agents })
            }) as unknown as HerdrSocketClient;

            const sessionAClient = makeClient([
                { pane_id: 'w1:p1', name: 'claude-a', agent_status: 'working' }
            ]);
            const sessionBClient = makeClient([
                { pane_id: 'w1:p1', name: 'claude-b', agent_status: 'done' }
            ]);

            const hud = new AgentHUD(sessionAClient, () => 'session-a');
            try {
                await hud.refresh();
                expect(mockState.lastInformationMessage).to.be.undefined;

                // Switch to session B where pane w1:p1 is already done; must NOT fire completion notification from session A's working state
                hud.updateSocketClient(sessionBClient);
                await hud.refresh();
                expect(mockState.lastInformationMessage).to.be.undefined;
                expect((mockState.statusBarItems[0] as any)?.accessibilityInformation?.label).to.be.a('string');
            } finally {
                hud.dispose();
            }
        });

        it('drops stale in-flight refresh results that resolve after updateSocketClient()', async () => {
            let resolveStale!: (val: any) => void;
            const stalePromise = new Promise(resolve => { resolveStale = resolve; });

            const staleClient: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: () => stalePromise
            };
            const freshClient: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => ({ agents: [] })
            };

            const hud = new AgentHUD(staleClient as unknown as HerdrSocketClient, () => 'session-a');
            try {
                const inflight = hud.refresh();
                // While session-a snapshot is still pending, switch to session-b and settle session-b
                hud.updateSocketClient(freshClient as unknown as HerdrSocketClient, { refresh: true });
                await new Promise(r => setTimeout(r, 20));
                const textAfterFresh = mockState.statusBarItems[0].text;

                // Now resolve stale session-a response with a blocked agent -> must be ignored
                resolveStale({ agents: [{ pane_id: 'stale:p1', name: 'stale-bot', agent_status: 'blocked' }] });
                await inflight;

                expect(mockState.statusBarItems[0].text).to.equal(textAfterFresh);
                expect(mockState.statusBarItems[0].text).to.not.include('stale-bot');
            } finally {
                hud.dispose();
            }
        });

        it('ignores notification action if active session changed while notification was open', async () => {
            let resolveWarn!: (choice: string | undefined) => void;
            const origShowWarning = mockVscode.window.showWarningMessage;
            (mockVscode.window as any).showWarningMessage = async (msg: string, ...items: any[]) => {
                mockState.lastWarningMessage = { message: msg, items };
                if (msg.includes('requires input')) {
                    return await new Promise<string | undefined>(resolve => {
                        resolveWarn = resolve;
                    });
                }
                return undefined;
            };

            let currentSession = 'session-a';
            let sentKeysCalls = 0;
            const clientA: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                sendPaneKeys: async () => { sentKeysCalls++; },
                getSnapshot: async () => ({
                    agents: [{ pane_id: '0:0', name: 'claude-a', agent_status: 'blocked' }]
                })
            };
            const clientB: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                sendPaneKeys: async () => { sentKeysCalls++; },
                getSnapshot: async () => ({ agents: [] })
            };

            const hud = new AgentHUD(clientA as unknown as HerdrSocketClient, () => currentSession);
            try {
                await hud.refresh();
                // User switches to session-b while blocked notification for session-a is open
                currentSession = 'session-b';
                hud.updateSocketClient(clientB as unknown as HerdrSocketClient, { refresh: false });

                resolveWarn('Approve (y)');
                await new Promise(r => setTimeout(r, 20));

                expect(sentKeysCalls).to.equal(0);
                expect(mockState.lastWarningMessage?.message).to.include('Ignored action');
            } finally {
                mockVscode.window.showWarningMessage = origShowWarning;
                hud.dispose();
            }
        });

        it('falls back to CLI agent list in showHUDQuickPick() when disconnected and guards QuickPick actions on session switch', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const origCreateQuickPick = mockVscode.window.createQuickPick;

            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (args.includes('agent') && args.includes('list')) {
                    callback?.(null, JSON.stringify({
                        agents: [{ pane_id: '0:0', name: 'cli-agent', status: 'blocked', workspace_id: 'w1' }]
                    }), '');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            };

            let triggerBtnHandler: ((e: any) => Promise<void>) | undefined;
            let qpItems: any[] = [];
            (mockVscode.window as any).createQuickPick = () => ({
                title: '',
                placeholder: '',
                set items(val: any[]) { qpItems = val; },
                get items() { return qpItems; },
                selectedItems: [],
                onDidTriggerItemButton: (cb: any) => { triggerBtnHandler = cb; return { dispose: () => {} }; },
                onDidAccept: () => ({ dispose: () => {} }),
                onDidHide: () => ({ dispose: () => {} }),
                show: () => {},
                hide: () => {},
                dispose: () => {}
            });

            let currentSession = 'session-a';
            let sentKeysCalls = 0;
            const disconnectedClient: any = {
                on: () => {},
                off: () => {},
                isConnected: false,
                sendPaneKeys: async () => { sentKeysCalls++; },
                getSnapshot: async () => null
            };
            const clientB: any = { ...disconnectedClient };

            const hud = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => currentSession);
            try {
                await hud.showHUDQuickPick();
                expect(qpItems).to.have.lengthOf(1);
                expect(qpItems[0].agent.name).to.equal('cli-agent');

                // Switch session while QuickPick is open, then click Quick Approve (y) -> must be ignored cleanly
                currentSession = 'session-b';
                hud.updateSocketClient(clientB as unknown as HerdrSocketClient, { refresh: false });
                await triggerBtnHandler?.({
                    item: qpItems[0],
                    button: qpItems[0].buttons.find((b: any) => String(b.tooltip).includes('Quick Approve'))
                });
                expect(sentKeysCalls).to.equal(0);
                expect(mockState.lastWarningMessage?.message).to.include('Ignored action');
            } finally {
                cp.execFile = origExecFile;
                (mockVscode.window as any).createQuickPick = origCreateQuickPick;
                hud.dispose();
            }
        });

        it('awaits CLI sendKeysToAgent errors and reports failure instead of false success notification', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const origShowError = (mockVscode.window as any).showErrorMessage;
            const errorsShown: string[] = [];
            (mockVscode.window as any).showErrorMessage = async (msg: string) => {
                errorsShown.push(msg);
                return undefined;
            };

            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (args.includes('send-keys')) {
                    callback?.(new Error('pane gone'), '', 'pane gone');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            };

            const disconnectedClient: any = {
                on: () => {},
                off: () => {},
                isConnected: false,
                getSnapshot: async () => null
            };
            const hud = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => 'vscode');
            try {
                mockState.warningMessageResponse = 'Approve (y)';
                await (hud as any).triggerBlockedNotification({
                    id: 'w1:p1',
                    name: 'claude',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true
                });
                expect(errorsShown.some(m => m.includes("Failed to send input to 'claude'"))).to.be.true;
                expect(mockState.lastInformationMessage).to.be.undefined;
            } finally {
                cp.execFile = origExecFile;
                (mockVscode.window as any).showErrorMessage = origShowError;
                hud.dispose();
            }
        });

        it('populates workspaceCwd in AgentHUD CLI fallback without daemon auto-start and isolates auto-verify when workspaceCwd is missing', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const origSpawn = cp.spawn;
            const execCalls: string[][] = [];
            let spawnCalls = 0;

            (cp as any).spawn = () => {
                spawnCalls++;
                return { unref: () => {}, on: () => {} } as any;
            };
            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                execCalls.push(args);
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (args.includes('workspace') && args.includes('list')) {
                    callback?.(null, JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'wt-a' }] }), '');
                    return {} as any;
                }
                if (args.includes('pane') && args.includes('list')) {
                    callback?.(null, JSON.stringify({ panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', foreground_cwd: '/workspace/repo-wt-a' }] }), '');
                    return {} as any;
                }
                if (args.includes('agent') && args.includes('list')) {
                    callback?.(null, JSON.stringify({ agents: [{ pane_id: 'w1:p1', name: 'cli-agent', status: 'running', workspace_id: 'w1' }] }), '');
                    return {} as any;
                }
                callback?.(new Error('server_not_running'), '', 'error: server_not_running');
                return {} as any;
            };

            const disconnectedClient: any = {
                on: () => {},
                off: () => {},
                isConnected: false,
                getSnapshot: async () => null
            };
            const hud = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => 'vscode');
            try {
                // Direct parser fallback with explicit agent CWD
                const directParsed = parseAgents(JSON.stringify({
                    agents: [{ pane_id: 'w9:p1', name: 'direct', status: 'idle', workspace_cwd: '/workspace/direct-wt' }]
                }));
                expect(directParsed[0].workspaceCwd).to.equal('/workspace/direct-wt');

                // CLI fallback resolves workspaceCwd via workspace + pane lists and skips auto-start on errors
                const resolvedAgents = await (hud as any).fetchAgentsWithCliFallback();
                expect(execCalls.some(a => a.includes('workspace') && a.includes('list'))).to.be.true;
                expect(execCalls.some(a => a.includes('pane') && a.includes('list'))).to.be.true;
                expect(execCalls.some(a => a.includes('agent') && a.includes('list'))).to.be.true;
                expect(spawnCalls).to.equal(0);
                expect(resolvedAgents[0].workspaceCwd).to.equal('/workspace/repo-wt-a');

                // Auto-verify must NOT dispatch diagnostics from another worktree when agent.workspaceCwd is undefined
                mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'auto');
                mockState.workspaceDiagnostics = [
                    [MockUri.file('/workspace/other-wt/src/broken.ts'), [new MockDiagnostic(new MockRange(0, 0, 0, 5), 'Other worktree error', MockDiagnosticSeverity.Error)]]
                ];
                let sentPrompts = 0;
                const noCwdSocket: any = {
                    on: () => {},
                    off: () => {},
                    isConnected: true,
                    sendAgentPrompt: async () => { sentPrompts++; },
                    getSnapshot: async () => ({
                        workspaces: [{ workspace_id: 'w-no-cwd', label: 'NoCwd' }],
                        agents: []
                    })
                };
                const hudNoCwd = new AgentHUD(noCwdSocket as unknown as HerdrSocketClient, () => 'vscode');
                try {
                    noCwdSocket.getSnapshot = async () => ({
                        workspaces: [{ workspace_id: 'w-no-cwd', label: 'NoCwd' }],
                        agents: [{ pane_id: 'w-no-cwd:p1', name: 'isolated-agent', agent_status: 'running', workspace_id: 'w-no-cwd' }]
                    });
                    await hudNoCwd.refresh();
                    noCwdSocket.getSnapshot = async () => ({
                        workspaces: [{ workspace_id: 'w-no-cwd', label: 'NoCwd' }],
                        agents: [{ pane_id: 'w-no-cwd:p1', name: 'isolated-agent', agent_status: 'done', workspace_id: 'w-no-cwd' }]
                    });
                    await hudNoCwd.refresh();
                    await new Promise(r => setTimeout(r, 30));

                    expect(sentPrompts).to.equal(0);
                    expect(hudNoCwd.getAutoVerifyRetryCount('w-no-cwd:p1')).to.equal(0);
                } finally {
                    hudNoCwd.dispose();
                }
            } finally {
                cp.execFile = origExecFile;
                cp.spawn = origSpawn;
                hud.dispose();
            }
        });
    });

    describe('Attention Queue, OSC 7501 Notifications & onDidAgentDone', () => {
        const setMockActiveTerminal = (terminal: any): (() => void) => {
            const origDesc = Object.getOwnPropertyDescriptor(mockVscode.window, 'activeTerminal');
            Object.defineProperty(mockVscode.window, 'activeTerminal', {
                configurable: true,
                enumerable: true,
                writable: true,
                value: terminal
            });
            return () => {
                if (origDesc) {
                    Object.defineProperty(mockVscode.window, 'activeTerminal', origDesc);
                } else {
                    delete (mockVscode.window as any).activeTerminal;
                }
            };
        };

        it('tracks urgent count (blocked + error) separately from unreadDone and preserves getBlockedCount', async () => {
            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'blocker', agent_status: 'blocked', workspace_id: 'w1' },
                { pane_id: 'w1:p2', name: 'worker-err', agent_status: 'working', workspace_id: 'w1' },
                { pane_id: 'w1:p3', name: 'worker-done', agent_status: 'working', workspace_id: 'w1' }
            ];
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => ({ agents: currentAgents })
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            const blockedEvents: number[] = [];
            const urgentEvents: number[] = [];
            const attentionStateEvents: number[] = [];
            hud.onDidChangeBlockedCount(c => blockedEvents.push(c));
            hud.onDidChangeUrgentCount(c => urgentEvents.push(c));
            hud.onDidChangeAttentionState(() => attentionStateEvents.push(1));

            try {
                await hud.refresh();
                expect(hud.getBlockedCount()).to.equal(1);
                expect(hud.getUrgentCount()).to.equal(1);
                expect(blockedEvents).to.deep.equal([1]);
                expect(urgentEvents).to.deep.equal([1]);

                // Transition worker-err -> error, worker-done -> done (while unfocused)
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'blocker', agent_status: 'blocked', workspace_id: 'w1' },
                    { pane_id: 'w1:p2', name: 'worker-err', agent_status: 'error', workspace_id: 'w1' },
                    { pane_id: 'w1:p3', name: 'worker-done', agent_status: 'done', workspace_id: 'w1' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                // Blocked stays 1; urgent becomes 2 (1 blocked + 1 error); unreadDone is 1 (does NOT increment urgentCount)
                expect(hud.getBlockedCount()).to.equal(1);
                expect(hud.getUrgentCount()).to.equal(2);
                expect(urgentEvents).to.deep.equal([1, 2]);
                const summary = hud.getAttentionSummary();
                expect(summary).to.deep.equal({
                    blockedCount: 1,
                    errorCount: 1,
                    urgentCount: 2,
                    unreadDoneCount: 1,
                    totalAttentionCount: 3
                });
                expect(hud.getUnacknowledgedAgents().map(a => a.id)).to.deep.equal(['w1:p2', 'w1:p3']);
                expect(mockState.statusBarItems[0].text).to.equal('$(alert) 1 Waiting • $(error) 1 Error • $(pass-filled) 1 Done');
                expect(mockState.statusBarItems[0].backgroundColor?.id).to.equal('statusBarItem.errorBackground');
                expect(attentionStateEvents.length).to.be.at.least(1);

                // Acknowledge error only -> urgentCount drops to 1, unreadDone remains 1
                expect(hud.acknowledgeAgent('w1:p2')).to.be.true;
                expect(hud.getUrgentCount()).to.equal(1);
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(1);
                expect(mockState.statusBarItems[0].text).to.equal('$(alert) 1 Waiting • $(pass-filled) 1 Done');
                expect(mockState.statusBarItems[0].backgroundColor?.id).to.equal('statusBarItem.warningBackground');

                // Acknowledge all -> clears unreadDone as well (blocked remains until answered)
                expect(hud.acknowledgeAllAgents()).to.be.true;
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
                expect(hud.getUnacknowledgedAgents()).to.have.lengthOf(0);
            } finally {
                hud.dispose();
            }
        });

        it('tailors blocked notification message and buttons by blockedKind (question, auth, permission)', async () => {
            const warnings: Array<{ message: string; items: string[] }> = [];
            const origShowWarning = mockVscode.window.showWarningMessage;
            (mockVscode.window as any).showWarningMessage = async (msg: string, ...items: string[]) => {
                warnings.push({ message: msg, items });
                mockState.lastWarningMessage = { message: msg, items };
                return mockState.warningMessageResponse;
            };

            const sentInputs: Array<{ id: string; text: string; keys?: string[] }> = [];
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                sendPaneInput: async (id: string, text: string, keys?: string[]) => {
                    sentInputs.push({ id, text, keys });
                },
                getSnapshot: async () => null
            };
            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');

            try {
                // 1. question -> Quick Reply... and Focus Terminal only (no Approve (y))
                mockState.warningMessageResponse = 'Quick Reply...';
                mockState.inputBoxResponse = 'Postgres';
                await (hud as any).triggerBlockedNotification({
                    id: 'w1:p1',
                    name: 'claude',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    blockedKind: 'question',
                    statusMessage: 'Which database should I use?'
                });
                expect(warnings[0].message).to.include("❓ Agent 'claude' has a question:");
                expect(warnings[0].message).to.include('Which database should I use?');
                expect(warnings[0].items).to.deep.equal(['Quick Reply...', 'Focus Terminal']);
                expect(warnings[0].items).to.not.include('Approve (y)');
                expect(sentInputs).to.deep.equal([{ id: 'w1:p1', text: 'Postgres', keys: ['enter'] }]);

                // 2. auth -> Focus Terminal, Quick Reply...
                mockState.warningMessageResponse = undefined;
                await (hud as any).triggerBlockedNotification({
                    id: 'w1:p2',
                    name: 'codex',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    blockedKind: 'auth',
                    statusMessage: 'GitHub SSO expired'
                });
                expect(warnings[1].message).to.include("🔐 Agent 'codex' requires authentication:");
                expect(warnings[1].message).to.include('GitHub SSO expired');
                expect(warnings[1].items).to.deep.equal(['Focus Terminal', 'Quick Reply...']);

                // 3. permission / undefined -> preserves Approve/Deny/Quick Reply/Focus
                await (hud as any).triggerBlockedNotification({
                    id: 'w1:p3',
                    name: 'agy',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    blockedKind: 'permission',
                    latestOutput: 'Run npm test?'
                });
                expect(warnings[2].message).to.include("🤖 Agent 'agy' requires input / confirmation:");
                expect(warnings[2].items).to.deep.equal(['Approve (y)', 'Deny (n)', 'Quick Reply...', 'Focus Terminal']);
            } finally {
                mockVscode.window.showWarningMessage = origShowWarning;
                hud.dispose();
            }
        });

        it('handles live errors vs pre-existing errors and dedupes socket agent.error events', async () => {
            const { EventEmitter } = require('events');
            const errorsShown: Array<{ message: string; items: string[] }> = [];
            let errorResponse: string | undefined = undefined;
            const origShowError = mockVscode.window.showErrorMessage;
            (mockVscode.window as any).showErrorMessage = async (msg: string, ...items: string[]) => {
                errorsShown.push({ message: msg, items });
                return errorResponse;
            };

            let currentAgents: any[] = [
                { pane_id: 'w1:p0', name: 'pre-err', agent_status: 'error', status_message: 'Already broken' },
                { pane_id: 'w1:p1', name: 'live-err', agent_status: 'working' }
            ];
            const client: any = new EventEmitter();
            client.isConnected = true;
            client.getSnapshot = async () => ({ agents: currentAgents });

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            try {
                // Initial refresh: pre-existing error is silent, yet counted in urgentCount
                await hud.refresh();
                expect(errorsShown).to.have.lengthOf(0);
                expect(hud.getUrgentCount()).to.equal(1);

                // Live working -> error while unfocused fires showErrorMessage once with [Focus Terminal, Peek Output, Acknowledge]
                errorResponse = 'Acknowledge';
                currentAgents = [
                    { pane_id: 'w1:p0', name: 'pre-err', agent_status: 'error', status_message: 'Already broken' },
                    { pane_id: 'w1:p1', name: 'live-err', agent_status: 'error', status_message: 'Build crashed' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                expect(errorsShown).to.have.lengthOf(1);
                expect(errorsShown[0].message).to.include("❌ Agent 'live-err' encountered an error:");
                expect(errorsShown[0].message).to.include('Build crashed');
                expect(errorsShown[0].items).to.deep.equal(['Focus Terminal', 'Peek Output', 'Acknowledge']);
                // Clicking Acknowledge removed urgent count for live-err, leaving pre-err (1)
                expect(hud.getUrgentCount()).to.equal(1);

                // Test Peek Output action on socket agent.error event + deduplication
                errorResponse = 'Peek Output';
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:p2',
                    name: 'sock-err',
                    agent_status: 'error',
                    status_message: 'Exit code 2'
                });
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:p2',
                    name: 'sock-err',
                    agent_status: 'error',
                    status_message: 'Exit code 2'
                });
                await new Promise(r => setTimeout(r, 15));
                expect(errorsShown).to.have.lengthOf(2);
                expect(errorsShown[1].message).to.include('Exit code 2');
                expect(mockState.executedCommands.some(c =>
                    c.command === 'herdr-collie.peekAgentOutput' && c.args[0]?.targetId === 'w1:p2'
                )).to.be.true;
            } finally {
                mockVscode.window.showErrorMessage = origShowError;
                hud.dispose();
            }
        });

        it('handles done notifications, unreadDone persistence, session-switch abort, and focused terminal suppression', async () => {
            const infoShown: Array<{ message: string; items: string[] }> = [];
            const origShowInfo = mockVscode.window.showInformationMessage;
            (mockVscode.window as any).showInformationMessage = async (msg: string, ...items: string[]) => {
                infoShown.push({ message: msg, items });
                mockState.lastInformationMessage = { message: msg, items };
                return mockState.informationMessageResponse;
            };

            let currentSession = 'session-a';
            let currentSnapshot: any = {
                focused_workspace_id: 'w1',
                focused_pane_id: 'w1:p1',
                workspaces: [{ workspace_id: 'w1', label: 'repo', focused: true }],
                agents: [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' },
                    { pane_id: 'w2:p1', name: 'codex', agent_status: 'working', workspace_id: 'w2' }
                ]
            };
            const clientA: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => currentSnapshot
            };
            const clientB: any = { on: () => {}, off: () => {}, isConnected: true, getSnapshot: async () => ({ agents: [] }) };
            const hud = new AgentHUD(clientA as unknown as HerdrSocketClient, () => currentSession);
            const restoreTerminal = setMockActiveTerminal({ name: 'Herdr (session-a)', exitStatus: undefined });

            try {
                await hud.refresh();

                // w1:p1 finishes while actively focused in Herdr -> NO unreadDone, NO toast
                // w2:p1 finishes while unfocused -> unreadDone = 1, shows [Focus Terminal, Acknowledge]
                mockState.informationMessageResponse = undefined; // user ignores/closes toast
                currentSnapshot = {
                    focused_workspace_id: 'w1',
                    focused_pane_id: 'w1:p1',
                    workspaces: [{ workspace_id: 'w1', label: 'repo', focused: true }],
                    agents: [
                        { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1' },
                        { pane_id: 'w2:p1', name: 'codex', agent_status: 'done', workspace_id: 'w2' }
                    ]
                };
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                expect(infoShown).to.have.lengthOf(1);
                expect(infoShown[0].message).to.include("Agent 'codex' finished its task!");
                expect(infoShown[0].items).to.deep.equal(['Focus Terminal', 'Acknowledge']);
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(1);
                expect(hud.getUrgentCount()).to.equal(0);
                expect(mockState.statusBarItems[0].text).to.equal('$(pass-filled) 1 Done');
                expect(mockState.statusBarItems[0].backgroundColor).to.be.undefined;

                // Clicking Acknowledge on a done notification clears unreadDone without focusing terminal
                mockState.informationMessageResponse = 'Acknowledge';
                currentSnapshot = {
                    focused_workspace_id: 'w1',
                    focused_pane_id: 'w1:p1',
                    agents: [{ pane_id: 'w2:p1', name: 'codex', agent_status: 'working', workspace_id: 'w2' }]
                };
                await hud.refresh();
                currentSnapshot = {
                    focused_workspace_id: 'w1',
                    focused_pane_id: 'w1:p1',
                    agents: [{ pane_id: 'w2:p1', name: 'codex', agent_status: 'done', workspace_id: 'w2' }]
                };
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
                expect(mockState.executedCommands.filter(c => c.command === 'herdr-collie.attachWorkspace')).to.have.lengthOf(0);

                // Clicking Acknowledge on a pending done notification after session switch warns & aborts
                let resolveToast!: (choice: string | undefined) => void;
                (mockVscode.window as any).showInformationMessage = async (msg: string, ...items: string[]) => {
                    infoShown.push({ message: msg, items });
                    return await new Promise<string | undefined>(r => { resolveToast = r; });
                };

                currentSnapshot = {
                    focused_workspace_id: 'w1',
                    focused_pane_id: 'w1:p1',
                    agents: [{ pane_id: 'w2:p1', name: 'codex', agent_status: 'working', workspace_id: 'w2' }]
                };
                await hud.refresh();
                currentSnapshot = {
                    focused_workspace_id: 'w1',
                    focused_pane_id: 'w1:p1',
                    agents: [{ pane_id: 'w2:p1', name: 'codex', agent_status: 'done', workspace_id: 'w2' }]
                };
                await hud.refresh();

                currentSession = 'session-b';
                hud.updateSocketClient(clientB as unknown as HerdrSocketClient, { refresh: false });
                resolveToast('Acknowledge');
                await new Promise(r => setTimeout(r, 20));
                expect(mockState.lastWarningMessage?.message).to.include('Ignored action');
            } finally {
                restoreTerminal();
                mockVscode.window.showInformationMessage = origShowInfo;
                hud.dispose();
            }
        });

        it('emits onDidAgentDone cleanly and suppresses unreadDone/event during auto-verify retry', async () => {
            const doneEvents: AgentDoneEvent[] = [];
            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
            ];
            let sentPrompts = 0;
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                sendAgentPrompt: async () => { sentPrompts++; },
                getSnapshot: async () => ({
                    workspaces: [{ workspace_id: 'w1', label: 'app', cwd: '/workspace/app' }],
                    agents: currentAgents
                })
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            hud.onDidAgentDone(e => doneEvents.push(e));

            try {
                // 1. Auto-verify retry dispatches prompt -> NO unreadDone and NO onDidAgentDone
                mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'auto');
                mockState.workspaceDiagnostics = [
                    [MockUri.file('/workspace/app/src/a.ts'), [new MockDiagnostic(new MockRange(0, 0, 0, 1), 'Err 1', MockDiagnosticSeverity.Error)]]
                ];
                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                expect(sentPrompts).to.equal(1);
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
                expect(doneEvents).to.have.lengthOf(0);

                // 2. Clean completion after retry -> fires onDidAgentDone { diagnosticErrors: 0, autoVerifyPassed: true }
                mockState.workspaceDiagnostics = [];
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(1);
                expect(doneEvents).to.have.lengthOf(1);
                expect(doneEvents[0].diagnosticErrors).to.equal(0);
                expect(doneEvents[0].autoVerifyPassed).to.be.true;
                expect(doneEvents[0].sessionName).to.equal('default');

                // 3. Prompt mode with 2 errors -> fires onDidAgentDone { diagnosticErrors: 2, autoVerifyPassed: false } and marks unreadDone
                mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'prompt');
                mockState.warningMessageResponse = 'Send Errors to Agent (2)';
                mockState.workspaceDiagnostics = [
                    [
                        MockUri.file('/workspace/app/src/a.ts'),
                        [
                            new MockDiagnostic(new MockRange(0, 0, 0, 1), 'Err 1', MockDiagnosticSeverity.Error),
                            new MockDiagnostic(new MockRange(1, 0, 1, 1), 'Err 2', MockDiagnosticSeverity.Error)
                        ]
                    ]
                ];
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                expect(doneEvents).to.have.lengthOf(2);
                expect(doneEvents[1].diagnosticErrors).to.equal(2);
                expect(doneEvents[1].autoVerifyPassed).to.be.false;
                // Send Errors to Agent clicked -> acknowledged!
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
            } finally {
                hud.dispose();
            }
        });

        it('sorts showHUDQuickPick by priority, filters Quick Approve by blockedKind, and exposes Acknowledge button', async () => {
            const origCreateQuickPick = mockVscode.window.createQuickPick;
            let qpItems: any[] = [];
            let triggerBtnHandler: ((e: any) => Promise<void>) | undefined;
            (mockVscode.window as any).createQuickPick = () => ({
                title: '',
                placeholder: '',
                set items(val: any[]) { qpItems = val; },
                get items() { return qpItems; },
                selectedItems: [],
                onDidTriggerItemButton: (cb: any) => { triggerBtnHandler = cb; return { dispose: () => {} }; },
                onDidAccept: () => ({ dispose: () => {} }),
                onDidHide: () => ({ dispose: () => {} }),
                show: () => {},
                hide: () => {},
                dispose: () => {}
            });

            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'done-worker', agent_status: 'working', workspace_id: 'w1' },
                { pane_id: 'w1:p2', name: 'idle-worker', agent_status: 'idle', workspace_id: 'w1' },
                { pane_id: 'w1:p3', name: 'question-bot', agent_status: 'blocked', blocked_kind: 'question', status_message: 'Pick option', workspace_id: 'w1' },
                { pane_id: 'w1:p4', name: 'err-bot', agent_status: 'error', status_message: 'Test failed', workspace_id: 'w1' }
            ];
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => ({ agents: currentAgents })
            };
            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');

            try {
                await hud.refresh();
                currentAgents[0].agent_status = 'done';
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                await hud.showHUDQuickPick();
                expect(qpItems.map(i => i.agent.id)).to.deep.equal(['w1:p3', 'w1:p4', 'w1:p1', 'w1:p2']);

                // question-bot should NOT have Quick Approve (y) button
                expect(qpItems[0].buttons.some((b: any) => String(b.tooltip).includes('Quick Approve'))).to.be.false;
                // err-bot and unread done-worker should have Acknowledge button
                const errAckBtn = qpItems[1].buttons.find((b: any) => String(b.tooltip) === 'Acknowledge');
                expect(errAckBtn).to.not.be.undefined;
                expect(qpItems[2].buttons.some((b: any) => String(b.tooltip) === 'Acknowledge')).to.be.true;
                expect(qpItems[3].buttons.some((b: any) => String(b.tooltip) === 'Acknowledge')).to.be.false;

                // Trigger Acknowledge button on err-bot -> clears urgent error
                await triggerBtnHandler?.({ item: qpItems[1], button: errAckBtn });
                expect(hud.getUrgentCount()).to.equal(1); // only question-bot remains urgent
            } finally {
                (mockVscode.window as any).createQuickPick = origCreateQuickPick;
                hud.dispose();
            }
        });

        it('renders OSC 7501 status details in StatusBar tooltip and supports jumpToNextAttention and acknowledgeWorkspace', async () => {
            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'blocker', agent_status: 'blocked', blocked_kind: 'permission', workspace_id: 'w1' },
                { pane_id: 'w1:p2', name: 'worker-a', agent_status: 'working', progress: 65, workspace_id: 'w1' },
                { pane_id: 'w2:p1', name: 'worker-b', agent_status: 'working', workspace_id: 'w2' }
            ];
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => ({ agents: currentAgents })
            };
            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');

            try {
                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'blocker', agent_status: 'blocked', blocked_kind: 'permission', workspace_id: 'w1' },
                    { pane_id: 'w1:p2', name: 'worker-a', agent_status: 'working', progress: 65, workspace_id: 'w1' },
                    { pane_id: 'w2:p1', name: 'worker-b', agent_status: 'done', workspace_id: 'w2' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                const tooltip = mockState.statusBarItems[0].tooltip as any;
                expect(tooltip.isTrusted).to.be.false;
                expect(tooltip.value).to.include('blocked:permission');
                expect(tooltip.value).to.include('working 65%');
                expect(tooltip.value).to.include('done (unread)');

                // Cyclic jump: Tier 0 blocker -> Tier 2 worker-b -> Tier 0 blocker
                const j1 = await hud.jumpToNextAttention();
                expect(j1?.agent.id).to.equal('w1:p1');
                expect(j1?.reason).to.equal('blocked');
                expect(j1?.total).to.equal(2);

                const j2 = await hud.jumpToNextAttention();
                expect(j2?.agent.id).to.equal('w2:p1');
                expect(j2?.reason).to.equal('unreadDone');

                // acknowledgeWorkspace('w2') clears worker-b unreadDone
                expect(hud.acknowledgeWorkspace('w2')).to.be.true;
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
            } finally {
                hud.dispose();
            }
        });

        it('marks unreadDone and emits onDidChangeAttentionState + onDidAgentDone when auto-verify send fails asynchronously without firing contradictory done toast', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const origShowError = mockVscode.window.showErrorMessage;
            const origShowInfo = mockVscode.window.showInformationMessage;
            const errorsShown: string[] = [];
            const infoShown: string[] = [];
            (mockVscode.window as any).showErrorMessage = async (msg: string) => {
                errorsShown.push(msg);
                return undefined;
            };
            (mockVscode.window as any).showInformationMessage = async (msg: string) => {
                infoShown.push(msg);
                return undefined;
            };
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(new Error('cli fallback failed'), '', 'cli fallback failed');
                return {} as any;
            };

            const doneEvents: AgentDoneEvent[] = [];
            let stateChangeCalls = 0;
            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
            ];
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                sendAgentPrompt: async () => {
                    await new Promise(r => setTimeout(r, 10));
                    throw new Error('socket send failed');
                },
                getSnapshot: async () => ({ agents: currentAgents })
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            hud.onDidAgentDone(e => doneEvents.push(e));
            hud.onDidChangeAttentionState(() => stateChangeCalls++);

            try {
                mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'auto');
                mockState.workspaceDiagnostics = [
                    [MockUri.file('/workspace/app/src/a.ts'), [new MockDiagnostic(new MockRange(0, 0, 0, 1), 'Err 1', MockDiagnosticSeverity.Error)]]
                ];

                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 40));

                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(1);
                expect(stateChangeCalls).to.equal(1);
                expect(doneEvents).to.have.lengthOf(1);
                expect(doneEvents[0].diagnosticErrors).to.equal(1);
                expect(doneEvents[0].autoVerifyPassed).to.be.false;
                expect(errorsShown.some(m => m.includes("Failed to send diagnostic error(s) back to 'claude'."))).to.be.true;
                expect(infoShown.some(m => m.includes('finished its task!'))).to.be.false;
                expect(infoShown).to.have.lengthOf(0);
            } finally {
                cp.execFile = origExecFile;
                mockVscode.window.showErrorMessage = origShowError;
                mockVscode.window.showInformationMessage = origShowInfo;
                hud.dispose();
            }
        });

        it('checks Herdr Agent terminal focus strictly and acknowledges unread/error items on QuickPick accept', async () => {
            const origCreateQuickPick = mockVscode.window.createQuickPick;
            let qpItems: any[] = [];
            let acceptHandler: (() => Promise<void>) | undefined;
            let selectedItems: any[] = [];
            (mockVscode.window as any).createQuickPick = () => ({
                title: '',
                placeholder: '',
                set items(val: any[]) { qpItems = val; },
                get items() { return qpItems; },
                get selectedItems() { return selectedItems; },
                onDidTriggerItemButton: () => ({ dispose: () => {} }),
                onDidAccept: (cb: any) => { acceptHandler = cb; return { dispose: () => {} }; },
                onDidHide: () => ({ dispose: () => {} }),
                show: () => {},
                hide: () => {},
                dispose: () => {}
            });

            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' },
                { pane_id: 'w1:p2', name: 'codex', agent_status: 'working', workspace_id: 'w1' },
                { pane_id: 'w1:p3', name: 'auth-bot', agent_status: 'blocked', blocked_kind: 'auth', workspace_id: 'w1' }
            ];
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => ({ agents: currentAgents })
            };
            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'vscode');
            const restoreTerminal = setMockActiveTerminal({ name: 'Herdr Agent (vscode): claude', exitStatus: undefined });

            try {
                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1' },
                    { pane_id: 'w1:p2', name: 'codex', agent_status: 'done', workspace_id: 'w1' },
                    { pane_id: 'w1:p3', name: 'auth-bot', agent_status: 'blocked', blocked_kind: 'auth', workspace_id: 'w1' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));

                // claude was in active Herdr Agent terminal -> NOT unreadDone; codex -> unreadDone
                expect(hud.getUnacknowledgedAgents().map(a => a.id)).to.deep.equal(['w1:p2']);

                await hud.showHUDQuickPick();
                const authItem = qpItems.find(i => i.agent.id === 'w1:p3');
                expect(authItem.buttons.some((b: any) => String(b.tooltip).includes('Quick Approve'))).to.be.false;

                const codexItem = qpItems.find(i => i.agent.id === 'w1:p2');
                selectedItems = [codexItem];
                await acceptHandler?.();
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
                expect(mockState.executedCommands.some(c =>
                    c.command === 'herdr-collie.attachWorkspace' && c.args[0] === 'w1:p2'
                )).to.be.true;
            } finally {
                restoreTerminal();
                (mockVscode.window as any).createQuickPick = origCreateQuickPick;
                hud.dispose();
            }
        });

        it('keeps pre-30ms socket error Acknowledge sticky across subsequent snapshot refresh', async () => {
            const { EventEmitter } = require('events');
            const errorsShown: string[] = [];
            const origShowError = mockVscode.window.showErrorMessage;
            (mockVscode.window as any).showErrorMessage = async (msg: string) => {
                errorsShown.push(msg);
                return 'Acknowledge';
            };

            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' }
            ];
            const client: any = new EventEmitter();
            client.isConnected = true;
            client.getSnapshot = async () => ({ agents: currentAgents });

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            try {
                await hud.refresh();
                expect(hud.getUrgentCount()).to.equal(0);

                // Socket event fires while snapshot still reflects error on next 30ms refresh
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1' }
                ];
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:p1',
                    name: 'claude',
                    agent_status: 'error',
                    status_message: 'Crashed',
                    workspace_id: 'w1'
                });

                // Wait for Acknowledge handler (< 30ms) before scheduled 30ms refresh runs
                await new Promise(r => setTimeout(r, 5));
                expect(hud.getUrgentCount()).to.equal(0);

                // Wait past the 30ms scheduleEventRefresh window
                await new Promise(r => setTimeout(r, 60));
                expect(errorsShown).to.have.lengthOf(1);
                expect(hud.getUrgentCount()).to.equal(0);
                expect(hud.getAttentionSummary().errorCount).to.equal(0);
                expect(hud.getUnacknowledgedAgents()).to.have.lengthOf(0);
                const enriched = hud.enrichAgentsWithStateMetadata([
                    {
                        id: 'w1:p1',
                        name: 'claude',
                        status: 'error',
                        statusType: 'error',
                        statusIcon: '❌',
                        isWorking: false,
                        isBlocked: false,
                        isError: true,
                        workspaceId: 'w1'
                    }
                ]);
                expect(enriched[0].errorAcknowledged).to.be.true;
            } finally {
                mockVscode.window.showErrorMessage = origShowError;
                hud.dispose();
            }
        });

        it('does not permanently suppress error toast when socket event hits stale focus or disabled notifications, and silences pre-existing errors', async () => {
            const { EventEmitter } = require('events');
            const errorsShown: string[] = [];
            const origShowError = mockVscode.window.showErrorMessage;
            (mockVscode.window as any).showErrorMessage = async (msg: string) => {
                errorsShown.push(msg);
                return undefined;
            };

            let currentSnapshot: any = {
                focused_workspace_id: 'w1',
                focused_pane_id: 'w1:p1',
                agents: [
                    { pane_id: 'w1:p0', name: 'pre-err', agent_status: 'error', workspace_id: 'w2' },
                    { pane_id: 'w1:p1', name: 'focused-err', agent_status: 'working', workspace_id: 'w1' },
                    { pane_id: 'w1:p2', name: 'muted-err', agent_status: 'working', workspace_id: 'w2' }
                ]
            };
            const client: any = new EventEmitter();
            client.isConnected = true;
            client.getSnapshot = async () => currentSnapshot;

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            const restoreTerminal = setMockActiveTerminal({ name: 'Herdr', exitStatus: undefined });

            try {
                await hud.refresh();
                expect(errorsShown).to.have.lengthOf(0);

                // 1. Pre-existing error w1:p0 receives a later socket error event -> must stay silent
                client.emit('event', {
                    event: 'pane.updated',
                    pane_id: 'w1:p0',
                    name: 'pre-err',
                    agent_status: 'error',
                    workspace_id: 'w2'
                });
                await new Promise(r => setTimeout(r, 10));
                expect(errorsShown).to.have.lengthOf(0);

                // 2. Socket event for w1:p1 arrives while latestSnapshot still looks focused on w1:p1 -> suppressed initially,
                // then fires on refresh once snapshot updates focus to w2
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:p1',
                    name: 'focused-err',
                    agent_status: 'error',
                    workspace_id: 'w1'
                });
                await new Promise(r => setTimeout(r, 10));
                expect(errorsShown).to.have.lengthOf(0);

                // 3. Socket event for w1:p2 arrives while enableNotifications is temporarily false -> suppressed initially,
                // then fires once enableNotifications is turned back on before refresh
                mockState.configurations.set('herdr-collie.agentHUD.enableNotifications', false);
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:p2',
                    name: 'muted-err',
                    agent_status: 'error',
                    workspace_id: 'w2'
                });
                await new Promise(r => setTimeout(r, 10));
                expect(errorsShown).to.have.lengthOf(0);

                mockState.configurations.set('herdr-collie.agentHUD.enableNotifications', true);
                currentSnapshot = {
                    focused_workspace_id: 'w2',
                    focused_pane_id: 'w2:other',
                    agents: [
                        { pane_id: 'w1:p0', name: 'pre-err', agent_status: 'error', workspace_id: 'w2' },
                        { pane_id: 'w1:p1', name: 'focused-err', agent_status: 'error', workspace_id: 'w1' },
                        { pane_id: 'w1:p2', name: 'muted-err', agent_status: 'error', workspace_id: 'w2' }
                    ]
                };
                await hud.refresh();
                await new Promise(r => setTimeout(r, 15));

                expect(errorsShown).to.have.lengthOf(2);
                expect(errorsShown.some(m => m.includes("Agent 'focused-err' encountered an error"))).to.be.true;
                expect(errorsShown.some(m => m.includes("Agent 'muted-err' encountered an error"))).to.be.true;
                expect(errorsShown.some(m => m.includes("Agent 'pre-err'"))).to.be.false;
            } finally {
                restoreTerminal();
                mockVscode.window.showErrorMessage = origShowError;
                hud.dispose();
            }
        });

        it('acknowledges newly-errored agents in showHUDQuickPick when latestRawAgents was already non-empty (CLI fallback)', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const origCreateQuickPick = mockVscode.window.createQuickPick;

            let cliAgents = [
                { pane_id: 'w1:p1', name: 'cli-err-1', status: 'working', workspace_id: 'w1' },
                { pane_id: 'w1:p2', name: 'cli-err-2', status: 'working', workspace_id: 'w1' }
            ];
            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (args.includes('agent') && args.includes('list')) {
                    callback?.(null, JSON.stringify({ agents: cliAgents }), '');
                    return {} as any;
                }
                callback?.(null, JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'repo' }], panes: [] }), '');
                return {} as any;
            };

            let qpItems: any[] = [];
            let triggerBtnHandler: ((e: any) => Promise<void>) | undefined;
            let acceptHandler: (() => Promise<void>) | undefined;
            let selectedItems: any[] = [];
            (mockVscode.window as any).createQuickPick = () => ({
                title: '',
                placeholder: '',
                set items(val: any[]) { qpItems = val; },
                get items() { return qpItems; },
                get selectedItems() { return selectedItems; },
                onDidTriggerItemButton: (cb: any) => { triggerBtnHandler = cb; return { dispose: () => {} }; },
                onDidAccept: (cb: any) => { acceptHandler = cb; return { dispose: () => {} }; },
                onDidHide: () => ({ dispose: () => {} }),
                show: () => {},
                hide: () => {},
                dispose: () => {}
            });

            const disconnectedClient: any = {
                on: () => {},
                off: () => {},
                isConnected: false,
                getSnapshot: async () => null
            };
            const hud = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => 'vscode');

            try {
                // Initial refresh populates latestRawAgents (non-empty) with both agents working
                await hud.refresh();
                expect(hud.getUrgentCount()).to.equal(0);

                // Both agents transition to error without an intervening hud.refresh()
                cliAgents = [
                    { pane_id: 'w1:p1', name: 'cli-err-1', status: 'error', workspace_id: 'w1' },
                    { pane_id: 'w1:p2', name: 'cli-err-2', status: 'error', workspace_id: 'w1' }
                ];

                await hud.showHUDQuickPick();
                expect(hud.getUrgentCount()).to.equal(2);
                const item1 = qpItems.find(i => i.agent.id === 'w1:p1');
                const ackBtn1 = item1.buttons.find((b: any) => String(b.tooltip) === 'Acknowledge');
                expect(ackBtn1).to.not.be.undefined;

                // Acknowledge cli-err-1 via QuickPick button
                await triggerBtnHandler?.({ item: item1, button: ackBtn1 });
                expect(hud.getUrgentCount()).to.equal(1);

                // Accept cli-err-2 via QuickPick accept
                const item2 = qpItems.find(i => i.agent.id === 'w1:p2');
                selectedItems = [item2];
                await acceptHandler?.();
                expect(hud.getUrgentCount()).to.equal(0);
                expect(hud.getUnacknowledgedAgents()).to.have.lengthOf(0);

                // Subsequent refresh with agents still in error keeps both acknowledged
                await hud.refresh();
                expect(hud.getUrgentCount()).to.equal(0);
                expect(hud.getUnacknowledgedAgents()).to.have.lengthOf(0);
            } finally {
                cp.execFile = origExecFile;
                (mockVscode.window as any).createQuickPick = origCreateQuickPick;
                hud.dispose();
            }
        });

        it('opens showHUDQuickPick with latestEnrichedAgents instead of aborting when concurrent refresh() advances refreshSequence', async () => {
            const origCreateQuickPick = mockVscode.window.createQuickPick;
            let qpItems: any[] = [];
            let qpShowCount = 0;
            (mockVscode.window as any).createQuickPick = () => ({
                title: '',
                placeholder: '',
                set items(val: any[]) { qpItems = val; },
                get items() { return qpItems; },
                selectedItems: [],
                onDidTriggerItemButton: () => ({ dispose: () => {} }),
                onDidAccept: () => ({ dispose: () => {} }),
                onDidHide: () => ({ dispose: () => {} }),
                show: () => { qpShowCount++; },
                hide: () => {},
                dispose: () => {}
            });

            let resolveSlowQpFetch!: (snap: any) => void;
            let snapshotCall = 0;
            const clientA: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: () => {
                    snapshotCall++;
                    if (snapshotCall === 1) {
                        return new Promise(resolve => { resolveSlowQpFetch = resolve; });
                    }
                    if (snapshotCall === 2) {
                        return Promise.resolve({
                            agents: [{ pane_id: 'w1:p2', name: 'newer-agent', agent_status: 'blocked', workspace_id: 'w1' }]
                        });
                    }
                    return Promise.resolve({
                        agents: [{ pane_id: 'w1:p3', name: 'fast-qp-agent', agent_status: 'working', workspace_id: 'w1' }]
                    });
                }
            };
            const clientB: any = { on: () => {}, off: () => {}, isConnected: true, getSnapshot: async () => ({ agents: [] }) };

            const hud = new AgentHUD(clientA as unknown as HerdrSocketClient, () => 'session-a');
            try {
                // Case 1: concurrent refresh() starts and completes while showHUDQuickPick() fetch is pending
                const qpPromise1 = hud.showHUDQuickPick();
                await hud.refresh();
                resolveSlowQpFetch({
                    agents: [{ pane_id: 'w1:p1', name: 'stale-agent', agent_status: 'working', workspace_id: 'w1' }]
                });
                await qpPromise1;

                expect(qpShowCount).to.equal(1);
                expect(qpItems.map(i => i.agent.id)).to.deep.equal(['w1:p2']);
                expect(hud.getUrgentCount()).to.equal(1);

                // Case 2: concurrent refresh() starts while showHUDQuickPick() is pending, but showHUDQuickPick() resolves first
                let resolvePendingRefresh!: (snap: any) => void;
                let resolveQpFetch2!: (snap: any) => void;
                let phase2Call = 0;
                clientA.getSnapshot = () => {
                    phase2Call++;
                    if (phase2Call === 1) {
                        return new Promise(resolve => { resolveQpFetch2 = resolve; });
                    }
                    return new Promise(resolve => { resolvePendingRefresh = resolve; });
                };

                const qpPromise2 = hud.showHUDQuickPick();
                const refreshPromise2 = hud.refresh();
                resolveQpFetch2({
                    agents: [{ pane_id: 'w1:p3', name: 'fast-qp-agent', agent_status: 'working', workspace_id: 'w1' }]
                });
                await qpPromise2;

                expect(qpShowCount).to.equal(2);
                expect(qpItems.map(i => i.agent.id)).to.deep.equal(['w1:p3']);

                resolvePendingRefresh({
                    agents: [{ pane_id: 'w1:p4', name: 'latest-refresh-agent', agent_status: 'error', workspace_id: 'w1' }]
                });
                await refreshPromise2;
                expect(hud.getUrgentCount()).to.equal(1);

                // Case 3: session switch while showHUDQuickPick() is pending still aborts cleanly
                let resolveSessionSwitchQp!: (snap: any) => void;
                clientA.getSnapshot = () => new Promise(resolve => { resolveSessionSwitchQp = resolve; });
                const qpPromise3 = hud.showHUDQuickPick();
                hud.updateSocketClient(clientB as unknown as HerdrSocketClient, { refresh: false });
                resolveSessionSwitchQp({
                    agents: [{ pane_id: 'w1:p9', name: 'old-session-agent', agent_status: 'working' }]
                });
                await qpPromise3;
                expect(qpShowCount).to.equal(2);
            } finally {
                (mockVscode.window as any).createQuickPick = origCreateQuickPick;
                hud.dispose();
            }
        });

        it('does not mark unreadDone when agent resumes working or vanishes while auto-verify send fails', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const origShowError = mockVscode.window.showErrorMessage;
            (mockVscode.window as any).showErrorMessage = async () => undefined;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(new Error('cli fallback failed'), '', 'cli fallback failed');
                return {} as any;
            };

            let rejectSend!: (err: Error) => void;
            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
            ];
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                sendAgentPrompt: () => new Promise<void>((_resolve, reject) => {
                    rejectSend = reject;
                }),
                getSnapshot: async () => ({ agents: currentAgents })
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            try {
                mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'auto');
                mockState.workspaceDiagnostics = [
                    [MockUri.file('/workspace/app/src/a.ts'), [new MockDiagnostic(new MockRange(0, 0, 0, 1), 'Err 1', MockDiagnosticSeverity.Error)]]
                ];

                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();

                // Agent resumes working before sendPromptToAgent settles with failure
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                rejectSend(new Error('socket send failed'));
                await new Promise(r => setTimeout(r, 20));
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);

                // Agent transitions to done, then vanishes before sendPromptToAgent fails
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                currentAgents = [];
                await hud.refresh();
                rejectSend(new Error('socket send failed'));
                await new Promise(r => setTimeout(r, 20));
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
            } finally {
                cp.execFile = origExecFile;
                mockVscode.window.showErrorMessage = origShowError;
                hud.dispose();
            }
        });

        it('enforces strict terminal focus matching across base, workspace, and agent terminals', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const origShowError = mockVscode.window.showErrorMessage;
            const origShowInfo = mockVscode.window.showInformationMessage;
            (mockVscode.window as any).showErrorMessage = async () => undefined;
            (mockVscode.window as any).showInformationMessage = async () => undefined;

            try {
                // 1. Herdr (vscode) with snapshot lacking focus IDs or snapshot === null does NOT suppress unreadDone / unreadError
                let snapshotA: any = {
                    agents: [
                        { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' },
                        { pane_id: 'w1:p2', name: 'codex', agent_status: 'working', workspace_id: 'w1' }
                    ]
                };
                const clientA: any = {
                    on: () => {},
                    off: () => {},
                    isConnected: true,
                    getSnapshot: async () => snapshotA
                };
                const hudA = new AgentHUD(clientA as unknown as HerdrSocketClient, () => 'vscode');
                const restoreBaseVscode = setMockActiveTerminal({ name: 'Herdr (vscode)', exitStatus: undefined });
                try {
                    expect((hudA as any).isAgentActivelyFocused(
                        { id: 'w1:p1', name: 'claude', workspaceId: 'w1' },
                        'vscode',
                        null
                    )).to.be.false;

                    await hudA.refresh();
                    snapshotA = {
                        agents: [
                            { pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1' },
                            { pane_id: 'w1:p2', name: 'codex', agent_status: 'error', workspace_id: 'w1' }
                        ]
                    };
                    await hudA.refresh();
                    expect(hudA.getAttentionSummary().unreadDoneCount).to.equal(1);
                    expect(hudA.getAttentionSummary().errorCount).to.equal(1);
                } finally {
                    restoreBaseVscode();
                    hudA.dispose();
                }

                // 2. Unparenthesized 'Herdr' does NOT match non-default session 'work'
                let snapshotWork: any = {
                    focused_workspace_id: 'w1',
                    focused_pane_id: 'w1:p1',
                    agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' }]
                };
                const clientWork: any = {
                    on: () => {},
                    off: () => {},
                    isConnected: true,
                    getSnapshot: async () => snapshotWork
                };
                const hudWork = new AgentHUD(clientWork as unknown as HerdrSocketClient, () => 'work');
                const restoreUnparen = setMockActiveTerminal({ name: 'Herdr', exitStatus: undefined });
                try {
                    await hudWork.refresh();
                    snapshotWork = {
                        focused_workspace_id: 'w1',
                        focused_pane_id: 'w1:p1',
                        agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'done', workspace_id: 'w1' }]
                    };
                    await hudWork.refresh();
                    expect(hudWork.getAttentionSummary().unreadDoneCount).to.equal(1);
                } finally {
                    restoreUnparen();
                    hudWork.dispose();
                }

                // 3. 'Herdr Agent (vscode): claude-2' does NOT suppress agent 'claude' (p1),
                //    while 'Herdr Agent (vscode): claude [repo-a]' matches 'claude' (p1)
                let snapshotAgent: any = {
                    agents: [
                        { pane_id: 'p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' },
                        { pane_id: 'p2', name: 'claude-2', agent_status: 'working', workspace_id: 'w1' }
                    ]
                };
                const clientAgent: any = {
                    on: () => {},
                    off: () => {},
                    isConnected: true,
                    getSnapshot: async () => snapshotAgent
                };
                const hudAgent = new AgentHUD(clientAgent as unknown as HerdrSocketClient, () => 'vscode');
                const restoreClaude2 = setMockActiveTerminal({ name: 'Herdr Agent (vscode): claude-2', exitStatus: undefined });
                try {
                    expect((hudAgent as any).isAgentActivelyFocused(
                        { id: 'p1', name: 'claude', workspaceId: 'w1' },
                        'vscode',
                        snapshotAgent
                    )).to.be.false;
                    await hudAgent.refresh();
                    snapshotAgent = {
                        agents: [
                            { pane_id: 'p1', name: 'claude', agent_status: 'done', workspace_id: 'w1' },
                            { pane_id: 'p2', name: 'claude-2', agent_status: 'done', workspace_id: 'w1' }
                        ]
                    };
                    await hudAgent.refresh();
                    expect(hudAgent.getUnacknowledgedAgents().map(a => a.id)).to.deep.equal(['p1']);
                } finally {
                    restoreClaude2();
                }
                const restoreClaudeWs = setMockActiveTerminal({ name: 'Herdr Agent (vscode): claude [repo-a]', exitStatus: undefined });
                try {
                    expect((hudAgent as any).isAgentActivelyFocused(
                        { id: 'p1', name: 'claude', workspaceId: 'w1' },
                        'vscode',
                        snapshotAgent
                    )).to.be.true;
                } finally {
                    restoreClaudeWs();
                    hudAgent.dispose();
                }

                // 4. 'Herdr Workspace (vscode): repo-a' matches workspace 'repo-a' in CLI fallback without suppressing 'repo-b',
                //    while 'Herdr (vscode)' in CLI fallback (snapshot === null) does NOT suppress either
                let cliAgents: any[] = [
                    { pane_id: 'w1:p1', name: 'worker-a', status: 'working', workspace_id: 'w1' },
                    { pane_id: 'w2:p1', name: 'worker-b', status: 'working', workspace_id: 'w2' }
                ];
                (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                    if (args.includes('workspace') && args.includes('list')) {
                        callback?.(null, JSON.stringify({
                            workspaces: [
                                { workspace_id: 'w1', label: 'repo-a' },
                                { workspace_id: 'w2', label: 'repo-b' }
                            ]
                        }), '');
                        return {} as any;
                    }
                    if (args.includes('agent') && args.includes('list')) {
                        callback?.(null, JSON.stringify({ agents: cliAgents }), '');
                        return {} as any;
                    }
                    callback?.(null, JSON.stringify({ panes: [] }), '');
                    return {} as any;
                };
                const disconnectedClient: any = {
                    on: () => {},
                    off: () => {},
                    isConnected: false,
                    getSnapshot: async () => null
                };
                const hudWs = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => 'vscode');
                const restoreWsTerm = setMockActiveTerminal({ name: 'Herdr Workspace (vscode): repo-a', exitStatus: undefined });
                try {
                    await hudWs.refresh();
                    cliAgents = [
                        { pane_id: 'w1:p1', name: 'worker-a', status: 'done', workspace_id: 'w1' },
                        { pane_id: 'w2:p1', name: 'worker-b', status: 'done', workspace_id: 'w2' }
                    ];
                    await hudWs.refresh();
                    expect(hudWs.getUnacknowledgedAgents().map(a => a.id)).to.deep.equal(['w2:p1']);
                } finally {
                    restoreWsTerm();
                    hudWs.dispose();
                }

                // 5. 'Herdr (vscode)' in CLI fallback (snapshot === null) does NOT suppress unreadDone or unreadError
                cliAgents = [
                    { pane_id: 'w1:p1', name: 'worker-a', status: 'working', workspace_id: 'w1' },
                    { pane_id: 'w2:p1', name: 'worker-b', status: 'working', workspace_id: 'w2' }
                ];
                const hudBaseCli = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => 'vscode');
                const restoreBaseCli = setMockActiveTerminal({ name: 'Herdr (vscode)', exitStatus: undefined });
                try {
                    await hudBaseCli.refresh();
                    cliAgents = [
                        { pane_id: 'w1:p1', name: 'worker-a', status: 'done', workspace_id: 'w1' },
                        { pane_id: 'w2:p1', name: 'worker-b', status: 'error', workspace_id: 'w2' }
                    ];
                    await hudBaseCli.refresh();
                    expect(hudBaseCli.getAttentionSummary().unreadDoneCount).to.equal(1);
                    expect(hudBaseCli.getAttentionSummary().errorCount).to.equal(1);
                } finally {
                    restoreBaseCli();
                    hudBaseCli.dispose();
                }
            } finally {
                cp.execFile = origExecFile;
                mockVscode.window.showErrorMessage = origShowError;
                mockVscode.window.showInformationMessage = origShowInfo;
            }
        });

        it('clears pendingAcknowledgedErrors on working recovery and fires onDidChangeAttentionState when urgent composition changes at equal urgentCount', async () => {
            const { EventEmitter } = require('events');
            const errorsShown: string[] = [];
            const origShowError = mockVscode.window.showErrorMessage;
            const origShowWarn = mockVscode.window.showWarningMessage;
            let nextErrorAction: string | undefined = 'Acknowledge';
            (mockVscode.window as any).showErrorMessage = async (msg: string) => {
                errorsShown.push(msg);
                return nextErrorAction;
            };
            (mockVscode.window as any).showWarningMessage = async () => undefined;

            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' }
            ];
            const client: any = new EventEmitter();
            client.isConnected = true;
            client.getSnapshot = async () => ({ agents: currentAgents });

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            let attentionStateChanges = 0;
            let urgentEvents: number[] = [];
            hud.onDidChangeAttentionState(() => attentionStateChanges++);
            hud.onDidChangeUrgentCount(c => urgentEvents.push(c));

            try {
                await hud.refresh();

                // 1. Socket error acknowledged before snapshot refresh, then fast recovery to working -> re-error within 2s must NOT auto-ack
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:p1',
                    name: 'claude',
                    agent_status: 'error',
                    workspace_id: 'w1'
                });
                await new Promise(r => setTimeout(r, 5));
                expect(errorsShown).to.have.lengthOf(1);

                // Recovery snapshot arrives (working) before 2s expires -> clears pendingAcknowledgedErrors
                nextErrorAction = undefined;
                currentAgents = [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' }];
                await hud.refresh();

                // Immediate re-error within 2s -> should raise error notification & count as urgent
                currentAgents = [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'error', workspace_id: 'w1' }];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 40));
                expect(errorsShown).to.have.lengthOf(2);
                expect(hud.getAttentionSummary().errorCount).to.equal(1);

                // 2. Urgent composition changes from 1 error -> 1 blocked (urgentCount stays 1) -> fires onDidChangeAttentionState
                const prevAttentionChanges = attentionStateChanges;
                const prevUrgentEventCount = urgentEvents.length;
                currentAgents = [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'blocked', workspace_id: 'w1' }];
                await hud.refresh();

                expect(hud.getUrgentCount()).to.equal(1);
                expect(hud.getAttentionSummary().blockedCount).to.equal(1);
                expect(hud.getAttentionSummary().errorCount).to.equal(0);
                expect(urgentEvents.length).to.equal(prevUrgentEventCount);
                expect(attentionStateChanges).to.be.greaterThan(prevAttentionChanges);
            } finally {
                mockVscode.window.showErrorMessage = origShowError;
                mockVscode.window.showWarningMessage = origShowWarn;
                hud.dispose();
            }
        });

        it('shows Error (ack) when only acked errors exist, excludes them from Idle count, preserves autoVerify toast under QuickPick, and isolates QuickPick refresh seq', async () => {
            const { EventEmitter } = require('events');
            const origShowError = mockVscode.window.showErrorMessage;
            const origShowInfo = mockVscode.window.showInformationMessage;
            const origCreateQuickPick = mockVscode.window.createQuickPick;
            const errorsShown: string[] = [];
            const infoShown: string[] = [];
            const hideHandlers: Array<() => void> = [];

            (mockVscode.window as any).showErrorMessage = async (msg: string) => {
                errorsShown.push(msg);
                return undefined;
            };
            (mockVscode.window as any).showInformationMessage = async (msg: string) => {
                infoShown.push(msg);
                return undefined;
            };
            (mockVscode.window as any).createQuickPick = () => ({
                title: '',
                placeholder: '',
                items: [],
                selectedItems: [],
                onDidTriggerItemButton: () => ({ dispose: () => {} }),
                onDidAccept: () => ({ dispose: () => {} }),
                onDidHide: (cb: () => void) => { hideHandlers.push(cb); return { dispose: () => {} }; },
                show: () => {},
                hide: () => {},
                dispose: () => {}
            });

            mockState.configurations.set('herdr-collie.agentHUD.autoVerifyDiagnostics', 'auto');
            mockState.workspaceDiagnostics = [];

            let currentAgents: any[] = [
                { pane_id: 'w1:p1', name: 'err-only', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
            ];
            let sentPrompts = 0;
            let snapshotCalls = 0;
            let resolvePendingSnapshot: ((val: any) => void) | undefined;
            let holdNextSnapshot = false;

            const client: any = new EventEmitter();
            client.isConnected = true;
            client.sendAgentPrompt = async () => { sentPrompts++; };
            client.getSnapshot = () => {
                snapshotCalls++;
                if (holdNextSnapshot) {
                    holdNextSnapshot = false;
                    return new Promise((resolve) => { resolvePendingSnapshot = resolve; });
                }
                return Promise.resolve({
                    workspaces: [{ workspace_id: 'w1', label: 'app', cwd: '/workspace/app' }],
                    agents: currentAgents
                });
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'default');
            const doneEvents: AgentDoneEvent[] = [];
            hud.onDidAgentDone((ev) => doneEvents.push(ev));

            try {
                // 1. Single acknowledged error -> StatusBar displays '1 Error (ack)', NOT '1 Idle'
                await hud.refresh();
                expect(hud.acknowledgeAgent('w1:p1')).to.be.true;
                expect(mockState.statusBarItems[0].text).to.include('1 Error (ack)');
                expect(mockState.statusBarItems[0].text).to.not.include('Idle');

                // Adding 1 idle agent -> '1 Idle', excluding the acked error agent
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'err-only', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1', workspace_cwd: '/workspace/app' },
                    { pane_id: 'w1:p2', name: 'worker', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'err-only', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1', workspace_cwd: '/workspace/app' },
                    { pane_id: 'w1:p2', name: 'worker', agent_status: 'idle', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                expect(mockState.statusBarItems[0].text).to.include('1 Idle');
                expect(mockState.statusBarItems[0].text).to.not.include('2 Idle');

                // 2. While QuickPick suppresses popups, clean working -> done still emits onDidAgentDone & sets unreadDone (without popup toast)
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'err-only', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1', workspace_cwd: '/workspace/app' },
                    { pane_id: 'w1:p2', name: 'worker', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();

                holdNextSnapshot = true;
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'err-only', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1', workspace_cwd: '/workspace/app' },
                    { pane_id: 'w1:p2', name: 'worker', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                // Start overlapping QuickPick #1 (holds snapshot) and QuickPick #2
                const qp1Promise = hud.showHUDQuickPick();
                const qp2Promise = hud.showHUDQuickPick();
                expect(snapshotCalls).to.equal(6);

                resolvePendingSnapshot?.({
                    workspaces: [{ workspace_id: 'w1', label: 'app', cwd: '/workspace/app' }],
                    agents: currentAgents
                });
                await Promise.all([qp1Promise, qp2Promise]);
                await new Promise(r => setTimeout(r, 20));

                expect(doneEvents).to.have.lengthOf(1);
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(1);
                expect(infoShown).to.be.empty;

                // 3. Stale showHUDQuickPick snapshot resolving after a newer refresh() is ignored (does not overwrite newer state)
                holdNextSnapshot = true;
                const staleQpPromise = hud.showHUDQuickPick();
                const staleResolve = resolvePendingSnapshot;
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'err-only', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1', workspace_cwd: '/workspace/app' },
                    { pane_id: 'w1:p2', name: 'worker', agent_status: 'working', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.refresh();
                staleResolve?.({
                    workspaces: [{ workspace_id: 'w1', label: 'app', cwd: '/workspace/app' }],
                    agents: [{ pane_id: 'w1:p2', name: 'stale-only', agent_status: 'blocked', workspace_id: 'w1' }]
                });
                await staleQpPromise;
                // Because refresh() bumped refreshCompletedSeq, staleQpPromise did NOT apply stale blocked agent
                expect(hud.getUrgentCount()).to.equal(0);

                // 4. Auto-verify diagnostic toast is NOT swallowed when QuickPick suppresses normal popups
                mockState.workspaceDiagnostics = [
                    [MockUri.file('/workspace/app/src/index.ts'), [new MockDiagnostic(new MockRange(0, 0, 0, 5), 'Type error', MockDiagnosticSeverity.Error)]]
                ];
                currentAgents = [
                    { pane_id: 'w1:p1', name: 'err-only', agent_status: 'error', status_message: 'Crashed', workspace_id: 'w1', workspace_cwd: '/workspace/app' },
                    { pane_id: 'w1:p2', name: 'worker', agent_status: 'done', workspace_id: 'w1', workspace_cwd: '/workspace/app' }
                ];
                await hud.showHUDQuickPick();
                await new Promise(r => setTimeout(r, 20));

                expect(sentPrompts).to.equal(1);
                expect(infoShown.some(m => m.includes('Auto-Verify (1/2)'))).to.be.true;
                expect(errorsShown).to.be.empty;

                for (const h of hideHandlers) {
                    h();
                }
            } finally {
                mockVscode.window.showErrorMessage = origShowError;
                mockVscode.window.showInformationMessage = origShowInfo;
                (mockVscode.window as any).createQuickPick = origCreateQuickPick;
                hud.dispose();
            }
        });
    });

    describe('Snapshot Hooks & Cross-Session Public Dispatch (Phase 2)', () => {
        it('emits onDidUpdateSnapshot with snapshot, agents, and sessionName and updates getLatestRawAgents/getLatestSnapshot', async () => {
            const client: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => ({
                    focused_workspace_id: 'w1',
                    focused_pane_id: 'w1:p1',
                    workspaces: [{ workspace_id: 'w1', label: 'feat-auth' }],
                    agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' }]
                })
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'vscode');
            const updates: Array<{ snapshot: any; agents: any[]; sessionName: string }> = [];
            hud.onDidUpdateSnapshot((ev) => updates.push(ev));

            try {
                await hud.refresh();
                expect(updates).to.have.lengthOf(1);
                expect(updates[0].sessionName).to.equal('vscode');
                expect(updates[0].snapshot?.focused_pane_id).to.equal('w1:p1');
                expect(updates[0].agents).to.have.lengthOf(1);
                expect(updates[0].agents[0].id).to.equal('w1:p1');

                expect(hud.getLatestSnapshot()?.focused_workspace_id).to.equal('w1');
                expect(hud.getLatestRawAgents().map(a => a.id)).to.deep.equal(['w1:p1']);
            } finally {
                hud.dispose();
            }
        });

        it('routes active-session public dispatch via socketClient and routes cross-session dispatch via CLI --session without hitting active socketClient', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const cliInvocations: string[][] = [];
            const socketCalls: { keys: any[]; inputs: any[]; prompts: any[] } = {
                keys: [],
                inputs: [],
                prompts: []
            };

            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                cliInvocations.push([...args]);
                callback?.(null, '', '');
                return {} as any;
            };

            const activeClient: any = {
                on: () => {},
                off: () => {},
                isConnected: true,
                getSnapshot: async () => null,
                sendPaneKeys: async (paneId: string, keys: string[]) => {
                    socketCalls.keys.push([paneId, keys]);
                },
                sendPaneInput: async (paneId: string, text: string, keys?: string[]) => {
                    socketCalls.inputs.push([paneId, text, keys]);
                },
                sendAgentPrompt: async (agentId: string, prompt: string) => {
                    socketCalls.prompts.push([agentId, prompt]);
                }
            };

            const hud = new AgentHUD(activeClient as unknown as HerdrSocketClient, () => 'session-a');
            try {
                // Cross-session dispatch must NOT hit activeClient (session-a's socket)
                expect(await hud.sendKeyActionToAgent('w2:p1', ['y', 'enter'], 'session-b')).to.be.true;
                expect(await hud.sendReplyInputToAgent('w2:p1', 'proceed', ['enter'], 'session-b')).to.be.true;
                expect(await hud.sendPromptToAgentPublic('w2:p1', 'run tests', '/tmp/wt', 'session-b')).to.be.true;

                expect(socketCalls.keys).to.be.empty;
                expect(socketCalls.inputs).to.be.empty;
                expect(socketCalls.prompts).to.be.empty;
                expect(cliInvocations).to.deep.equal([
                    ['--session', 'session-b', 'pane', 'send-keys', '--', 'w2:p1', 'y', 'enter'],
                    ['--session', 'session-b', 'pane', 'send-text', '--', 'w2:p1', 'proceed'],
                    ['--session', 'session-b', 'pane', 'send-keys', '--', 'w2:p1', 'enter'],
                    ['--session', 'session-b', 'agent', 'prompt', '--', 'w2:p1', 'run tests']
                ]);

                // Leading-hyphen payloads must also be placed after `--` option terminator
                cliInvocations.length = 0;
                expect(await hud.sendPromptToAgentPublic('w2:p1', '--- a/foo.ts', '/tmp/wt', 'session-b')).to.be.true;
                expect(await hud.sendReplyInputToAgent('w2:p1', '--help', ['enter'], 'session-b')).to.be.true;
                expect(cliInvocations).to.deep.equal([
                    ['--session', 'session-b', 'agent', 'prompt', '--', 'w2:p1', '--- a/foo.ts'],
                    ['--session', 'session-b', 'pane', 'send-text', '--', 'w2:p1', '--help'],
                    ['--session', 'session-b', 'pane', 'send-keys', '--', 'w2:p1', 'enter']
                ]);

                // Active-session dispatch (explicit or omitted sessionName) uses connected socketClient
                cliInvocations.length = 0;
                expect(await hud.sendKeyActionToAgent('w1:p1', ['n', 'enter'], 'session-a')).to.be.true;
                expect(await hud.sendReplyInputToAgent('w1:p1', 'stop', ['enter'])).to.be.true;
                expect(await hud.sendPromptToAgentPublic('w1:p1', 'status?')).to.be.true;

                expect(cliInvocations).to.be.empty;
                expect(socketCalls.keys).to.deep.equal([['w1:p1', ['n', 'enter']]]);
                expect(socketCalls.inputs).to.deep.equal([['w1:p1', 'stop', ['enter']]]);
                expect(socketCalls.prompts).to.deep.equal([['w1:p1', 'status?']]);

                // Unsafe targets and invalid session names are rejected cleanly
                expect(await hud.sendKeyActionToAgent('-evil', ['y'], 'session-b')).to.be.false;
                expect(await hud.sendReplyInputToAgent('../bad', 'hi', ['enter'], 'session-b')).to.be.false;
                expect(await hud.sendPromptToAgentPublic('w1:p1', 'hi', undefined, '../bad')).to.be.false;
                expect(cliInvocations).to.be.empty;
            } finally {
                (cp as any).execFile = origExecFile;
                hud.dispose();
            }
        });

        it('clears cached snapshot/agents and invalidates in-flight refresh() on socket disconnect', async () => {
            const { EventEmitter } = require('events');
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(new Error('server_not_running'), '', 'error: server_not_running');
                return {} as any;
            };

            let resolveInflight!: (snap: any) => void;
            let callCount = 0;
            const emitterClient: any = new EventEmitter();
            emitterClient.isConnected = true;
            emitterClient.getSnapshot = () => {
                callCount++;
                if (callCount === 1) {
                    return Promise.resolve({
                        focused_workspace_id: 'w1',
                        agents: [
                            { pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' },
                            { pane_id: 'w1:p2', name: 'err-bot', agent_status: 'error', workspace_id: 'w1' }
                        ]
                    });
                }
                return new Promise(resolve => { resolveInflight = resolve; });
            };

            const hud = new AgentHUD(emitterClient as unknown as HerdrSocketClient, () => 'vscode');
            try {
                // 1. Initial refresh populates cached state
                await hud.refresh();
                expect(hud.getLatestSnapshot()).to.not.be.null;
                expect(hud.getLatestRawAgents()).to.have.lengthOf(2);
                expect(hud.getLatestEnrichedAgents()).to.have.lengthOf(2);
                expect(hud.getUrgentCount()).to.equal(1);

                // 2. Start an in-flight refresh, then emit socket disconnect before it resolves
                const inflight = hud.refresh();
                emitterClient.isConnected = false;
                emitterClient.emit('disconnect');

                expect(hud.getLatestSnapshot()).to.be.null;
                expect(hud.getLatestRawAgents()).to.deep.equal([]);
                expect(hud.getLatestEnrichedAgents()).to.deep.equal([]);
                expect(hud.getUnacknowledgedAgents()).to.deep.equal([]);
                expect(hud.getUrgentCount()).to.equal(0);
                expect(mockState.statusBarItems[0].text).to.equal('$(hubot) Herdr');

                // Calling acknowledgeAgent after disconnect must NOT resurrect stale cached agents
                expect(hud.acknowledgeAgent('w1:p2')).to.be.false;
                expect(hud.getLatestEnrichedAgents()).to.deep.equal([]);
                expect(mockState.statusBarItems[0].text).to.equal('$(hubot) Herdr');

                // Resolving the pre-disconnect in-flight refresh must NOT overwrite cleared disconnected state
                resolveInflight({
                    focused_workspace_id: 'w1',
                    agents: [
                        { pane_id: 'w1:p1', name: 'stale-blocker', agent_status: 'blocked', workspace_id: 'w1' }
                    ]
                });
                await inflight;

                expect(hud.getLatestSnapshot()).to.be.null;
                expect(hud.getLatestRawAgents()).to.deep.equal([]);
                expect(hud.getLatestEnrichedAgents()).to.deep.equal([]);
                expect(hud.getBlockedCount()).to.equal(0);
                expect(mockState.statusBarItems[0].text).to.equal('$(hubot) Herdr');

                // jumpToNextAttention after disconnect must not return stale agents
                const nextJump = await hud.jumpToNextAttention();
                expect(nextJump).to.be.undefined;
            } finally {
                (cp as any).execFile = origExecFile;
                hud.dispose();
            }
        });

        it('prunes short-lived pane socket errors so snapshot cache stays enabled, resets state and emits empty snapshot on disconnect', async () => {
            const { EventEmitter } = require('events');
            mockState.configurations.set('herdr-collie.agentHUD.enableNotifications', false);

            const recordedMaxAges: number[] = [];
            const snapshotUpdates: Array<{ snapshot: any; agents: any[]; sessionName: string }> = [];
            const client: any = new EventEmitter();
            client.isConnected = true;
            client.getSnapshot = async (maxAgeMs: number = 0) => {
                recordedMaxAges.push(maxAgeMs);
                return {
                    workspaces: [{ workspace_id: 'w1', label: 'main' }],
                    agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'working', workspace_id: 'w1' }]
                };
            };

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'vscode');
            hud.onDidUpdateSnapshot((ev) => snapshotUpdates.push(ev));

            try {
                await hud.refresh();

                // Short-lived pane emits agent.error and disappears before the 30ms snapshot refresh
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:ephemeral',
                    name: 'ephemeral-agent',
                    agent_status: 'error',
                    workspace_id: 'w1'
                });
                await new Promise(r => setTimeout(r, 60));
                expect(recordedMaxAges[recordedMaxAges.length - 1]).to.equal(0);

                // Subsequent normal event should use the 150ms cache because ephemeral pane was pruned
                client.emit('event', { type: 'pane.output' });
                await new Promise(r => setTimeout(r, 60));
                expect(recordedMaxAges[recordedMaxAges.length - 1]).to.equal(150);

                // Disconnect clears tracking maps/sets and fires empty onDidUpdateSnapshot
                const prevUpdateCount = snapshotUpdates.length;
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w1:ephemeral-2',
                    name: 'ephemeral-2',
                    agent_status: 'error',
                    workspace_id: 'w1'
                });
                client.isConnected = false;
                client.emit('disconnect');

                expect(snapshotUpdates.length).to.equal(prevUpdateCount + 1);
                expect(snapshotUpdates[snapshotUpdates.length - 1]).to.deep.equal({
                    snapshot: null,
                    agents: [],
                    sessionName: 'vscode'
                });
                expect((hud as any).pendingSocketErrorAgents.size).to.equal(0);
                expect((hud as any).previousAgentStates.size).to.equal(0);
            } finally {
                hud.dispose();
            }
        });

        it('resolves workspace label to workspace_id in acknowledgeWorkspace() for both tracked agents and pending socket errors', async () => {
            const { EventEmitter } = require('events');
            mockState.configurations.set('herdr-collie.agentHUD.enableNotifications', false);

            let currentAgents: any[] = [
                { pane_id: 'w2:p1', name: 'worker-wt', agent_status: 'working', workspace_id: 'w2' }
            ];
            const client: any = new EventEmitter();
            client.isConnected = true;
            client.getSnapshot = async () => ({
                workspaces: [
                    { workspace_id: 'w1', label: 'main' },
                    { workspace_id: 'w2', label: 'feat/login' }
                ],
                panes: [
                    { pane_id: 'w2:p1', workspace_id: 'w2', cwd: '/repo-wt-login' }
                ],
                agents: currentAgents
            });

            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'vscode');
            try {
                await hud.refresh();
                currentAgents = [
                    { pane_id: 'w2:p1', name: 'worker-wt', agent_status: 'done', workspace_id: 'w2' }
                ];
                await hud.refresh();
                await new Promise(r => setTimeout(r, 20));
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(1);

                // Also simulate a pending socket error on the same workspace (keyed by workspace_id 'w2')
                client.emit('event', {
                    event: 'agent.error',
                    pane_id: 'w2:p2',
                    name: 'err-wt',
                    agent_status: 'error',
                    workspace_id: 'w2'
                });
                expect((hud as any).pendingSocketErrorAgents.has('w2:p2')).to.be.true;

                // Acknowledge by workspace label 'feat/login' instead of workspace_id 'w2'
                expect(hud.acknowledgeWorkspace('feat/login')).to.be.true;
                expect(hud.getAttentionSummary().unreadDoneCount).to.equal(0);
                expect((hud as any).pendingSocketErrorAgents.has('w2:p2')).to.be.false;
                expect((hud as any).pendingAcknowledgedErrors.has('w2:p2')).to.be.true;
            } finally {
                hud.dispose();
            }
        });
    });

    describe('collectWorkspaceErrorsForAgent symlink resolution', () => {
        it('collects diagnostics when agentCwd is a symlink pointing to the diagnostic real path', () => {
            const fs = require('fs');
            const os = require('os');
            const path = require('path');
            const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-diag-symlink-'));
            const realDir = path.join(tempBase, 'real-repo');
            const linkDir = path.join(tempBase, 'link-repo');
            const srcFile = path.join(realDir, 'src', 'app.ts');
            try {
                fs.mkdirSync(path.dirname(srcFile), { recursive: true });
                fs.writeFileSync(srcFile, 'export const x: number = "bad";\n', 'utf8');
                fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : undefined);

                const realFilePath = typeof fs.realpathSync.native === 'function'
                    ? fs.realpathSync.native(srcFile)
                    : fs.realpathSync(srcFile);
                mockState.workspaceDiagnostics = [[
                    MockUri.file(realFilePath),
                    [new MockDiagnostic(new MockRange(0, 0, 0, 10), 'Type mismatch', MockDiagnosticSeverity.Error)]
                ]];

                const summary = collectWorkspaceErrorsForAgent(linkDir);
                expect(summary.totalErrors).to.equal(1);
                expect(summary.fileCount).to.equal(1);
                expect(summary.problemsByFile['src/app.ts']).to.have.lengthOf(1);
                expect(summary.problemsByFile['src/app.ts'][0].message).to.equal('Type mismatch');
            } finally {
                fs.rmSync(tempBase, { recursive: true, force: true });
            }
        });
    });

    describe('showHUDQuickPick prompt failure notification', () => {
        it('shows an error message when sending a prompt from the HUD QuickPick fails', async () => {
            const { EventEmitter } = require('events');
            const client: any = new EventEmitter();
            client.isConnected = true;
            client.getSnapshot = async () => ({
                workspaces: [{ workspace_id: 'w1', label: 'repo', cwd: '/repo', focused: true }],
                agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'idle', workspace_id: 'w1' }]
            });

            const origShowInputBox = mockVscode.window.showInputBox;
            const origCreateQuickPick = mockVscode.window.createQuickPick;
            const hud = new AgentHUD(client as unknown as HerdrSocketClient, () => 'vscode');
            (hud as any).sendPromptToAgent = async () => false;

            let triggerBtnHandler: ((e: any) => Promise<void>) | undefined;
            let capturedItems: any[] = [];
            mockVscode.window.createQuickPick = (() => {
                const qp: any = {
                    title: '',
                    placeholder: '',
                    _items: [] as any[],
                    get items() { return this._items; },
                    set items(v: any[]) { this._items = v; capturedItems = v; },
                    selectedItems: [],
                    onDidTriggerItemButton: (cb: any) => { triggerBtnHandler = cb; return { dispose: () => {} }; },
                    onDidAccept: () => ({ dispose: () => {} }),
                    onDidHide: () => ({ dispose: () => {} }),
                    show: () => {},
                    hide: () => {},
                    dispose: () => {}
                };
                return qp;
            }) as any;
            mockVscode.window.showInputBox = async () => 'run tests';

            const origShowErrorMessage = mockVscode.window.showErrorMessage;
            const errorMessages: string[] = [];
            mockVscode.window.showErrorMessage = (async (msg: string) => {
                errorMessages.push(msg);
                return undefined;
            }) as any;

            try {
                await hud.showHUDQuickPick();
                expect(capturedItems).to.have.lengthOf(1);
                const sendPromptBtn = capturedItems[0].buttons.find((b: any) => String(b.tooltip).includes('Send Prompt'));
                expect(sendPromptBtn).to.not.be.undefined;

                await triggerBtnHandler!({ item: capturedItems[0], button: sendPromptBtn });
                expect(errorMessages.some(m => m.includes("Failed to send input to 'claude'"))).to.be.true;
            } finally {
                mockVscode.window.showErrorMessage = origShowErrorMessage;
                mockVscode.window.showInputBox = origShowInputBox;
                mockVscode.window.createQuickPick = origCreateQuickPick;
                hud.dispose();
            }
        });
    });

    describe('sendPromptToAgent CLI fallback behavior', () => {
        it('falls back to pane send-text followed by pane send-keys enter on agent_not_found', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const cliCalls: string[][] = [];
            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                cliCalls.push([...args]);
                if (args.includes('agent') && args.includes('prompt')) {
                    callback?.(new Error('agent_not_found'), '', 'agent_not_found');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            };

            const disconnectedClient: any = {
                on: () => {},
                off: () => {},
                isConnected: false,
                getSnapshot: async () => null
            };
            const hud = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => 'vscode');
            try {
                const ok = await hud.sendPromptToAgentPublic('w1:p1', 'fix lint errors', '/repo', 'vscode');
                expect(ok).to.be.true;
                expect(cliCalls).to.deep.equal([
                    ['--session', 'vscode', 'agent', 'prompt', '--', 'w1:p1', 'fix lint errors'],
                    ['--session', 'vscode', 'pane', 'send-text', '--', 'w1:p1', 'fix lint errors'],
                    ['--session', 'vscode', 'pane', 'send-keys', '--', 'w1:p1', 'enter']
                ]);
            } finally {
                (cp as any).execFile = origExecFile;
                hud.dispose();
            }
        });

        it('does not fall back to pane send-text on non-agent_not_found errors and returns false', async () => {
            const cp = require('child_process');
            const origExecFile = cp.execFile;
            const cliCalls: string[][] = [];
            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                cliCalls.push([...args]);
                callback?.(new Error('daemon unavailable'), '', 'connection refused');
                return {} as any;
            };

            const disconnectedClient: any = {
                on: () => {},
                off: () => {},
                isConnected: false,
                getSnapshot: async () => null
            };
            const hud = new AgentHUD(disconnectedClient as unknown as HerdrSocketClient, () => 'vscode');
            try {
                const ok = await hud.sendPromptToAgentPublic('w1:p1', 'fix lint errors', '/repo', 'vscode');
                expect(ok).to.be.false;
                expect(cliCalls).to.deep.equal([
                    ['--session', 'vscode', 'agent', 'prompt', '--', 'w1:p1', 'fix lint errors']
                ]);
            } finally {
                (cp as any).execFile = origExecFile;
                hud.dispose();
            }
        });
    });

    describe('Event Refresh Debounce Starvation Protection', () => {
        it('flushes getSnapshot within maxWait even under continuous socket event bursts', async () => {
            const { EventEmitter } = require('events');
            const emitterClient: any = new EventEmitter();
            emitterClient.isConnected = true;
            let snapshotCalls = 0;
            emitterClient.getSnapshot = async () => {
                snapshotCalls++;
                return { agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'working' }] };
            };

            const hud = new AgentHUD(emitterClient as unknown as HerdrSocketClient, () => 'burst-session');
            const burstTimer = setInterval(() => {
                emitterClient.emit('event', { type: 'pane.output' });
            }, 15);
            try {
                await new Promise(r => setTimeout(r, 620));
                expect(snapshotCalls).to.be.greaterThan(0);
            } finally {
                clearInterval(burstTimer);
                hud.dispose();
            }
        });

        it('unwraps nested Herdr SubscriptionEventEnvelope and EventEnvelope { event, data } payloads in handleSocketEvent', async () => {
            const { EventEmitter } = require('events');
            const warningsShown: string[] = [];
            const origShowWarning = mockVscode.window.showWarningMessage;
            (mockVscode.window as any).showWarningMessage = async (msg: string) => {
                warningsShown.push(msg);
                return undefined;
            };

            const emitterClient: any = new EventEmitter();
            emitterClient.isConnected = true;
            emitterClient.getSnapshot = async () => null;

            const hud = new AgentHUD(emitterClient as unknown as HerdrSocketClient, () => 'default');
            try {
                // Real Herdr 0.9.5 SubscriptionEventEnvelope (dot-separated event, no blocked_kind/status_message)
                emitterClient.emit('event', {
                    event: 'pane.agent_status_changed',
                    data: {
                        pane_id: 'w1:p9',
                        workspace_id: 'w1',
                        agent_status: 'blocked',
                        agent: 'claude',
                        display_agent: 'Claude Code',
                        title: 'claude',
                        state_labels: {}
                    }
                });
                // EventEnvelope variant with optional metadata
                emitterClient.emit('event', {
                    event: 'pane_agent_status_changed',
                    data: {
                        type: 'pane_agent_status_changed',
                        pane_id: 'w1:p10',
                        workspace_id: 'w1',
                        agent_status: 'blocked',
                        blocked_kind: 'permission',
                        status_message: 'Allow npm test?',
                        display_agent: 'codex'
                    }
                });
                await new Promise(r => setTimeout(r, 20));
                expect(warningsShown).to.have.lengthOf(2);
                expect(warningsShown[0]).to.include("Agent 'Claude Code' requires input / confirmation");
                expect(warningsShown[1]).to.include("Agent 'codex' requires input / confirmation");
                expect(warningsShown[1]).to.include('Allow npm test?');
            } finally {
                mockVscode.window.showWarningMessage = origShowWarning;
                hud.dispose();
            }
        });

        it('ignores non-agent status events, prevents envelope id hijacking, and handles empty string fallbacks in handleSocketEvent', async () => {
            const { EventEmitter } = require('events');
            const warningsShown: string[] = [];
            const errorsShown: string[] = [];
            const origShowWarning = mockVscode.window.showWarningMessage;
            const origShowError = mockVscode.window.showErrorMessage;
            (mockVscode.window as any).showWarningMessage = async (msg: string) => {
                warningsShown.push(msg);
                return undefined;
            };
            (mockVscode.window as any).showErrorMessage = async (msg: string) => {
                errorsShown.push(msg);
                return undefined;
            };

            const emitterClient: any = new EventEmitter();
            emitterClient.isConnected = true;
            emitterClient.getSnapshot = async () => null;

            const hud = new AgentHUD(emitterClient as unknown as HerdrSocketClient, () => 'default');
            try {
                // 1. Non-agent events carrying generic `status: 'failed' | 'error' | 'waiting'` must NOT trigger notifications
                emitterClient.emit('event', {
                    event: 'pane.exited',
                    data: { pane_id: 'w1:p1', status: 'failed' }
                });
                emitterClient.emit('event', {
                    event: 'worktree.created',
                    id: 'wt-1',
                    status: 'error'
                });
                emitterClient.emit('event', {
                    event: 'session.updated',
                    data: { pane_id: 'w1:p2', status: 'waiting' }
                });

                // 2. Envelope `id` must NOT hijack `agentId` when `data` is present
                emitterClient.emit('event', {
                    id: 'evt-999',
                    event: 'pane.agent_status_changed',
                    data: { agent_status: 'error' }
                });
                emitterClient.emit('event', {
                    id: 'evt-1000',
                    event: 'agent.error',
                    data: { agent: 'claude-worker', status: 'error', status_message: 'Exit 1' }
                });

                // 3. Empty string `agent_status: ''` and `name: ''` fall back cleanly on agent events
                emitterClient.emit('event', {
                    event: 'pane.agent_status_changed',
                    data: {
                        pane_id: 'w1:p11',
                        agent_status: '',
                        status: 'blocked',
                        name: '',
                        display_agent: 'Claude Code',
                        agent: 'claude'
                    }
                });

                await new Promise(r => setTimeout(r, 20));

                expect(errorsShown).to.have.lengthOf(1);
                expect(errorsShown[0]).to.include("Agent 'claude-worker' encountered an error");
                expect((hud as any).pendingSocketErrorAgents.has('evt-999')).to.be.false;
                expect((hud as any).pendingSocketErrorAgents.has('evt-1000')).to.be.false;
                expect((hud as any).pendingSocketErrorAgents.has('w1:p1')).to.be.false;
                expect((hud as any).pendingSocketErrorAgents.has('wt-1')).to.be.false;
                expect((hud as any).pendingSocketErrorAgents.has('claude-worker')).to.be.true;

                expect(warningsShown).to.have.lengthOf(1);
                expect(warningsShown[0]).to.include("Agent 'Claude Code' requires input / confirmation");
            } finally {
                mockVscode.window.showWarningMessage = origShowWarning;
                mockVscode.window.showErrorMessage = origShowError;
                hud.dispose();
            }
        });
    });
});
