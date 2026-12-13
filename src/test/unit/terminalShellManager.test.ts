/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { mockState, resetMockState, mockVscode, MockEventEmitter } from '../helpers/mockVscode';
import { expect } from 'chai';
import {
    stripTerminalControlSequences,
    truncateOutputTail,
    isHerdrManagedTerminal,
    shouldIgnoreExitCode,
    formatFailedCommandPrompt,
    TerminalShellMonitor,
    TerminalPromptDispatchOptions
} from '../../terminalShellManager';

function createAsyncChunks(chunks: string[]): AsyncIterable<string> {
    return {
        async *[Symbol.asyncIterator]() {
            for (const c of chunks) {
                await new Promise(resolve => setTimeout(resolve, 2));
                yield c;
            }
        }
    };
}

describe('terminalShellManager Unit Tests', () => {
    beforeEach(() => {
        resetMockState();
    });

    describe('stripTerminalControlSequences & truncateOutputTail', () => {
        it('strips CSI color codes, OSC 633 shell markers, and normalizes CRLF', () => {
            const raw = '\x1b]633;C\x07\x1b[31mError:\x1b[0m build failed\r\n  at src/app.ts:12\x1b]633;D;1\x07\r\n';
            expect(stripTerminalControlSequences(raw)).to.equal('Error: build failed\n  at src/app.ts:12');
        });

        it('preserves trailing output lines when truncating oversized terminal output', () => {
            const head = 'INFO line '.repeat(200);
            const tail = 'FATAL: TypeScript compilation error TS2304';
            const combined = `${head}\n${tail}`;

            const truncated = truncateOutputTail(combined, 300);
            expect(truncated.length).to.be.at.most(300);
            expect(truncated).to.include('... (earlier output omitted)\n');
            expect(truncated).to.include(tail);
        });
    });

    describe('isHerdrManagedTerminal & shouldIgnoreExitCode', () => {
        it('identifies Herdr-managed TUI terminals accurately', () => {
            expect(isHerdrManagedTerminal({ name: 'Herdr' })).to.be.true;
            expect(isHerdrManagedTerminal({ name: 'Herdr: vscode' })).to.be.true;
            expect(isHerdrManagedTerminal({ name: 'Herdr (default)' })).to.be.true;
            expect(isHerdrManagedTerminal({ name: 'zsh' })).to.be.false;
            expect(isHerdrManagedTerminal({ name: 'vitest' })).to.be.false;
        });

        it('ignores success (0), undefined, Ctrl+C (130), and empty command lines', () => {
            expect(shouldIgnoreExitCode(0, 'pnpm test')).to.be.true;
            expect(shouldIgnoreExitCode(undefined, 'pnpm test')).to.be.true;
            expect(shouldIgnoreExitCode(130, 'pnpm test')).to.be.true;
            expect(shouldIgnoreExitCode(1, '   ')).to.be.true;
            expect(shouldIgnoreExitCode(1, 'pnpm test')).to.be.false;
            expect(shouldIgnoreExitCode(2, 'tsc -p ./')).to.be.false;
        });
    });

    describe('formatFailedCommandPrompt', () => {
        it('formats working directory, command line, exit code, and terminal output cleanly', () => {
            const prompt = formatFailedCommandPrompt({
                id: 'exec-1',
                terminalName: 'zsh',
                commandLine: 'pnpm test',
                cwd: '/repo/wt-feat',
                exitCode: 1,
                output: 'AssertionError: expected 1 to equal 2',
                startedAt: 1000,
                endedAt: 2000,
                failed: true
            });

            expect(prompt).to.include('**Working Directory:** `/repo/wt-feat`');
            expect(prompt).to.include('Here is the terminal output for command `pnpm test` (Terminal: `zsh`):');
            expect(prompt).to.include('**Exit Code:** `1` (Execution failed)');
            expect(prompt).to.include('AssertionError: expected 1 to equal 2');
        });
    });

    describe('TerminalShellMonitor lifecycle & QuickFix dispatch', () => {
        it('subscribes to Shell Integration events, captures output, shows StatusBar QuickFix, and dispatches fix', async () => {
            const startEmitter = new MockEventEmitter<any>();
            const endEmitter = new MockEventEmitter<any>();
            const winAny = mockVscode.window as any;
            const origStart = winAny.onDidStartTerminalShellExecution;
            const origEnd = winAny.onDidEndTerminalShellExecution;
            winAny.onDidStartTerminalShellExecution = startEmitter.event;
            winAny.onDidEndTerminalShellExecution = endEmitter.event;

            const dispatched: Array<{ prompt: string; title: string; options?: TerminalPromptDispatchOptions }> = [];
            const monitor = new TerminalShellMonitor(async (prompt, _successMsg, title, options) => {
                dispatched.push({ prompt, title, options });
                return true;
            });

            try {
                expect(monitor.isShellIntegrationSupported).to.be.true;
                mockState.warningMessageResponse = 'Fix with Herdr Agent';

                const terminal = { name: 'zsh' } as any;
                const execution = {
                    commandLine: { value: 'pnpm run compile' },
                    cwd: mockVscode.Uri.file('/repo/worktree-a'),
                    read: () => createAsyncChunks(['\x1b[31msrc/app.ts(10,5): error TS2322\x1b[0m\r\n'])
                };

                startEmitter.fire({ terminal, execution });
                await monitor.handleExecutionEnd({ terminal, execution, exitCode: 2 });

                // Status bar indicator should be visible with failed command
                const sbItem = mockState.statusBarItems.find(i => i.id === 'herdr-collie.terminalFailure');
                expect(sbItem).to.exist;
                expect(sbItem?.text).to.include('Fix: pnpm run compile (exit 2)');

                // Because warningMessageResponse was 'Fix with Herdr Agent', dispatchPrompt was called immediately
                expect(dispatched).to.have.lengthOf(1);
                expect(dispatched[0].prompt).to.include('src/app.ts(10,5): error TS2322');
                expect(dispatched[0].options?.preferredCwd).to.equal('/repo/worktree-a');
                expect(dispatched[0].options?.stageOnly).to.be.false;

                // After successful dispatch, the failure indicator hides
                expect(sbItem?.visible).to.be.false;
            } finally {
                monitor.dispose();
                winAny.onDidStartTerminalShellExecution = origStart;
                winAny.onDidEndTerminalShellExecution = origEnd;
            }
        });

        it('respects statusbar-only and off modes for terminal.failureAction setting', async () => {
            const dispatched: string[] = [];
            const monitor = new TerminalShellMonitor(async (prompt) => {
                dispatched.push(prompt);
                return true;
            });

            try {
                mockState.configurations.set('herdr-collie.terminal.failureAction', 'statusbar');
                const terminal = { name: 'bash' } as any;
                const execution = {
                    commandLine: { value: 'cargo test' },
                    read: () => createAsyncChunks(['test failed'])
                };

                monitor.handleExecutionStart({ terminal, execution });
                await monitor.handleExecutionEnd({ terminal, execution, exitCode: 1 });

                const sbItem = mockState.statusBarItems.find(i => i.id === 'herdr-collie.terminalFailure');
                expect(sbItem?.visible).to.be.true;
                expect(mockState.lastWarningMessage).to.be.undefined;
                expect(dispatched).to.be.empty;

                // Subsequent exit 0 in the same terminal clears the failure indicator automatically
                const okExec = {
                    commandLine: { value: 'cargo test' },
                    read: () => createAsyncChunks(['test result: ok'])
                };
                monitor.handleExecutionStart({ terminal, execution: okExec });
                await monitor.handleExecutionEnd({ terminal, execution: okExec, exitCode: 0 });
                expect(sbItem?.visible).to.be.false;

                // 'off' mode suppresses both status bar and notification
                mockState.configurations.set('herdr-collie.terminal.failureAction', 'off');
                const exec2 = {
                    commandLine: { value: 'make build' },
                    read: () => createAsyncChunks(['make error'])
                };
                monitor.handleExecutionStart({ terminal, execution: exec2 });
                await monitor.handleExecutionEnd({ terminal, execution: exec2, exitCode: 2 });
                expect(sbItem?.visible).to.be.false;
            } finally {
                monitor.dispose();
            }
        });

        it('skips failure prompts for Herdr-managed terminals and Ctrl+C (exit 130)', async () => {
            const monitor = new TerminalShellMonitor(async () => true);
            try {
                const herdrTerm = { name: 'Herdr: vscode' } as any;
                const exec1 = {
                    commandLine: { value: 'claude' },
                    read: () => createAsyncChunks(['session ended'])
                };
                monitor.handleExecutionStart({ terminal: herdrTerm, execution: exec1 });
                await monitor.handleExecutionEnd({ terminal: herdrTerm, execution: exec1, exitCode: 1 });

                const userTerm = { name: 'zsh' } as any;
                const execCtrlC = {
                    commandLine: { value: 'pnpm watch' },
                    read: () => createAsyncChunks(['^C'])
                };
                monitor.handleExecutionStart({ terminal: userTerm, execution: execCtrlC });
                await monitor.handleExecutionEnd({ terminal: userTerm, execution: execCtrlC, exitCode: 130 });

                expect(mockState.lastWarningMessage).to.be.undefined;
                expect(monitor.getCurrentFailedRecord()).to.be.undefined;
            } finally {
                monitor.dispose();
            }
        });

        it('triggers fallback handler when fixFailedExecutionWizard runs without recorded executions', async () => {
            let fallbackCalled = false;
            const monitor = new TerminalShellMonitor(
                async () => true,
                async () => { fallbackCalled = true; }
            );
            try {
                await monitor.fixFailedExecutionWizard();
                expect(fallbackCalled).to.be.true;
            } finally {
                monitor.dispose();
            }
        });

        it('does not emit unhandledRejection when fallback execution.read() rejects after 150ms timeout', async () => {
            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => {
                unhandled.push(reason);
            };
            process.on('unhandledRejection', onUnhandled);

            const monitor = new TerminalShellMonitor(async () => true);
            try {
                mockState.configurations.set('herdr-collie.terminal.failureAction', 'statusbar');
                const terminal = { name: 'zsh' } as any;
                const execution = {
                    commandLine: { value: 'pnpm test' },
                    read: () => ({
                        async *[Symbol.asyncIterator]() {
                            await new Promise(resolve => setTimeout(resolve, 180));
                            throw new Error('late stream rejection');
                        }
                    })
                };

                // Intentionally skip handleExecutionStart to exercise fallback collectTask
                const record = await monitor.handleExecutionEnd({ terminal, execution, exitCode: 1 });
                expect(record).to.exist;
                expect(record?.failed).to.be.true;

                // Wait past the 180ms rejection + event loop turn
                await new Promise(resolve => setTimeout(resolve, 80));
                expect(unhandled).to.have.lengthOf(0);
            } finally {
                process.off('unhandledRejection', onUnhandled);
                monitor.dispose();
            }
        });

        it('clears failed status bar indicator and latestByTerminal entry when the failed terminal closes', async () => {
            const closeEmitter = new MockEventEmitter<any>();
            const winAny = mockVscode.window as any;
            const origClose = winAny.onDidCloseTerminal;
            winAny.onDidCloseTerminal = closeEmitter.event;

            const monitor = new TerminalShellMonitor(async () => true);
            try {
                mockState.configurations.set('herdr-collie.terminal.failureAction', 'statusbar');
                const terminal = { name: 'zsh' } as any;
                const otherTerminal = { name: 'bash' } as any;
                const exec1 = {
                    commandLine: { value: 'npm test' },
                    read: () => createAsyncChunks(['FAIL src/a.test.ts'])
                };
                const exec2 = {
                    commandLine: { value: 'echo ok' },
                    read: () => createAsyncChunks(['ok'])
                };

                monitor.handleExecutionStart({ terminal, execution: exec1 });
                await monitor.handleExecutionEnd({ terminal, execution: exec1, exitCode: 1 });
                monitor.handleExecutionStart({ terminal: otherTerminal, execution: exec2 });
                await monitor.handleExecutionEnd({ terminal: otherTerminal, execution: exec2, exitCode: 0 });

                const sbItem = mockState.statusBarItems.find(i => i.id === 'herdr-collie.terminalFailure');
                expect(sbItem?.visible).to.be.true;
                expect(monitor.getCurrentFailedRecord()?.terminalName).to.equal('zsh');
                expect(monitor.getLatestExecution(otherTerminal)).to.exist;

                // Closing unrelated terminal removes its latestByTerminal entry but preserves active failure indicator
                closeEmitter.fire(otherTerminal);
                expect(monitor.getLatestExecution(otherTerminal)).to.be.undefined;
                expect(sbItem?.visible).to.be.true;

                // Closing failed terminal clears both latestByTerminal and the status bar indicator
                closeEmitter.fire(terminal);
                expect(monitor.getLatestExecution(terminal)).to.be.undefined;
                expect(monitor.getCurrentFailedRecord()).to.be.undefined;
                expect(sbItem?.visible).to.be.false;
            } finally {
                monitor.dispose();
                winAny.onDidCloseTerminal = origClose;
            }
        });

        it('records startedAt from handleExecutionStart rather than end timestamp', async () => {
            const monitor = new TerminalShellMonitor(async () => true);
            try {
                mockState.configurations.set('herdr-collie.terminal.failureAction', 'off');
                const terminal = { name: 'zsh' } as any;
                const execution = {
                    commandLine: { value: 'sleep 0.03' },
                    read: () => createAsyncChunks(['done'])
                };

                monitor.handleExecutionStart({ terminal, execution });
                await new Promise(resolve => setTimeout(resolve, 25));
                const record = await monitor.handleExecutionEnd({ terminal, execution, exitCode: 0 });

                expect(record).to.exist;
                expect(record!.endedAt).to.be.greaterThan(record!.startedAt);
                expect(record!.endedAt - record!.startedAt).to.be.at.least(15);
            } finally {
                monitor.dispose();
            }
        });

        it('does not clear failure indicator when a different terminal with the same name succeeds or closes', async () => {
            const closeEmitter = new MockEventEmitter<any>();
            const winAny = mockVscode.window as any;
            const origClose = winAny.onDidCloseTerminal;
            winAny.onDidCloseTerminal = closeEmitter.event;

            const monitor = new TerminalShellMonitor(async () => true);
            try {
                mockState.configurations.set('herdr-collie.terminal.failureAction', 'statusbar');
                const termA = { name: 'zsh' } as any;
                const termB = { name: 'zsh' } as any;

                const failExec = {
                    commandLine: { value: 'pnpm test' },
                    read: () => createAsyncChunks(['FAIL'])
                };
                monitor.handleExecutionStart({ terminal: termA, execution: failExec });
                await monitor.handleExecutionEnd({ terminal: termA, execution: failExec, exitCode: 1 });

                const sbItem = mockState.statusBarItems.find(i => i.id === 'herdr-collie.terminalFailure');
                expect(sbItem?.visible).to.be.true;

                // Succeeding in a different terminal with the same name must not clear termA's indicator
                const okExec = {
                    commandLine: { value: 'echo ok' },
                    read: () => createAsyncChunks(['ok'])
                };
                monitor.handleExecutionStart({ terminal: termB, execution: okExec });
                await monitor.handleExecutionEnd({ terminal: termB, execution: okExec, exitCode: 0 });
                expect(sbItem?.visible).to.be.true;
                expect(monitor.getCurrentFailedRecord()?.commandLine).to.equal('pnpm test');

                // Closing termB must not clear termA's indicator either
                closeEmitter.fire(termB);
                expect(sbItem?.visible).to.be.true;

                // Closing termA clears the indicator
                closeEmitter.fire(termA);
                expect(sbItem?.visible).to.be.false;
                expect(monitor.getCurrentFailedRecord()).to.be.undefined;
            } finally {
                monitor.dispose();
                winAny.onDidCloseTerminal = origClose;
            }
        });

        it('does not update status bar, show warnings, or dispatch prompts after dispose during async awaits', async () => {
            // 1. Disposed while draining execution stream in handleExecutionEnd
            const dispatched: string[] = [];
            const monitor1 = new TerminalShellMonitor(async (prompt) => {
                dispatched.push(prompt);
                return true;
            });
            const sbItem1 = mockState.statusBarItems.find(i => i.id === 'herdr-collie.terminalFailure');
            let releaseStream!: () => void;
            const terminal = { name: 'zsh' } as any;
            const slowExec = {
                commandLine: { value: 'pnpm test' },
                read: () => ({
                    async *[Symbol.asyncIterator]() {
                        await new Promise<void>(resolve => { releaseStream = resolve; });
                        yield 'FAIL';
                    }
                })
            };

            monitor1.handleExecutionStart({ terminal, execution: slowExec });
            const endPromise = monitor1.handleExecutionEnd({ terminal, execution: slowExec, exitCode: 1 });
            await new Promise(resolve => setTimeout(resolve, 10));
            monitor1.dispose();
            releaseStream();
            const record1 = await endPromise;

            expect(record1).to.be.undefined;
            expect(sbItem1?.visible).to.be.false;
            expect(mockState.lastWarningMessage).to.be.undefined;
            expect(dispatched).to.be.empty;

            // 2. Disposed while waiting on showWarningMessage in handleFailedExecution
            const origShowWarning = mockVscode.window.showWarningMessage;
            let resolveWarning!: (choice: string | undefined) => void;
            (mockVscode.window as any).showWarningMessage = async (msg: string, ...items: string[]) => {
                mockState.lastWarningMessage = { message: msg, items };
                return await new Promise<string | undefined>(resolve => { resolveWarning = resolve; });
            };

            const monitor2 = new TerminalShellMonitor(async (prompt) => {
                dispatched.push(prompt);
                return true;
            });
            try {
                const fastExec = {
                    commandLine: { value: 'cargo test' },
                    read: () => createAsyncChunks(['error[E0308]'])
                };
                monitor2.handleExecutionStart({ terminal, execution: fastExec });
                const endPromise2 = monitor2.handleExecutionEnd({ terminal, execution: fastExec, exitCode: 1 });
                await new Promise(resolve => setTimeout(resolve, 15));

                monitor2.dispose();
                resolveWarning('Fix with Herdr Agent');
                await endPromise2;

                expect(dispatched).to.be.empty;
                expect(monitor2.getCurrentFailedRecord()).to.be.undefined;
            } finally {
                mockVscode.window.showWarningMessage = origShowWarning;
                monitor2.dispose();
            }
        });

        it('does not clear newer failed command status bar indicator when Dismiss is clicked on an older toast', async () => {
            const origShowWarning = mockVscode.window.showWarningMessage;
            const pendingResolvers: Array<(choice: string | undefined) => void> = [];
            (mockVscode.window as any).showWarningMessage = async (msg: string, ...items: string[]) => {
                mockState.lastWarningMessage = { message: msg, items };
                return await new Promise<string | undefined>(resolve => {
                    pendingResolvers.push(resolve);
                });
            };

            const monitor = new TerminalShellMonitor(async () => true);
            try {
                const terminal = { name: 'zsh' } as any;
                const execA = {
                    commandLine: { value: 'pnpm build' },
                    read: () => createAsyncChunks(['build error'])
                };
                const execB = {
                    commandLine: { value: 'pnpm test' },
                    read: () => createAsyncChunks(['test error'])
                };

                monitor.handleExecutionStart({ terminal, execution: execA });
                const endA = monitor.handleExecutionEnd({ terminal, execution: execA, exitCode: 1 });
                await new Promise(resolve => setTimeout(resolve, 15));

                monitor.handleExecutionStart({ terminal, execution: execB });
                const endB = monitor.handleExecutionEnd({ terminal, execution: execB, exitCode: 2 });
                await new Promise(resolve => setTimeout(resolve, 15));

                expect(pendingResolvers).to.have.lengthOf(2);
                const sbItem = mockState.statusBarItems.find(i => i.id === 'herdr-collie.terminalFailure');
                expect(sbItem?.visible).to.be.true;
                expect(monitor.getCurrentFailedRecord()?.commandLine).to.equal('pnpm test');

                // Dismissing the older toast A must keep status bar indicator for newer failure B visible
                pendingResolvers[0]('Dismiss');
                await endA;
                expect(sbItem?.visible).to.be.true;
                expect(monitor.getCurrentFailedRecord()?.commandLine).to.equal('pnpm test');

                // Dismissing the current toast B clears the status bar indicator
                pendingResolvers[1]('Dismiss');
                await endB;
                expect(sbItem?.visible).to.be.false;
                expect(monitor.getCurrentFailedRecord()).to.be.undefined;
            } finally {
                mockVscode.window.showWarningMessage = origShowWarning;
                monitor.dispose();
            }
        });
    });
});
