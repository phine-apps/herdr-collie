/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import cp = require('child_process');
import { mockState, mockVscode, resetMockState, MockUri } from '../helpers/mockVscode';
import { ParsedAgent } from '../../parsers';
import {
    AGENT_PEEK_SCHEME,
    AgentPeekProvider,
    buildAgentPeekUri,
    parseAgentPeekUri
} from '../../agentPeekProvider';

function makeAgent(overrides: Partial<ParsedAgent> = {}): ParsedAgent {
    return {
        id: 'w1:p1',
        name: 'claude',
        status: 'working',
        statusType: 'working',
        statusIcon: '🟢',
        isWorking: true,
        isBlocked: false,
        workspaceId: 'w1',
        workspaceLabel: 'feat-auth',
        ...overrides
    };
}

describe('AgentPeekProvider Unit Tests', () => {
    let originalExecFile: any;
    let provider: AgentPeekProvider | undefined;

    beforeEach(() => {
        resetMockState();
        originalExecFile = cp.execFile;
        provider = undefined;
    });

    afterEach(() => {
        (cp as any).execFile = originalExecFile;
        provider?.dispose();
    });

    describe('Canonical URI Codec & Injection Rejection', () => {
        it('round-trips valid sessionName and colon-containing agentId via Uri.from and Uri.parse with identical paths and toString keys', () => {
            const uri = buildAgentPeekUri('vscode', 'w1:p1');
            expect(uri.scheme).to.equal(AGENT_PEEK_SCHEME);
            expect(uri.path).to.equal('/vscode/w1:p1.log');
            expect(uri.toString()).to.equal('herdr-peek:///vscode/w1%3Ap1.log');
            expect(uri.toString(true)).to.equal('herdr-peek:///vscode/w1:p1.log');

            expect(parseAgentPeekUri(uri)).to.deep.equal({
                sessionName: 'vscode',
                agentId: 'w1:p1'
            });

            const reparsed = MockUri.parse(uri.toString());
            expect(reparsed.path).to.equal(uri.path);
            expect(reparsed.toString()).to.equal(uri.toString());
            expect(parseAgentPeekUri(reparsed)).to.deep.equal({
                sessionName: 'vscode',
                agentId: 'w1:p1'
            });

            // Also verify parseAgentPeekUri handles percent-encoded paths directly
            const percentEncodedPathUri = MockUri.from({
                scheme: AGENT_PEEK_SCHEME,
                path: '/vscode/w1%3Ap1.log'
            });
            expect(parseAgentPeekUri(percentEncodedPathUri)).to.deep.equal({
                sessionName: 'vscode',
                agentId: 'w1:p1'
            });
        });

        it('keeps buildAgentPeekUri and Uri.parse cache keys identical when opening and refreshing colon-containing agent IDs', async () => {
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, 'line from parsed uri refresh', '');
                return {} as any;
            };

            provider = new AgentPeekProvider();
            await provider.openPeek('w1:p1', 'vscode');
            const parsedUri = MockUri.parse('herdr-peek:///vscode/w1%3Ap1.log');
            expect(provider.getCachedState(parsedUri)?.agentId).to.equal('w1:p1');
            expect(await provider.refreshPeek(parsedUri)).to.be.true;
            expect(provider.getCachedState(buildAgentPeekUri('vscode', 'w1:p1'))?.rawOutput).to.equal('line from parsed uri refresh');
        });

        it('rejects traversal paths, -flag IDs, wrong scheme, missing .log suffix, and malformed URIs', () => {
            const invalidUris: any[] = [
                MockUri.file('/vscode/w1:p1.log'),
                MockUri.from({ scheme: 'http', path: '/vscode/w1.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/w1:p1' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/../bad.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/..%2Fbad.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/%2e%2e.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/%2e%2e%5cbad.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/%252e%252e.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/-evil.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/-evil/w1.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/..%2Fbad/w1.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/a/b.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/%E0%A4%A.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, authority: 'evil', path: '/vscode/w1.log' }),
                MockUri.from({ scheme: AGENT_PEEK_SCHEME, path: '/vscode/w1.log', query: 'x=1' }),
                MockUri.parse('herdr-peek:///vscode/..%2Fbad.log'),
                null,
                undefined
            ];

            for (const candidate of invalidUris) {
                expect(parseAgentPeekUri(candidate)).to.be.null;
            }
        });

        it('throws in buildAgentPeekUri for invalid sessions or unsafe/traversal agent IDs', () => {
            expect(() => buildAgentPeekUri('-evil', 'w1:p1')).to.throw();
            expect(() => buildAgentPeekUri('../bad', 'w1:p1')).to.throw();
            expect(() => buildAgentPeekUri('', 'w1:p1')).to.throw();
            expect(() => buildAgentPeekUri('vscode', '-evil')).to.throw();
            expect(() => buildAgentPeekUri('vscode', '../bad')).to.throw();
            expect(() => buildAgentPeekUri('vscode', 'a/b')).to.throw();
            expect(() => buildAgentPeekUri('vscode', '..')).to.throw();
        });
    });

    describe('openPeek, ANSI Stripping & Document Rendering', () => {
        it('executes herdr agent read with skipAutoStart, strips ANSI/OSC sequences, renders metadata header, and opens Virtual Document', async () => {
            const execCalls: Array<{ file: string; args: string[]; options: any }> = [];
            (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const options = typeof optionsOrCb === 'function' ? undefined : optionsOrCb;
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                execCalls.push({ file, args, options });
                const rawAnsi =
                    '\x1b]7501;state=blocked;kind=permission\x07' +
                    '\x1b[32mRunning tests...\x1b[0m\r\n' +
                    '\x1b]0;claude\x1b\\' +
                    '\x1b[33mAllow `pnpm test`? (y/n)\x1b[0m\n';
                callback?.(null, rawAnsi, '');
                return {} as any;
            };

            const fixedNow = new Date(2026, 11, 5, 10, 32, 15).getTime();
            provider = new AgentPeekProvider({ now: () => fixedNow });
            mockVscode.workspace.registerTextDocumentContentProvider(AGENT_PEEK_SCHEME, provider);
            provider.syncAgentMetadata('vscode', [
                makeAgent({
                    id: 'w1:p1',
                    name: 'claude',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    blockedKind: 'permission',
                    statusMessage: 'Run pnpm test?'
                })
            ]);

            const opened = await provider.openPeek('w1:p1', 'vscode');
            expect(opened).to.be.true;

            expect(execCalls).to.have.lengthOf(1);
            expect(execCalls[0].file).to.equal('herdr');
            expect(execCalls[0].args).to.deep.equal([
                '--session', 'vscode', 'agent', 'read', 'w1:p1',
                '--source', 'recent-unwrapped', '--lines', '50'
            ]);
            expect(execCalls[0].options?.skipAutoStart).to.be.true;

            expect(mockState.openedTextDocuments).to.have.lengthOf(1);
            expect(mockState.shownDocuments).to.have.lengthOf(1);
            expect(mockState.openedTextDocuments[0].uri.toString()).to.equal('herdr-peek:///vscode/w1%3Ap1.log');

            const content = mockState.openedTextDocuments[0].content;
            const lines = content.split('\n');
            expect(lines[0]).to.equal('=== Herdr Agent Peek: claude (w1:p1) ===');
            expect(lines[1]).to.include('Session: vscode');
            expect(lines[1]).to.include('Workspace: feat-auth');
            expect(lines[1]).to.include('Status: 🔴 blocked:permission');
            expect(lines[1]).to.include('Lines: 50');
            expect(lines[2]).to.equal('Message: Run pnpm test?');
            expect(lines[3]).to.equal('-'.repeat(80));
            expect(content).to.include('Running tests...');
            expect(content).to.include('Allow `pnpm test`? (y/n)');
            expect(content).to.not.include('\x1b');
            expect(content).to.not.include('7501');
        });

        it('renders fallback "(No output available)" when stripped output is empty and rejects unsafe targets', async () => {
            let cliCalls = 0;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                cliCalls++;
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, '\x1b[2J\x1b[H', '');
                return {} as any;
            };

            provider = new AgentPeekProvider();
            mockVscode.workspace.registerTextDocumentContentProvider(AGENT_PEEK_SCHEME, provider);

            expect(await provider.openPeek('../bad', 'vscode')).to.be.false;
            expect(await provider.openPeek('agent%1', 'vscode')).to.be.false;
            expect(await provider.openPeek('-evil', 'vscode')).to.be.false;
            expect(await provider.openPeek('w1:p1', '-bad')).to.be.false;
            expect(cliCalls).to.equal(0);

            const opened = await provider.openPeek('w1:p1', 'vscode');
            expect(opened).to.be.true;
            expect(cliCalls).to.equal(1);

            const uri = buildAgentPeekUri('vscode', 'w1:p1');
            const rendered = provider.provideTextDocumentContent(uri as any);
            expect(rendered.split('\n')[0]).to.equal('=== Herdr Agent Peek: w1:p1 ===');
            expect(rendered).to.include('(No output available)');
        });

        it('shows error message without caching phantom state on first-time read failure, and renders inline error banner on already-open tab failure', async () => {
            let shouldFail = true;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (shouldFail) {
                    callback?.(new Error('pane disappeared'), '', 'pane disappeared');
                } else {
                    callback?.(null, 'initial line', '');
                }
                return {} as any;
            };

            provider = new AgentPeekProvider();
            const uri = buildAgentPeekUri('vscode', 'w1:p1');

            // First-time open failure
            expect(await provider.openPeek('w1:p1', 'vscode')).to.be.false;
            expect(provider.getCachedState(uri as any)).to.be.undefined;
            expect(mockState.openedTextDocuments).to.be.empty;
            expect(mockState.lastWarningMessage?.message).to.include('Failed to read agent output: pane disappeared');

            // Successful open followed by refresh failure
            shouldFail = false;
            expect(await provider.openPeek('w1:p1', 'vscode')).to.be.true;
            shouldFail = true;
            expect(await provider.refreshPeek(uri as any)).to.be.false;

            const state = provider.getCachedState(uri as any);
            expect(state).to.exist;
            expect(state?.errorMessage).to.equal('pane disappeared');
            const text = provider.provideTextDocumentContent(uri as any);
            expect(text).to.include('Failed to read agent output: pane disappeared');
        });
    });

    describe('setPeekLines & Overlapping Fetch Coalescing (fetchSeq)', () => {
        it('updates the same canonical URI in-place when switching between 50, 200, and 500 lines', async () => {
            const lineArgs: string[] = [];
            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                const linesIdx = args.indexOf('--lines');
                const requestedLines = linesIdx >= 0 ? args[linesIdx + 1] : '';
                lineArgs.push(requestedLines);
                callback?.(null, `output for ${requestedLines} lines`, '');
                return {} as any;
            };

            provider = new AgentPeekProvider();
            const changedUris: string[] = [];
            provider.onDidChange((u) => changedUris.push(u.toString()));

            await provider.openPeek('w1:p1', 'vscode', 50);
            const canonicalUri = buildAgentPeekUri('vscode', 'w1:p1');
            expect(mockState.openedTextDocuments).to.have.lengthOf(1);

            expect(await provider.setPeekLines(canonicalUri as any, 200)).to.be.true;
            expect(await provider.setPeekLines(canonicalUri as any, 500)).to.be.true;

            expect(lineArgs).to.deep.equal(['50', '200', '500']);
            expect(mockState.openedTextDocuments).to.have.lengthOf(1);
            expect(changedUris).to.deep.equal([
                'herdr-peek:///vscode/w1%3Ap1.log',
                'herdr-peek:///vscode/w1%3Ap1.log',
                'herdr-peek:///vscode/w1%3Ap1.log'
            ]);
            expect(provider.getCachedState(canonicalUri as any)?.lines).to.equal(500);

            const content = provider.provideTextDocumentContent(canonicalUri as any);
            expect(content).to.include('Lines: 500');
            expect(content).to.include('output for 500 lines');
        });

        it('discards stale out-of-order fetch responses without reverting newer lines, output, or error state', async () => {
            const pendingCallbacks: Array<(err: Error | null, stdout: string, stderr: string) => void> = [];
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                pendingCallbacks.push(callback);
                return {} as any;
            };

            provider = new AgentPeekProvider();
            const uri = buildAgentPeekUri('vscode', 'w1:p1');

            const initialPromise = provider.openPeek('w1:p1', 'vscode', 50);
            pendingCallbacks[0](null, 'initial output', '');
            expect(await initialPromise).to.be.true;

            const changedAfterInitial: string[] = [];
            provider.onDidChange((u) => changedAfterInitial.push(u.toString()));

            // Start slow refresh #1 (50 lines), then start #2 (setPeekLines 200) and resolve #2 first
            const slowRefreshPromise = provider.refreshPeek(uri as any);
            const fastLinesPromise = provider.setPeekLines(uri as any, 200);

            expect(pendingCallbacks).to.have.lengthOf(3);
            pendingCallbacks[2](null, 'fresh 200-line output', '');
            expect(await fastLinesPromise).to.be.true;
            expect(changedAfterInitial).to.have.lengthOf(1);

            // Now resolve slow #1 with stale text -> must be discarded cleanly
            pendingCallbacks[1](null, 'stale 50-line output', '');
            expect(await slowRefreshPromise).to.be.false;

            const stateAfterStaleSuccess = provider.getCachedState(uri as any);
            expect(stateAfterStaleSuccess?.lines).to.equal(200);
            expect(stateAfterStaleSuccess?.rawOutput).to.equal('fresh 200-line output');
            expect(stateAfterStaleSuccess?.errorMessage).to.be.undefined;
            expect(changedAfterInitial).to.have.lengthOf(1);

            // Also verify stale error callback resolves after newer refresh without injecting error banner
            const slowFailPromise = provider.refreshPeek(uri as any);
            const fastWinPromise = provider.setPeekLines(uri as any, 500);
            expect(pendingCallbacks).to.have.lengthOf(5);
            pendingCallbacks[4](null, 'fresh 500-line output', '');
            expect(await fastWinPromise).to.be.true;

            pendingCallbacks[3](new Error('stale timeout'), '', 'stale timeout');
            expect(await slowFailPromise).to.be.false;
            expect(provider.getCachedState(uri as any)?.lines).to.equal(500);
            expect(provider.getCachedState(uri as any)?.errorMessage).to.be.undefined;
            expect(provider.provideTextDocumentContent(uri as any)).to.include('fresh 500-line output');
        });
    });

    describe('provideCodeLenses & Live syncAgentMetadata', () => {
        it('renders conditional Approve/Deny and Acknowledge CodeLenses accurately across blockedKind and unacknowledged states', async () => {
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, 'line 1', '');
                return {} as any;
            };

            provider = new AgentPeekProvider();
            await provider.openPeek('w1:p1', 'vscode', 50);
            const uri = buildAgentPeekUri('vscode', 'w1:p1');
            const doc = { uri } as any;

            const getCommands = () => provider!.provideCodeLenses(doc).map(cl => ({
                line: cl.range.start.line,
                char: cl.range.start.character,
                title: cl.command?.title,
                command: cl.command?.command,
                args: cl.command?.arguments
            }));

            // 1. No metadata yet -> only base 4 CodeLenses at Range(0, 0, 0, 0)
            let lenses = getCommands();
            expect(lenses.every(l => l.line === 0 && l.char === 0)).to.be.true;
            expect(lenses.map(l => l.command)).to.deep.equal([
                'herdr-collie.refreshPeekOutput',
                'herdr-collie.changePeekLines',
                'herdr-collie.replyFromPeek',
                'herdr-collie.focusFromPeek'
            ]);
            expect(lenses[1].title).to.include('50 -> 200 Lines');
            expect(lenses[1].args).to.deep.equal([uri, 200]);

            // 2. blockedKind === 'permission' -> shows Approve (y) & Deny (n)
            let contentChanged = 0;
            let lensesChanged = 0;
            provider.onDidChange(() => contentChanged++);
            provider.onDidChangeCodeLenses(() => lensesChanged++);

            provider.syncAgentMetadata('vscode', [
                makeAgent({ status: 'blocked', statusType: 'blocked', statusIcon: '🔴', isWorking: false, isBlocked: true, blockedKind: 'permission' })
            ]);
            expect(contentChanged).to.equal(1);
            expect(lensesChanged).to.equal(1);
            lenses = getCommands();
            expect(lenses.map(l => l.command)).to.deep.equal([
                'herdr-collie.refreshPeekOutput',
                'herdr-collie.changePeekLines',
                'herdr-collie.replyFromPeek',
                'herdr-collie.approveFromPeek',
                'herdr-collie.denyFromPeek',
                'herdr-collie.focusFromPeek'
            ]);

            // 3. blockedKind === undefined -> also shows Approve (y) & Deny (n)
            provider.syncAgentMetadata('vscode', [
                makeAgent({ status: 'blocked', statusType: 'blocked', statusIcon: '🔴', isWorking: false, isBlocked: true, blockedKind: undefined })
            ]);
            expect(getCommands().map(l => l.command)).to.include('herdr-collie.approveFromPeek');
            expect(getCommands().map(l => l.command)).to.include('herdr-collie.denyFromPeek');

            // 4. blockedKind === 'question' and 'auth' -> omits Approve (y) & Deny (n)
            for (const kind of ['question', 'auth'] as const) {
                provider.syncAgentMetadata('vscode', [
                    makeAgent({ status: 'blocked', statusType: 'blocked', statusIcon: '🔴', isWorking: false, isBlocked: true, blockedKind: kind })
                ]);
                const cmds = getCommands().map(l => l.command);
                expect(cmds).to.not.include('herdr-collie.approveFromPeek');
                expect(cmds).to.not.include('herdr-collie.denyFromPeek');
            }

            // 5. Unacknowledged unreadDone -> adds Acknowledge CodeLens live on open tab
            provider.syncAgentMetadata('vscode', [
                makeAgent({
                    status: 'done',
                    statusType: 'done',
                    statusIcon: '⚪',
                    isWorking: false,
                    isBlocked: false,
                    unacknowledged: true,
                    unacknowledgedReason: 'done'
                })
            ]);
            expect(getCommands().map(l => l.command)).to.deep.equal([
                'herdr-collie.refreshPeekOutput',
                'herdr-collie.changePeekLines',
                'herdr-collie.replyFromPeek',
                'herdr-collie.acknowledgeFromPeek',
                'herdr-collie.focusFromPeek'
            ]);

            // 6. Active unacknowledged error -> shows Acknowledge; errorAcknowledged -> hides Acknowledge
            provider.syncAgentMetadata('vscode', [
                makeAgent({
                    status: 'error',
                    statusType: 'error',
                    statusIcon: '❌',
                    isWorking: false,
                    isBlocked: false,
                    isError: true,
                    unacknowledged: true,
                    unacknowledgedReason: 'error'
                })
            ]);
            expect(getCommands().map(l => l.command)).to.include('herdr-collie.acknowledgeFromPeek');

            provider.syncAgentMetadata('vscode', [
                makeAgent({
                    status: 'error',
                    statusType: 'error',
                    statusIcon: '❌',
                    isWorking: false,
                    isBlocked: false,
                    isError: true,
                    unacknowledged: false,
                    errorAcknowledged: true
                })
            ]);
            expect(getCommands().map(l => l.command)).to.not.include('herdr-collie.acknowledgeFromPeek');

            // 7. Non-matching session does not mutate vscode tab; non-herdr-peek doc gets empty CodeLenses
            provider.syncAgentMetadata('other-session', [
                makeAgent({ status: 'blocked', statusType: 'blocked', isBlocked: true, blockedKind: 'permission' })
            ]);
            expect(getCommands().map(l => l.command)).to.not.include('herdr-collie.approveFromPeek');
            expect(provider.provideCodeLenses({ uri: MockUri.file('/repo/file.ts') } as any)).to.deep.equal([]);
        });
    });

    describe('Lifecycle Cleanup & Deferred Refresh Timers', () => {
        it('cancels pending scheduleDeferredRefresh timers on handleDocumentClosed and keeps state if URI still open', async () => {
            let readCount = 0;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                readCount++;
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, `read #${readCount}`, '');
                return {} as any;
            };

            provider = new AgentPeekProvider();
            await provider.openPeek('w1:p1', 'vscode', 50);
            const uri = buildAgentPeekUri('vscode', 'w1:p1');
            expect(readCount).to.equal(1);

            // Rapid scheduleDeferredRefresh calls coalesce to 1 refresh
            provider.scheduleDeferredRefresh(uri as any, 20);
            provider.scheduleDeferredRefresh(uri as any, 20);
            await new Promise(r => setTimeout(r, 45));
            expect(readCount).to.equal(2);

            // Closing one reference while another open URI remains preserves state and timer
            provider.scheduleDeferredRefresh(uri as any, 25);
            provider.handleDocumentClosed(uri as any, [uri as any]);
            expect(provider.getCachedState(uri as any)).to.exist;
            await new Promise(r => setTimeout(r, 45));
            expect(readCount).to.equal(3);

            // Closing last document removes cached state and cancels pending deferred refresh
            provider.scheduleDeferredRefresh(uri as any, 25);
            provider.handleDocumentClosed(uri as any, []);
            expect(provider.getCachedState(uri as any)).to.be.undefined;
            await new Promise(r => setTimeout(r, 50));
            expect(readCount).to.equal(3);
            expect(provider.getCachedState(uri as any)).to.be.undefined;
        });

        it('does not resurrect closed or disposed tab state when an in-flight read resolves afterward', async () => {
            const pendingCallbacks: Array<(err: Error | null, stdout: string, stderr: string) => void> = [];
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                pendingCallbacks.push(callback);
                return {} as any;
            };

            provider = new AgentPeekProvider();
            const uri = buildAgentPeekUri('vscode', 'w1:p1');

            const initialOpen = provider.openPeek('w1:p1', 'vscode', 50);
            pendingCallbacks[0](null, 'first', '');
            await initialOpen;

            const inflightRefresh = provider.refreshPeek(uri as any);
            provider.handleDocumentClosed(uri as any);
            expect(provider.getCachedState(uri as any)).to.be.undefined;

            pendingCallbacks[1](null, 'late resurrection attempt', '');
            expect(await inflightRefresh).to.be.false;
            expect(provider.getCachedState(uri as any)).to.be.undefined;

            // Also check dispose during initial openPeek
            const lateOpen = provider.openPeek('w1:p2', 'vscode', 50);
            provider.dispose();
            pendingCallbacks[2](null, 'late open after dispose', '');
            expect(await lateOpen).to.be.false;
            expect(mockState.openedTextDocuments).to.have.lengthOf(1);
        });

        it('sanitizes workspaceId fallback in header and cleans up state when openTextDocument fails on initial open', async () => {
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, 'line 1', '');
                return {} as any;
            };

            provider = new AgentPeekProvider({
                resolveAgentMetadata: () => ({
                    id: 'w1:p1',
                    name: 'claude',
                    status: 'working',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'ws\x1b[31m-1\ninjected'
                })
            });
            mockVscode.workspace.registerTextDocumentContentProvider(AGENT_PEEK_SCHEME, provider);

            await provider.openPeek('w1:p1', 'vscode', 50);
            const content = mockState.openedTextDocuments[0].content;
            expect(content).to.include('Workspace: Workspace ws-1 injected');
            expect(content).to.not.include('\x1b');

            // Initial openTextDocument failure leaves no dangling cache state or openedKeys
            const uri2 = buildAgentPeekUri('vscode', 'w1:p2');
            const origOpenDoc = mockVscode.workspace.openTextDocument;
            (mockVscode.workspace as any).openTextDocument = async () => {
                throw new Error('openTextDocument failed');
            };
            let caught: unknown;
            try {
                await provider.openPeek('w1:p2', 'vscode', 50);
            } catch (err) {
                caught = err;
            } finally {
                (mockVscode.workspace as any).openTextDocument = origOpenDoc;
            }
            expect(caught).to.be.instanceOf(Error);
            expect(provider.getCachedState(uri2 as any)).to.be.undefined;
        });

        it('registers restored tabs in openedKeys on refreshPeek/setPeekLines and avoids adding openedKeys if closed or disposed during showTextDocument', async () => {
            let shouldFail = false;
            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (shouldFail) {
                    callback?.(new Error('transient read error'), '', 'transient read error');
                } else {
                    const linesIdx = args.indexOf('--lines');
                    const linesVal = linesIdx >= 0 ? args[linesIdx + 1] : '50';
                    callback?.(null, `restored output (${linesVal})`, '');
                }
                return {} as any;
            };

            // 1. Restored tab via refreshPeek -> syncAgentMetadata & transient error resilience work
            provider = new AgentPeekProvider();
            const restoredUri = buildAgentPeekUri('vscode', 'w1:p1');
            expect(await provider.refreshPeek(restoredUri as any)).to.be.true;

            let changedUris: string[] = [];
            let codeLensChangeCount = 0;
            provider.onDidChange((u) => { changedUris.push(u.toString()); });
            provider.onDidChangeCodeLenses(() => { codeLensChangeCount++; });

            provider.syncAgentMetadata('vscode', [
                makeAgent({ id: 'w1:p1', status: 'blocked', statusType: 'blocked', isBlocked: true, blockedKind: 'permission' })
            ]);
            expect(changedUris).to.deep.equal([restoredUri.toString()]);
            expect(codeLensChangeCount).to.equal(1);

            shouldFail = true;
            expect(await provider.refreshPeek(restoredUri as any)).to.be.false;
            expect(provider.getCachedState(restoredUri as any)).to.exist;
            expect(provider.getCachedState(restoredUri as any)?.errorMessage).to.equal('transient read error');

            // 2. Restored tab via setPeekLines -> syncAgentMetadata fires live updates
            shouldFail = false;
            const restoredUri2 = buildAgentPeekUri('vscode', 'w1:p2');
            expect(await provider.setPeekLines(restoredUri2 as any, 200)).to.be.true;
            changedUris = [];
            codeLensChangeCount = 0;
            provider.syncAgentMetadata('vscode', [
                makeAgent({ id: 'w1:p1', status: 'blocked', statusType: 'blocked', isBlocked: true, blockedKind: 'permission' }),
                makeAgent({ id: 'w1:p2', status: 'done', statusType: 'done', isWorking: false, unacknowledged: true, unacknowledgedReason: 'done' })
            ]);
            expect(changedUris).to.deep.equal([restoredUri2.toString()]);
            expect(codeLensChangeCount).to.equal(1);

            // 3. Closing tab while await showTextDocument is pending prevents openPeek from returning true or re-adding openedKeys
            const origShowDoc = mockVscode.window.showTextDocument;
            let resolveShowDoc!: (doc: any) => void;
            (mockVscode.window as any).showTextDocument = () => new Promise(resolve => { resolveShowDoc = resolve; });

            try {
                const closingUri = buildAgentPeekUri('vscode', 'w1:p3');
                const openPromise = provider.openPeek('w1:p3', 'vscode', 50);
                await new Promise(r => setTimeout(r, 10));
                provider.handleDocumentClosed(closingUri as any, []);
                resolveShowDoc({});
                expect(await openPromise).to.be.false;
                expect(provider.getCachedState(closingUri as any)).to.be.undefined;

                // syncAgentMetadata must not fire for closed tab
                changedUris = [];
                provider.syncAgentMetadata('vscode', [
                    makeAgent({ id: 'w1:p1', status: 'blocked', statusType: 'blocked', isBlocked: true, blockedKind: 'permission' }),
                    makeAgent({ id: 'w1:p2', status: 'done', statusType: 'done', isWorking: false, unacknowledged: true, unacknowledgedReason: 'done' }),
                    makeAgent({ id: 'w1:p3', status: 'error', statusType: 'error' })
                ]);
                expect(changedUris).to.deep.equal([]);
            } finally {
                (mockVscode.window as any).showTextDocument = origShowDoc;
            }
        });

        it('does not delete newer fetchSeq state when an earlier openTextDocument rejects', async () => {
            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                const linesIdx = args.indexOf('--lines');
                const linesVal = linesIdx >= 0 ? args[linesIdx + 1] : '50';
                callback?.(null, `output (${linesVal})`, '');
                return {} as any;
            };

            provider = new AgentPeekProvider();
            const uri = buildAgentPeekUri('vscode', 'w1:p9');
            const origOpenDoc = mockVscode.workspace.openTextDocument;
            let rejectFirstOpen!: (err: Error) => void;
            let openCallCount = 0;

            (mockVscode.workspace as any).openTextDocument = (targetUri: any) => {
                openCallCount++;
                if (openCallCount === 1) {
                    return new Promise((_, reject) => { rejectFirstOpen = reject; });
                }
                return origOpenDoc(targetUri);
            };

            try {
                const firstOpen = provider.openPeek('w1:p9', 'vscode', 50);
                await new Promise(r => setTimeout(r, 10));
                const secondOpen = provider.openPeek('w1:p9', 'vscode', 200);
                expect(await secondOpen).to.be.true;

                rejectFirstOpen(new Error('first open failed'));
                let caught: unknown;
                try {
                    await firstOpen;
                } catch (err) {
                    caught = err;
                }
                expect(caught).to.be.instanceOf(Error);

                const state = provider.getCachedState(uri as any);
                expect(state).to.exist;
                expect(state?.lines).to.equal(200);
                expect(state?.rawOutput).to.equal('output (200)');
            } finally {
                (mockVscode.workspace as any).openTextDocument = origOpenDoc;
            }
        });
    });
});
