/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import cp = require('child_process');
import { mockState, mockVscode, resetMockState } from '../helpers/mockVscode';
import { createTerminalBridge, createSessionSwitchCoordinator, fetchRunningSessions, getSessionName, isHerdrTerminalName, sendPromptToHerdr } from '../../herdrBridge';
import { HerdrSocketClient } from '../../socketClient';

describe('herdrBridge Unit Tests', () => {
    let originalExecFile: any;
    let originalTerminalsDescriptor: PropertyDescriptor | undefined;
    let originalCreateTerminal: any;
    let originalOnDidOpenTerminal: any;
    let originalOnDidCloseTerminal: any;
    let execFileCalls: string[][];

    beforeEach(() => {
        resetMockState();
        execFileCalls = [];
        originalExecFile = cp.execFile;
        originalTerminalsDescriptor = Object.getOwnPropertyDescriptor(mockVscode.window, 'terminals');
        originalCreateTerminal = (mockVscode.window as any).createTerminal;
        originalOnDidOpenTerminal = (mockVscode.window as any).onDidOpenTerminal;
        originalOnDidCloseTerminal = (mockVscode.window as any).onDidCloseTerminal;

        (cp as any).execFile = (file: string, args: string[], optionsOrCallback?: any, callback?: any) => {
            execFileCalls.push(args);
            const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
            if (cb) {
                if (args[0] === 'session' && args[1] === 'list') {
                    cb(null, JSON.stringify({ sessions: [{ name: 'vscode', default: false, running: true }] }), '');
                } else {
                    cb(null, '{}', '');
                }
            }
            return {} as any;
        };
    });

    afterEach(() => {
        (cp as any).execFile = originalExecFile;
        if (originalTerminalsDescriptor) {
            Object.defineProperty(mockVscode.window, 'terminals', originalTerminalsDescriptor);
        } else {
            delete (mockVscode.window as any).terminals;
        }
        if (originalCreateTerminal !== undefined) {
            (mockVscode.window as any).createTerminal = originalCreateTerminal;
        } else {
            delete (mockVscode.window as any).createTerminal;
        }
        if (originalOnDidOpenTerminal !== undefined) {
            (mockVscode.window as any).onDidOpenTerminal = originalOnDidOpenTerminal;
        } else {
            delete (mockVscode.window as any).onDidOpenTerminal;
        }
        if (originalOnDidCloseTerminal !== undefined) {
            (mockVscode.window as any).onDidCloseTerminal = originalOnDidCloseTerminal;
        } else {
            delete (mockVscode.window as any).onDidCloseTerminal;
        }
    });

    it('cancels pending restore timers when TerminalBridge is disposed', async () => {
        const sentTexts: string[] = [];
        const mockTerminal: any = {
            name: 'Herdr (vscode)',
            exitStatus: undefined,
            processId: Promise.resolve(undefined), // undefined skips pgrep / ps check (returns false)
            sendText: (text: string) => sentTexts.push(text),
            show: () => {},
            dispose: () => {}
        };
        (mockVscode.window as any).terminals = [mockTerminal];

        // Stub which/where to report herdr exists without spawning
        (cp as any).execFile = (file: string, args: string[], optionsOrCallback?: any, callback?: any) => {
            execFileCalls.push([file, ...args]);
            const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
            if (cb) {
                if (args[0] === '--session') {
                    cb(null, 'ok', '');
                } else {
                    cb(null, '/usr/local/bin/herdr', '');
                }
            }
            return {} as any;
        };

        const bridge = createTerminalBridge(() => {}, {
            ensureServerRunning: async () => true
        });
        await bridge.restoreTerminalIfNeeded('vscode', mockTerminal);
        bridge.dispose();

        // Wait longer than the initial 600ms timer to confirm it was cancelled
        await new Promise(resolve => setTimeout(resolve, 700));
        expect(sentTexts).to.be.empty;
    });

    it('cancels pending restore timer when openOrAttachTerminal manually sends command within 600ms', async () => {
        const sentTexts: string[] = [];
        const mockTerminal: any = {
            name: 'Herdr (vscode)',
            exitStatus: undefined,
            processId: Promise.resolve(undefined),
            sendText: (text: string) => sentTexts.push(text),
            show: () => {},
            dispose: () => {}
        };
        (mockVscode.window as any).terminals = [mockTerminal];
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(null, '/usr/local/bin/herdr', '');
            return {} as any;
        };

        const bridge = createTerminalBridge(() => {}, {
            ensureServerRunning: async () => true
        });
        try {
            await bridge.restoreTerminalIfNeeded('vscode', mockTerminal);
            await bridge.openOrAttachTerminal('w1', false, 'App', 'vscode');
            await new Promise(resolve => setTimeout(resolve, 750));
            expect(sentTexts).to.deep.equal(['herdr --session vscode']);
        } finally {
            bridge.dispose();
        }
    });

    it('does not collide default "Herdr" terminal with "vscode" session in openOrAttachTerminal', async () => {
        const defaultTerminalCalls: string[] = [];
        const createdTerminals: Array<{ name: string; sent: string[] }> = [];

        const defaultTerminal: any = {
            name: 'Herdr',
            exitStatus: undefined,
            processId: Promise.resolve(undefined),
            sendText: (text: string) => defaultTerminalCalls.push(text),
            show: () => {},
            dispose: () => {}
        };
        (mockVscode.window as any).terminals = [defaultTerminal];
        (mockVscode.window as any).createTerminal = (opts: { name: string }) => {
            const rec = { name: opts.name, sent: [] as string[] };
            createdTerminals.push(rec);
            return {
                name: opts.name,
                exitStatus: undefined,
                processId: Promise.resolve(undefined),
                sendText: (text: string) => rec.sent.push(text),
                show: () => {},
                dispose: () => {}
            };
        };

        const startedSessions: Array<string | undefined> = [];
        const bridge = createTerminalBridge(() => {}, {
            ensureServerRunning: async (session) => {
                startedSessions.push(session);
                return true;
            }
        });
        try {
            await bridge.openOrAttachTerminal('', false, 'vscode', 'vscode');
            expect(defaultTerminalCalls).to.be.empty;
            expect(createdTerminals).to.have.lengthOf(1);
            expect(createdTerminals[0].name).to.equal('Herdr (vscode)');
            expect(createdTerminals[0].sent).to.deep.equal(['herdr --session vscode']);

            await bridge.openOrAttachTerminal('ws-1', false, 'malicious', '--evil');
            expect(createdTerminals).to.have.lengthOf(2);
            expect(createdTerminals[1].name).to.equal('Herdr (evil)');
            expect(createdTerminals[1].sent).to.deep.equal(['herdr --session evil']);
            expect(startedSessions).to.deep.equal(['vscode', 'evil']);
            expect(execFileCalls).to.deep.include(['--session', 'evil', 'workspace', 'focus', 'ws-1']);
        } finally {
            bridge.dispose();
        }
    });

    it('sanitizes session extracted from restored terminal name consistently across server start and sendText', async () => {
        const sentTexts: string[] = [];
        const startedSessions: Array<string | undefined> = [];
        const mockTerminal: any = {
            name: 'Herdr (--bad;name)',
            exitStatus: undefined,
            processId: Promise.resolve(undefined),
            sendText: (text: string) => sentTexts.push(text),
            show: () => {},
            dispose: () => {}
        };
        (mockVscode.window as any).terminals = [mockTerminal];

        const bridge = createTerminalBridge(() => {}, {
            ensureServerRunning: async (session) => {
                startedSessions.push(session);
                return true;
            }
        });
        try {
            await bridge.restoreTerminalIfNeeded('vscode', mockTerminal);
            await new Promise(resolve => setTimeout(resolve, 650));
            expect(startedSessions).to.deep.equal(['badname']);
            expect(sentTexts).to.deep.equal(['herdr --session badname']);
        } finally {
            bridge.dispose();
        }
    });

    it('uses socketClient.getSnapshot() for active session in sendPromptToHerdr without spawning workspace/pane/agent CLI calls', async () => {
        mockState.configurations.set('herdr-collie.sessionName', 'vscode');

        let snapshotCalls = 0;
        const fakeSocket = {
            isConnected: true,
            getSnapshot: async () => {
                snapshotCalls++;
                return {
                    workspaces: [{ workspace_id: 'w1', label: 'herdr-collie', cwd: '/repo/herdr-collie' }],
                    panes: [{ pane_id: 'w1:p1', name: 'claude', workspace_id: 'w1', foreground_cwd: '/repo/herdr-collie', command: 'claude' }],
                    agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'idle', workspace_id: 'w1' }]
                };
            }
        } as unknown as HerdrSocketClient;

        const ok = await sendPromptToHerdr({
            activeSidebarSession: 'vscode',
            socketClient: fakeSocket,
            richText: 'Check tests',
            successMsg: 'Sent!',
            quickPickTitle: 'Send Prompt'
        });

        expect(ok).to.be.true;
        expect(snapshotCalls).to.equal(1);

        // Discovery CLI calls (workspace/pane/agent list) must NOT be spawned for active socket-connected session
        const discoveryCalls = execFileCalls.filter(
            args => args[0] === '--session' && ['workspace', 'pane', 'agent'].includes(args[2]) && args[3] === 'list'
        );
        expect(discoveryCalls).to.be.empty;
        expect(execFileCalls).to.deep.include(['--session', 'vscode', 'agent', 'prompt', '--', 'w1:p1', 'Check tests']);
    });

    it('invalidates stale session switch generations in createSessionSwitchCoordinator', async () => {
        const coordinator = createSessionSwitchCoordinator();

        const results: string[] = [];
        const runSwitch = async (session: string, delayMs: number) => {
            const token = coordinator.begin();
            await new Promise(resolve => setTimeout(resolve, delayMs));
            if (coordinator.isLatest(token)) {
                results.push(session);
            }
        };

        await Promise.all([
            runSwitch('older-slow', 40),
            (async () => {
                await new Promise(resolve => setTimeout(resolve, 10));
                await runSwitch('newer-fast', 5);
            })()
        ]);

        expect(results).to.deep.equal(['newer-fast']);

        const pendingToken = coordinator.begin();
        coordinator.invalidate();
        expect(coordinator.isLatest(pendingToken)).to.be.false;
    });

    it('resets pending target safely in runSwitch when task throws and prevents stale failure from clearing newer switch', async () => {
        const coordinator = createSessionSwitchCoordinator();

        let threw = false;
        try {
            await coordinator.runSwitch('failing-session', async () => {
                expect(coordinator.getPendingTarget()).to.equal('failing-session');
                throw new Error('server start error');
            });
        } catch {
            threw = true;
        }
        expect(threw).to.be.true;
        expect(coordinator.getPendingTarget()).to.be.null;

        // Overlap: slow failing switch must not clear newer active pending target
        const slowSwitch = coordinator.runSwitch('slow-old', async () => {
            await new Promise(resolve => setTimeout(resolve, 40));
            throw new Error('slow fail');
        }).catch(() => false);

        await new Promise(resolve => setTimeout(resolve, 10));
        const fastSwitch = coordinator.runSwitch('fast-new', async (isLatest) => {
            expect(coordinator.getPendingTarget()).to.equal('fast-new');
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(isLatest()).to.be.true;
        });

        await slowSwitch;
        // fast-new is still running when slow-old finishes/rejects
        expect(coordinator.getPendingTarget()).to.equal('fast-new');
        expect(await fastSwitch).to.be.true;
        expect(coordinator.getPendingTarget()).to.be.null;
    });

    it('falls back to "vscode" in getSessionName() when configured sessionName is unsafe or invalid', () => {
        mockState.configurations.set('herdr-collie.sessionName', '--evil');
        expect(getSessionName()).to.equal('vscode');

        mockState.configurations.set('herdr-collie.sessionName', 'bad;session');
        expect(getSessionName()).to.equal('vscode');

        mockState.configurations.set('herdr-collie.sessionName', '  team_alpha-1  ');
        expect(getSessionName()).to.equal('team_alpha-1');
    });

    it('coalesces concurrent openOrAttachTerminal calls and rejects unsafe CLI targets', async () => {
        let createTerminalCalls = 0;
        const createdTerminals: any[] = [];
        (mockVscode.window as any).createTerminal = (opts: any) => {
            createTerminalCalls++;
            const term: any = {
                name: opts.name,
                exitStatus: undefined,
                processId: Promise.resolve(undefined),
                sendText: () => {},
                show: () => {},
                dispose: () => {}
            };
            createdTerminals.push(term);
            return term;
        };
        Object.defineProperty(mockVscode.window, 'terminals', {
            configurable: true,
            get: () => createdTerminals
        });
        (mockVscode.window as any).onDidOpenTerminal = () => ({ dispose: () => {} });
        (mockVscode.window as any).onDidCloseTerminal = () => ({ dispose: () => {} });

        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execFileCalls.push(args);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (callback) {
                setTimeout(() => callback(null, '', ''), 20);
            }
            return {} as any;
        };

        const bridge = createTerminalBridge(
            () => {},
            { ensureServerRunning: async () => true }
        );
        try {
            // Reject unsafe target / unsafe tabId / unsafe workspaceId before issuing CLI commands or terminals
            await bridge.openOrAttachTerminal('-evil-id', false, 'Bad', 'vscode');
            await bridge.openOrAttachTerminal('w1', false, 'BadTab', 'vscode', 'w1', '--evil-tab');
            await bridge.openOrAttachTerminal('w1:p1', true, 'BadWs', 'vscode', '-evil-ws');
            expect(execFileCalls).to.be.empty;
            expect(createTerminalCalls).to.equal(0);

            // Concurrent calls for the same session serialize cleanly, create a single terminal, and still honor the latest target focus
            await Promise.all([
                bridge.openOrAttachTerminal('w1', false, 'App 1', 'vscode'),
                bridge.openOrAttachTerminal('w2', false, 'App 2', 'vscode')
            ]);
            expect(createTerminalCalls).to.equal(1);
            expect(execFileCalls.some(a => a.includes('focus') && a.includes('w2'))).to.be.true;
        } finally {
            bridge.dispose();
        }
    });

    it('filters stopped sessions in fetchRunningSessions and skips auto-start on sendPromptToHerdr CLI discovery', async () => {
        const origSpawn = cp.spawn;
        let spawnCalls = 0;
        (cp as any).spawn = () => {
            spawnCalls++;
            return { unref: () => {}, on: () => {} } as any;
        };

        let quickPickItems: any[] = [];
        const origShowQuickPick = mockVscode.window.showQuickPick;
        (mockVscode.window as any).showQuickPick = async (items: any[]) => {
            quickPickItems = items;
            return undefined;
        };

        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execFileCalls.push(args);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (args[0] === 'session' && args[1] === 'list') {
                callback?.(null, JSON.stringify({
                    sessions: [
                        { name: 'default', default: true, running: false },
                        { name: 'vscode', default: false, running: true }
                    ]
                }), '');
                return {} as any;
            }
            if (args[0] === '--session' && args[1] === 'vscode' && args[2] === 'workspace' && args[3] === 'list') {
                callback?.(null, JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'repo' }] }), '');
                return {} as any;
            }
            if (args[0] === '--session' && args[1] === 'vscode' && args[2] === 'pane' && args[3] === 'list') {
                callback?.(null, JSON.stringify({ panes: [{ pane_id: 'w1:p1', name: 'main', workspace_id: 'w1', foreground_cwd: '/tmp/repo' }] }), '');
                return {} as any;
            }
            if (args[0] === '--session' && args[1] === 'vscode' && args[2] === 'agent' && args[3] === 'list') {
                callback?.(null, JSON.stringify({ agents: [{ pane_id: 'w1:p1', name: 'claude', status: 'idle', workspace_id: 'w1' }] }), '');
                return {} as any;
            }
            callback?.(new Error('server_not_running'), '', 'error: server_not_running');
            return {} as any;
        };

        const disconnectedSocket = {
            isConnected: false,
            getSnapshot: async () => null
        } as unknown as HerdrSocketClient;

        try {
            const running = await fetchRunningSessions();
            expect(running).to.deep.equal(['vscode']);

            await sendPromptToHerdr({
                activeSidebarSession: 'default',
                socketClient: disconnectedSocket,
                richText: 'Review changes',
                successMsg: 'Sent',
                quickPickTitle: 'Send Prompt'
            });

            expect(execFileCalls.some(a => a[0] === '--session' && a[1] === 'default')).to.be.false;
            expect(spawnCalls).to.equal(0);
            expect(quickPickItems.some(item => item.targetId === 'w1:p1')).to.be.true;
        } finally {
            cp.spawn = origSpawn;
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
        }
    });

    it('tracks herdr-collie.inHerdrTerminal context key cleanly across active terminal changes, trust mode, async races, and manifest menus', async () => {
        const fs = require('fs');
        const path = require('path');
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        expect(pkg.contributes.menus['terminal/context']).to.deep.equal([
            {
                command: 'herdr-collie.sendTerminalOutput',
                when: '!herdr-collie.inHerdrTerminal',
                group: 'herdr@1'
            },
            {
                command: 'herdr-collie.fixLastFailedCommand',
                when: '!herdr-collie.inHerdrTerminal',
                group: 'herdr@2'
            }
        ]);

        expect(isHerdrTerminalName('Herdr')).to.be.true;
        expect(isHerdrTerminalName('Herdr (vscode)', 'vscode')).to.be.true;
        expect(isHerdrTerminalName('Herdr Workspace (vscode): app', 'vscode')).to.be.true;
        expect(isHerdrTerminalName('Herdr Agent: claude')).to.be.true;
        expect(isHerdrTerminalName('zsh')).to.be.false;

        const origActiveDescriptor = Object.getOwnPropertyDescriptor(mockVscode.window, 'activeTerminal');
        const origOnDidChangeActive = (mockVscode.window as any).onDidChangeActiveTerminal;
        const origOnDidStartShell = (mockVscode.window as any).onDidStartTerminalShellExecution;
        const origOnDidEndShell = (mockVscode.window as any).onDidEndTerminalShellExecution;

        let activeTerminal: any = undefined;
        let changeActiveListener: ((t: any) => void) | undefined;
        let closeListener: ((t: any) => void) | undefined;
        let startShellListener: ((e: any) => void) | undefined;
        let endShellListener: ((e: any) => void) | undefined;

        Object.defineProperty(mockVscode.window, 'activeTerminal', {
            configurable: true,
            get: () => activeTerminal
        });
        (mockVscode.window as any).onDidOpenTerminal = () => ({ dispose: () => {} });
        (mockVscode.window as any).onDidCloseTerminal = (cb: (t: any) => void) => {
            closeListener = cb;
            return { dispose: () => {} };
        };
        (mockVscode.window as any).onDidChangeActiveTerminal = (cb: (t: any) => void) => {
            changeActiveListener = cb;
            return { dispose: () => {} };
        };
        (mockVscode.window as any).onDidStartTerminalShellExecution = (cb: (e: any) => void) => {
            startShellListener = cb;
            return { dispose: () => {} };
        };
        (mockVscode.window as any).onDidEndTerminalShellExecution = (cb: (e: any) => void) => {
            endShellListener = cb;
            return { dispose: () => {} };
        };

        let resolveSlowCheck!: (v: boolean) => void;
        let checkCalls = 0;
        const shellSlow: any = { name: 'zsh', exitStatus: undefined };
        const shellPlain: any = { name: 'bash', exitStatus: undefined };
        const herdrByName: any = { name: 'Herdr (vscode)', exitStatus: undefined };

        const bridge = createTerminalBridge(() => {}, {
            ensureServerRunning: async () => true,
            isHerdrRunning: (t) => {
                checkCalls++;
                if (t === shellSlow) {
                    return new Promise<boolean>((resolve) => { resolveSlowCheck = resolve; });
                }
                return Promise.resolve(false);
            }
        });

        const fakeContext: any = { subscriptions: [] };
        const lastInHerdrValue = () => {
            const calls = mockState.executedCommands.filter(
                c => c.command === 'setContext' && c.args[0] === 'herdr-collie.inHerdrTerminal'
            );
            return calls.length > 0 ? calls[calls.length - 1].args[1] : undefined;
        };

        try {
            // Initial activation with known Herdr terminal -> true without process probe
            activeTerminal = herdrByName;
            bridge.registerListeners(fakeContext, () => 'vscode');
            expect(lastInHerdrValue()).to.equal(true);
            expect(checkCalls).to.equal(0);

            // Switch to slow plain terminal, then immediately switch to bash before slow promise resolves
            activeTerminal = shellSlow;
            changeActiveListener?.(shellSlow);
            expect(lastInHerdrValue()).to.equal(false);
            expect(checkCalls).to.equal(1);

            activeTerminal = shellPlain;
            changeActiveListener?.(shellPlain);
            expect(lastInHerdrValue()).to.equal(false);

            // Resolve stale slow check as true -> must be ignored because activeTerminal changed
            resolveSlowCheck(true);
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(lastInHerdrValue()).to.equal(false);

            // Manual `herdr` shell execution on active plain terminal flips true, then resets on end
            startShellListener?.({ terminal: shellPlain, execution: { commandLine: { value: 'herdr --session vscode' } } });
            expect(lastInHerdrValue()).to.equal(true);
            endShellListener?.({ terminal: shellPlain });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(lastInHerdrValue()).to.equal(false);

            // Windows paths, .exe suffix, and quoted paths also flip true; non-herdr commands stay false
            for (const cmd of [
                'herdr.exe --session vscode',
                'HERDR.EXE',
                'C:\\Users\\dev\\bin\\herdr.exe --session vscode',
                '"C:\\Program Files\\herdr\\herdr.exe" --session vscode'
            ]) {
                startShellListener?.({ terminal: shellPlain, execution: { commandLine: { value: cmd } } });
                expect(lastInHerdrValue(), `expected true for "${cmd}"`).to.equal(true);
                endShellListener?.({ terminal: shellPlain });
                await new Promise(resolve => setTimeout(resolve, 10));
                expect(lastInHerdrValue(), `expected false after end for "${cmd}"`).to.equal(false);
            }

            for (const nonHerdrCmd of ['echo C:\\bin\\herdr.exe', 'herdr-collie --version']) {
                startShellListener?.({ terminal: shellPlain, execution: { commandLine: { value: nonHerdrCmd } } });
                expect(lastInHerdrValue(), `expected false for "${nonHerdrCmd}"`).to.equal(false);
            }

            // Restricted Mode must skip process inspection on plain shells
            const beforeUntrustedCalls = checkCalls;
            mockVscode.workspace.isTrusted = false;
            activeTerminal = shellPlain;
            changeActiveListener?.(shellPlain);
            expect(checkCalls).to.equal(beforeUntrustedCalls);
            expect(lastInHerdrValue()).to.equal(false);

            // Closing active terminal resets to next activeTerminal state
            activeTerminal = herdrByName;
            closeListener?.(shellPlain);
            expect(lastInHerdrValue()).to.equal(true);
        } finally {
            bridge.dispose();
            for (const sub of fakeContext.subscriptions) {
                try { sub.dispose?.(); } catch {}
            }
            if (origActiveDescriptor) {
                Object.defineProperty(mockVscode.window, 'activeTerminal', origActiveDescriptor);
            } else {
                delete (mockVscode.window as any).activeTerminal;
            }
            if (origOnDidChangeActive !== undefined) {
                (mockVscode.window as any).onDidChangeActiveTerminal = origOnDidChangeActive;
            } else {
                delete (mockVscode.window as any).onDidChangeActiveTerminal;
            }
            if (origOnDidStartShell !== undefined) {
                (mockVscode.window as any).onDidStartTerminalShellExecution = origOnDidStartShell;
            } else {
                delete (mockVscode.window as any).onDidStartTerminalShellExecution;
            }
            if (origOnDidEndShell !== undefined) {
                (mockVscode.window as any).onDidEndTerminalShellExecution = origOnDidEndShell;
            } else {
                delete (mockVscode.window as any).onDidEndTerminalShellExecution;
            }
        }
    });

    it('extracts "default" from "Herdr" and session name from "Herdr Workspace/Agent (<session>): ..." in restoreTerminalIfNeeded', async function() {
        this.timeout(5000);
        const cases: Array<{ name: string; expectedSession: string; expectedCmd: string }> = [
            { name: 'Herdr', expectedSession: 'default', expectedCmd: 'herdr' },
            { name: 'Herdr Workspace (work): app', expectedSession: 'work', expectedCmd: 'herdr --session work' },
            { name: 'Herdr Agent (ops): claude', expectedSession: 'ops', expectedCmd: 'herdr --session ops' },
            { name: 'Herdr Workspace: app', expectedSession: 'default', expectedCmd: 'herdr' }
        ];

        for (const c of cases) {
            const sentTexts: string[] = [];
            const startedSessions: Array<string | undefined> = [];
            const mockTerminal: any = {
                name: c.name,
                exitStatus: undefined,
                processId: Promise.resolve(undefined),
                sendText: (text: string) => sentTexts.push(text),
                show: () => {},
                dispose: () => {}
            };
            (mockVscode.window as any).terminals = [mockTerminal];

            const bridge = createTerminalBridge(() => {}, {
                ensureServerRunning: async (session) => {
                    startedSessions.push(session);
                    return true;
                },
                isHerdrRunning: async () => false
            });
            try {
                await bridge.restoreTerminalIfNeeded('vscode', mockTerminal);
                await new Promise(resolve => setTimeout(resolve, 650));
                expect(startedSessions, `session for "${c.name}"`).to.deep.equal([c.expectedSession]);
                expect(sentTexts, `command for "${c.name}"`).to.deep.equal([c.expectedCmd]);
            } finally {
                bridge.dispose();
            }
        }
    });

    it('aborts in-flight restoreTerminalIfNeeded when openOrAttachTerminal cancels during async awaits and re-checks before sendText', async () => {
        // 1. Async race: openOrAttachTerminal cancels restore while restoreTerminalIfNeeded is awaiting ensureServerRunning
        const sentTextsRace: string[] = [];
        const raceTerminal: any = {
            name: 'Herdr (vscode)',
            exitStatus: undefined,
            processId: Promise.resolve(undefined),
            sendText: (text: string) => sentTextsRace.push(text),
            show: () => {},
            dispose: () => {}
        };
        (mockVscode.window as any).terminals = [raceTerminal];

        let releaseRestoreServer!: (v: boolean) => void;
        let serverCalls = 0;
        const bridgeRace = createTerminalBridge(() => {}, {
            ensureServerRunning: () => {
                serverCalls++;
                if (serverCalls === 1) {
                    return new Promise<boolean>((resolve) => {
                        releaseRestoreServer = resolve;
                    });
                }
                return Promise.resolve(true);
            },
            isHerdrRunning: async () => false
        });

        try {
            const restorePromise = bridgeRace.restoreTerminalIfNeeded('vscode', raceTerminal);
            // Allow restoreTerminalIfNeeded to advance into await ensureServerRunning
            await new Promise(resolve => setTimeout(resolve, 20));
            // Concurrently user invokes openOrAttachTerminal on the same terminal
            await bridgeRace.openOrAttachTerminal('w1', false, 'App', 'vscode');
            // Now restoreTerminalIfNeeded's ensureServerRunning resolves
            releaseRestoreServer(true);
            await restorePromise;
            await new Promise(resolve => setTimeout(resolve, 700));
            expect(sentTextsRace).to.deep.equal(['herdr --session vscode']);
        } finally {
            bridgeRace.dispose();
        }

        // 2. Re-check isHerdrRunning before sendText after 600ms delay
        const sentTextsRecheck: string[] = [];
        const recheckTerminal: any = {
            name: 'Herdr (vscode)',
            exitStatus: undefined,
            processId: Promise.resolve(undefined),
            sendText: (text: string) => sentTextsRecheck.push(text),
            show: () => {},
            dispose: () => {}
        };
        (mockVscode.window as any).terminals = [recheckTerminal];

        let herdrRunning = false;
        const bridgeRecheck = createTerminalBridge(() => {}, {
            ensureServerRunning: async () => true,
            isHerdrRunning: async () => herdrRunning
        });
        try {
            await bridgeRecheck.restoreTerminalIfNeeded('vscode', recheckTerminal);
            // Simulate Herdr starting before the 600ms shell delay completes
            herdrRunning = true;
            await new Promise(resolve => setTimeout(resolve, 700));
            expect(sentTextsRecheck).to.be.empty;
        } finally {
            bridgeRecheck.dispose();
        }
    });

    it('reuses a live Herdr terminal even when an exited terminal with the same name precedes it', async () => {
        let deadDisposed = false;
        let liveShown = false;
        let createdCount = 0;

        const deadTerminal: any = {
            name: 'Herdr (vscode)',
            exitStatus: { code: 0 },
            processId: Promise.resolve(undefined),
            sendText: () => {},
            show: () => {},
            dispose: () => { deadDisposed = true; }
        };
        const liveTerminal: any = {
            name: 'Herdr (vscode)',
            exitStatus: undefined,
            processId: Promise.resolve(undefined),
            sendText: () => {},
            show: () => { liveShown = true; },
            dispose: () => {}
        };

        (mockVscode.window as any).terminals = [deadTerminal, liveTerminal];
        const origCreateTerminal = (mockVscode.window as any).createTerminal;
        (mockVscode.window as any).createTerminal = ((...args: any[]) => {
            createdCount++;
            return origCreateTerminal?.apply(mockVscode.window, args as any);
        }) as any;

        const bridge = createTerminalBridge(() => {}, {
            ensureServerRunning: async () => true,
            isHerdrRunning: async () => true
        });
        try {
            const ok = await bridge.openOrAttachTerminal('ws-1', false, 'my-ws', 'vscode', 'ws-1');
            expect(ok).to.be.true;
            expect(deadDisposed).to.be.true;
            expect(liveShown).to.be.true;
            expect(createdCount).to.equal(0);
        } finally {
            (mockVscode.window as any).createTerminal = origCreateTerminal;
            bridge.dispose();
        }
    });

    it('places -- before target in sendPromptToHerdr for leading-hyphen payloads across agent prompt, fallback, and stageOnly', async () => {
        mockState.configurations.set('herdr-collie.sessionName', 'vscode');
        const diffPayload = '--- a/src/app.ts\n+++ b/src/app.ts';

        const fakeSocket = {
            isConnected: true,
            getSnapshot: async () => ({
                workspaces: [{ workspace_id: 'w1', label: 'herdr-collie', cwd: '/repo/herdr-collie' }],
                panes: [{ pane_id: 'w1:p1', name: 'claude', workspace_id: 'w1', foreground_cwd: '/repo/herdr-collie', command: 'claude' }],
                agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'idle', workspace_id: 'w1' }]
            })
        } as unknown as HerdrSocketClient;

        // 1. agent prompt fails with agent_not_found -> falls back to pane send-text + pane send-keys enter, all with --
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execFileCalls.push([...args]);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (args.includes('agent') && args.includes('prompt')) {
                callback?.(new Error('Command failed'), '', 'agent_not_found');
                return {} as any;
            }
            callback?.(null, '{}', '');
            return {} as any;
        };

        const fallbackOk = await sendPromptToHerdr({
            activeSidebarSession: 'vscode',
            socketClient: fakeSocket,
            richText: diffPayload,
            successMsg: 'Sent!',
            quickPickTitle: 'Send Prompt'
        });
        expect(fallbackOk).to.be.true;
        expect(execFileCalls).to.deep.include(['--session', 'vscode', 'agent', 'prompt', '--', 'w1:p1', diffPayload]);
        expect(execFileCalls).to.deep.include(['--session', 'vscode', 'pane', 'send-text', '--', 'w1:p1', diffPayload]);
        expect(execFileCalls).to.deep.include(['--session', 'vscode', 'pane', 'send-keys', '--', 'w1:p1', 'enter']);

        // 1b. returns false when fallback pane send-keys fails
        execFileCalls = [];
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execFileCalls.push([...args]);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (args.includes('agent') && args.includes('prompt')) {
                callback?.(new Error('agent_not_found'), '', 'agent_not_found');
                return {} as any;
            }
            if (args.includes('pane') && args.includes('send-keys')) {
                callback?.(new Error('send-keys failed'), '', 'send-keys failed');
                return {} as any;
            }
            callback?.(null, '{}', '');
            return {} as any;
        };
        const failedKeyOk = await sendPromptToHerdr({
            activeSidebarSession: 'vscode',
            socketClient: fakeSocket,
            richText: diffPayload,
            successMsg: 'Sent!',
            quickPickTitle: 'Send Prompt'
        });
        expect(failedKeyOk).to.be.false;

        // 2. stageOnly: true sends via pane send-text with -- (and does not send enter)
        execFileCalls = [];
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execFileCalls.push([...args]);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(null, '{}', '');
            return {} as any;
        };
        const stageOk = await sendPromptToHerdr({
            activeSidebarSession: 'vscode',
            socketClient: fakeSocket,
            richText: diffPayload,
            successMsg: 'Staged!',
            quickPickTitle: 'Stage Prompt',
            options: { stageOnly: true }
        });
        expect(stageOk).to.be.true;
        expect(execFileCalls).to.deep.include(['--session', 'vscode', 'pane', 'send-text', '--', 'w1:p1', diffPayload]);
        expect(execFileCalls.some(a => a.includes('send-keys'))).to.be.false;
    });

    it('ranks exact preferredCwd above nested .worktrees, matches ancestor agent for subdirectory preferredCwd, and normalizes symlinks in sendPromptToHerdr', async () => {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-bridge-cwd-'));
        const repoDir = path.join(tempRoot, 'repo');
        const wtDir = path.join(repoDir, '.worktrees', 'feat-x');
        const subDir = path.join(repoDir, 'packages', 'app');
        const otherDir = path.join(tempRoot, 'other');
        const symlinkRepo = path.join(tempRoot, 'repo-link');
        fs.mkdirSync(wtDir, { recursive: true });
        fs.mkdirSync(subDir, { recursive: true });
        fs.mkdirSync(otherDir, { recursive: true });
        fs.symlinkSync(repoDir, symlinkRepo, process.platform === 'win32' ? 'junction' : undefined);

        const origShowQuickPick = mockVscode.window.showQuickPick;
        let capturedItems: any[] = [];
        (mockVscode.window as any).showQuickPick = async (items: any[]) => {
            capturedItems = items;
            return undefined;
        };

        const fakeSocket = {
            isConnected: true,
            getSnapshot: async () => ({
                workspaces: [
                    { workspace_id: 'w-wt', label: 'feat-x', cwd: wtDir },
                    { workspace_id: 'w-other', label: 'other', cwd: otherDir },
                    { workspace_id: 'w-main', label: 'main', cwd: repoDir }
                ],
                panes: [
                    { pane_id: 'w-wt:p1', name: 'wt-agent', workspace_id: 'w-wt', foreground_cwd: wtDir, command: 'claude' },
                    { pane_id: 'w-other:p1', name: 'other-agent', workspace_id: 'w-other', foreground_cwd: otherDir, command: 'claude' },
                    { pane_id: 'w-main:p1', name: 'main-agent', workspace_id: 'w-main', foreground_cwd: repoDir, command: 'claude' }
                ],
                agents: [
                    { pane_id: 'w-wt:p1', name: 'wt-agent', agent_status: 'idle', workspace_id: 'w-wt' },
                    { pane_id: 'w-other:p1', name: 'other-agent', agent_status: 'idle', workspace_id: 'w-other' },
                    { pane_id: 'w-main:p1', name: 'main-agent', agent_status: 'idle', workspace_id: 'w-main' }
                ]
            })
        } as unknown as HerdrSocketClient;

        try {
            // 1. Exact preferredCwd (/repo) must rank above nested worktree (/repo/.worktrees/feat-x)
            await sendPromptToHerdr({
                activeSidebarSession: 'vscode',
                socketClient: fakeSocket,
                richText: 'Check main',
                successMsg: 'Sent',
                quickPickTitle: 'Send',
                options: { preferredCwd: repoDir }
            });
            const agentIdsExact = capturedItems.filter(i => i.isAgent).map(i => i.targetId);
            expect(agentIdsExact[0]).to.equal('w-main:p1');
            expect(agentIdsExact[1]).to.equal('w-wt:p1');

            // 2. Subdirectory preferredCwd (/repo/packages/app) must match ancestor agent (/repo) above unrelated (/other)
            await sendPromptToHerdr({
                activeSidebarSession: 'vscode',
                socketClient: fakeSocket,
                richText: 'Fix subpackage',
                successMsg: 'Sent',
                quickPickTitle: 'Send',
                options: { preferredCwd: subDir }
            });
            const agentItemsSub = capturedItems.filter(i => i.isAgent);
            expect(agentItemsSub[0].targetId).to.equal('w-main:p1');
            expect(agentItemsSub[0].description).to.include('Target Worktree');

            // 3. Symlinked preferredCwd must normalize via safeRealPath and rank exact match first
            await sendPromptToHerdr({
                activeSidebarSession: 'vscode',
                socketClient: fakeSocket,
                richText: 'Check symlink',
                successMsg: 'Sent',
                quickPickTitle: 'Send',
                options: { preferredCwd: symlinkRepo }
            });
            const agentIdsSymlink = capturedItems.filter(i => i.isAgent).map(i => i.targetId);
            expect(agentIdsSymlink[0]).to.equal('w-main:p1');
        } finally {
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
            fs.rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('aborts openOrAttachTerminal cleanly when disposed during async focus, checkHerdrRunning, or ensureServerRunning', async () => {
        // 1. Disposed while awaiting ensureServerRunning in new-terminal branch
        let createdCount = 0;
        let attachedCount = 0;
        let releaseServer!: (v: boolean) => void;
        (mockVscode.window as any).terminals = [];
        (mockVscode.window as any).createTerminal = () => {
            createdCount++;
            return {
                name: 'Herdr (vscode)',
                exitStatus: undefined,
                processId: Promise.resolve(undefined),
                sendText: () => {},
                show: () => {},
                dispose: () => {}
            };
        };

        const bridgeNew = createTerminalBridge(
            () => { attachedCount++; },
            { ensureServerRunning: () => new Promise<boolean>((resolve) => { releaseServer = resolve; }) }
        );
        const newPromise = bridgeNew.openOrAttachTerminal('', false, 'vscode', 'vscode');
        await new Promise(resolve => setTimeout(resolve, 10));
        bridgeNew.dispose();
        releaseServer(true);
        const newResult = await newPromise;
        expect(newResult).to.be.false;
        expect(createdCount).to.equal(0);
        expect(attachedCount).to.equal(0);

        // 2. Disposed while awaiting checkHerdrRunning in existing-terminal branch
        let showCalls = 0;
        let sentCalls = 0;
        let releaseCheck!: (v: boolean) => void;
        const existingTerminal: any = {
            name: 'Herdr (vscode)',
            exitStatus: undefined,
            processId: Promise.resolve(undefined),
            sendText: () => { sentCalls++; },
            show: () => { showCalls++; },
            dispose: () => {}
        };
        (mockVscode.window as any).terminals = [existingTerminal];

        const bridgeExisting = createTerminalBridge(
            () => { attachedCount++; },
            {
                ensureServerRunning: async () => true,
                isHerdrRunning: () => new Promise<boolean>((resolve) => { releaseCheck = resolve; })
            }
        );
        const existingPromise = bridgeExisting.openOrAttachTerminal('', false, 'vscode', 'vscode');
        await new Promise(resolve => setTimeout(resolve, 10));
        bridgeExisting.dispose();
        releaseCheck(true);
        const existingResult = await existingPromise;
        expect(existingResult).to.be.false;
        expect(showCalls).to.equal(0);
        expect(sentCalls).to.equal(0);
        expect(attachedCount).to.equal(0);

        // 3. Disposed while awaiting execHerdr focus call
        let releaseFocus!: () => void;
        let serverCalledAfterFocus = 0;
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execFileCalls.push(args);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            releaseFocus = () => callback?.(null, '', '');
            return {} as any;
        };
        (mockVscode.window as any).terminals = [];
        const bridgeFocus = createTerminalBridge(
            () => { attachedCount++; },
            {
                ensureServerRunning: async () => {
                    serverCalledAfterFocus++;
                    return true;
                }
            }
        );
        const focusPromise = bridgeFocus.openOrAttachTerminal('w1:p1', true, 'claude', 'vscode', 'w1');
        await new Promise(resolve => setTimeout(resolve, 10));
        bridgeFocus.dispose();
        releaseFocus();
        const focusResult = await focusPromise;
        expect(focusResult).to.be.false;
        expect(serverCalledAfterFocus).to.equal(0);
        expect(createdCount).to.equal(0);
        expect(attachedCount).to.equal(0);
    });
});
