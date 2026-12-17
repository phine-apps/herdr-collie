/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import cp = require('child_process');
import { mockState, mockVscode, resetMockState } from '../helpers/mockVscode';
import { activate, recordNonProgrammaticCollieAttach } from '../../extension';
import { setOriginalConfigPathForTesting } from '../../configManager';
import { FocusHistory, FocusHistoryCoordinator } from '../../focusHistory';

describe('Extension Lifecycle & Wiring Unit Tests', () => {
    let tempStorageDir: string;
    let tempConfigDir: string;
    let origConfigPathEnv: string | undefined;
    let origExecFile: any;
    let origSpawn: any;
    let origEnsureSessionServerRunning: any;
    let origIsCommandAvailable: any;
    let origSocketConnect: any;
    let origCommandsRegister: any;
    let origWindowExtras: Record<string, any>;
    let origWorkspaceExtras: Record<string, any>;
    let registeredCommands: Map<string, (...args: any[]) => any>;
    let createdTreeViews: Map<string, any>;
    let execFileCalls: Array<{ file: string; args: string[] }>;
    let spawnCount: number;
    let fakeContext: any;

    beforeEach(() => {
        resetMockState();
        tempStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-lifecycle-storage-'));
        tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-lifecycle-config-'));
        origConfigPathEnv = process.env['HERDR_CONFIG_PATH'];
        delete process.env['HERDR_CONFIG_PATH'];

        const originalConfigFile = path.join(tempConfigDir, 'config.toml');
        fs.writeFileSync(originalConfigFile, '[ui]\naccent = "cyan"\n', 'utf8');
        setOriginalConfigPathForTesting(originalConfigFile);

        execFileCalls = [];
        spawnCount = 0;
        origExecFile = cp.execFile;
        origSpawn = cp.spawn;
        const executors = require('../../executors');
        const { HerdrSocketClient } = require('../../socketClient');
        origEnsureSessionServerRunning = executors.ensureSessionServerRunning;
        origIsCommandAvailable = executors.isCommandAvailable;
        origSocketConnect = HerdrSocketClient.prototype.connect;

        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execFileCalls.push({ file, args: Array.isArray(args) ? [...args] : [] });
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(null, '[]', '');
            return {} as any;
        };
        (cp as any).spawn = () => {
            spawnCount++;
            return { unref: () => {}, on: () => {} } as any;
        };

        registeredCommands = new Map();
        origCommandsRegister = (mockVscode.commands as any).registerCommand;
        (mockVscode.commands as any).registerCommand = (commandId: string, handler: (...args: any[]) => any) => {
            registeredCommands.set(commandId, handler);
            return { dispose: () => { registeredCommands.delete(commandId); } };
        };

        createdTreeViews = new Map();
        origWindowExtras = {
            terminals: Object.getOwnPropertyDescriptor(mockVscode.window, 'terminals'),
            createTreeView: mockVscode.window.createTreeView,
            onDidOpenTerminal: (mockVscode.window as any).onDidOpenTerminal,
            onDidCloseTerminal: (mockVscode.window as any).onDidCloseTerminal,
            onDidChangeActiveTerminal: (mockVscode.window as any).onDidChangeActiveTerminal,
            onDidChangeWindowState: (mockVscode.window as any).onDidChangeWindowState,
            setStatusBarMessage: (mockVscode.window as any).setStatusBarMessage
        };
        Object.defineProperty(mockVscode.window, 'terminals', { configurable: true, get: () => [] });
        (mockVscode.window as any).createTreeView = (viewId: string, options: any) => {
            const tv = origWindowExtras.createTreeView(viewId, options);
            createdTreeViews.set(viewId, tv);
            return tv;
        };
        (mockVscode.window as any).onDidOpenTerminal = () => ({ dispose: () => {} });
        (mockVscode.window as any).onDidCloseTerminal = () => ({ dispose: () => {} });
        (mockVscode.window as any).onDidChangeActiveTerminal = () => ({ dispose: () => {} });
        (mockVscode.window as any).onDidChangeWindowState = () => ({ dispose: () => {} });
        (mockVscode.window as any).setStatusBarMessage = () => ({ dispose: () => {} });

        origWorkspaceExtras = {
            onDidSaveTextDocument: (mockVscode.workspace as any).onDidSaveTextDocument
        };
        (mockVscode.workspace as any).onDidSaveTextDocument = () => ({ dispose: () => {} });

        const envMap = new Map<string, string>();
        fakeContext = {
            extensionUri: mockVscode.Uri.file(tempStorageDir),
            globalStorageUri: { fsPath: tempStorageDir },
            environmentVariableCollection: {
                replace: (k: string, v: string) => envMap.set(k, v),
                delete: (k: string) => envMap.delete(k),
                clear: () => envMap.clear(),
                get: (k: string) => envMap.get(k)
            },
            subscriptions: [],
            _envMap: envMap
        };
    });

    afterEach(() => {
        if (fakeContext?.subscriptions) {
            for (const sub of fakeContext.subscriptions) {
                try { sub.dispose?.(); } catch {}
            }
        }
        setOriginalConfigPathForTesting(null);
        (cp as any).execFile = origExecFile;
        (cp as any).spawn = origSpawn;
        const executors = require('../../executors');
        const { HerdrSocketClient } = require('../../socketClient');
        executors.ensureSessionServerRunning = origEnsureSessionServerRunning;
        executors.isCommandAvailable = origIsCommandAvailable;
        HerdrSocketClient.prototype.connect = origSocketConnect;
        (mockVscode.commands as any).registerCommand = origCommandsRegister;
        if (origWindowExtras.terminals) {
            Object.defineProperty(mockVscode.window, 'terminals', origWindowExtras.terminals);
        } else {
            delete (mockVscode.window as any).terminals;
        }
        (mockVscode.window as any).createTreeView = origWindowExtras.createTreeView;
        for (const key of ['onDidOpenTerminal', 'onDidCloseTerminal', 'onDidChangeActiveTerminal', 'onDidChangeWindowState', 'setStatusBarMessage']) {
            if (origWindowExtras[key] !== undefined) {
                (mockVscode.window as any)[key] = origWindowExtras[key];
            } else {
                delete (mockVscode.window as any)[key];
            }
        }
        if (origWorkspaceExtras.onDidSaveTextDocument !== undefined) {
            (mockVscode.workspace as any).onDidSaveTextDocument = origWorkspaceExtras.onDidSaveTextDocument;
        } else {
            delete (mockVscode.workspace as any).onDidSaveTextDocument;
        }
        delete (mockVscode.workspace as any).workspaceFolders;
        if (origConfigPathEnv !== undefined) {
            process.env['HERDR_CONFIG_PATH'] = origConfigPathEnv;
        } else {
            delete process.env['HERDR_CONFIG_PATH'];
        }
        try {
            fs.rmSync(tempStorageDir, { recursive: true, force: true });
            fs.rmSync(tempConfigDir, { recursive: true, force: true });
        } catch {}
    });

    it('registers every command declared in package.json contributes.commands at runtime during activate()', () => {
        mockVscode.workspace.isTrusted = false;
        activate(fakeContext);

        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const declaredCommands: string[] = (pkg.contributes?.commands || []).map((c: any) => c.command);

        const missingRuntime = declaredCommands.filter(cmd => !registeredCommands.has(cmd));
        expect(
            missingRuntime,
            `Commands declared in package.json but not registered at runtime: ${missingRuntime.join(', ')}`
        ).to.be.empty;
    });

    it('updates Agents and Review Changes TreeView descriptions when configuration changes', () => {
        mockVscode.workspace.isTrusted = false;
        mockState.configurations.set('herdr-collie.agentSortOrder', 'grouped');
        mockState.configurations.set('herdr-collie.reviewChanges.viewMode', 'tree');

        activate(fakeContext);

        const agentView = createdTreeViews.get('herdr-collie.agents');
        const reviewView = createdTreeViews.get('herdr-collie.reviewChanges');
        expect(agentView?.description).to.equal('Grouped');
        expect(reviewView?.description).to.equal('Tree');

        mockState.configurations.set('herdr-collie.agentSortOrder', 'priority');
        mockState.configurations.set('herdr-collie.reviewChanges.viewMode', 'flat');
        for (const listener of [...mockState.configurationChangeListeners]) {
            listener({
                affectsConfiguration: (section: string) =>
                    section === 'herdr-collie.agentSortOrder' || section === 'herdr-collie.reviewChanges.viewMode'
            });
        }

        expect(agentView?.description).to.equal('Priority');
        expect(reviewView?.description).to.equal('Flat');
    });

    it('ignores herdr-collie.sessionName configuration changes while workspace is untrusted', async () => {
        mockVscode.workspace.isTrusted = false;
        mockState.configurations.set('herdr-collie.autoStartServer', true);
        mockState.configurations.set('herdr-collie.sessionName', 'initial-session');

        activate(fakeContext);
        await new Promise(resolve => setTimeout(resolve, 30));

        mockState.configurations.set('herdr-collie.sessionName', 'next-session');
        for (const listener of [...mockState.configurationChangeListeners]) {
            await listener({ affectsConfiguration: (s: string) => s === 'herdr-collie.sessionName' });
        }
        await new Promise(resolve => setTimeout(resolve, 30));

        expect(spawnCount).to.equal(0);
        expect(execFileCalls).to.be.empty;
        expect(fakeContext._envMap.has('HERDR_CONFIG_PATH')).to.be.false;
    });

    it('starts session server and binds workspace only after Workspace Trust is granted when autoStartServer is true', async () => {
        mockVscode.workspace.isTrusted = false;
        mockState.configurations.set('herdr-collie.autoStartServer', true);
        mockState.configurations.set('herdr-collie.sessionName', 'trusted-session');
        mockState.configurations.set('herdr-collie.hideHerdrSidebar', true);
        (mockVscode.workspace as any).workspaceFolders = [
            { uri: mockVscode.Uri.file(tempStorageDir), name: 'demo-app', index: 0 }
        ];

        const executors = require('../../executors');
        const origEnsureServer = executors.ensureSessionServerRunning;
        const origIsCmdAvail = executors.isCommandAvailable;
        const startedSessions: string[] = [];
        executors.ensureSessionServerRunning = async (sessionName?: string) => {
            startedSessions.push(sessionName || '');
            return true;
        };
        executors.isCommandAvailable = async () => true;

        try {
            activate(fakeContext);
            await new Promise(resolve => setTimeout(resolve, 40));

            expect(startedSessions).to.be.empty;
            expect(execFileCalls).to.be.empty;

            // Grant Workspace Trust
            mockVscode.workspace.isTrusted = true;
            for (const listener of [...mockState.grantWorkspaceTrustListeners]) {
                listener();
            }

            for (let i = 0; i < 40 && !execFileCalls.some(c => c.args.includes('workspace') && c.args.includes('create')); i++) {
                await new Promise(resolve => setTimeout(resolve, 25));
            }

            expect(startedSessions).to.include('trusted-session');
            expect(fakeContext._envMap.get('HERDR_CONFIG_PATH')).to.equal(
                path.join(tempStorageDir, 'herdr_config_embedded.toml')
            );
            const createCall = execFileCalls.find(c =>
                c.args.includes('--session') &&
                c.args.includes('trusted-session') &&
                c.args.includes('workspace') &&
                c.args.includes('create')
            );
            expect(createCall, 'Expected auto-bind workspace create call after trust grant').to.exist;
        } finally {
            executors.ensureSessionServerRunning = origEnsureServer;
            executors.isCommandAvailable = origIsCmdAvail;
        }
    });

    describe('recordNonProgrammaticCollieAttach', () => {
        it('cancels pending coordinator debounce, records attach, and notifies active session callback', () => {
            const history = new FocusHistory();
            const coordinator = new FocusHistoryCoordinator(history);
            let cancelledSession: string | undefined;
            const origCancel = coordinator.cancelPending.bind(coordinator);
            coordinator.cancelPending = (session?: string) => {
                cancelledSession = session;
                origCancel(session);
            };

            let activeNotified = 0;
            const recorded = recordNonProgrammaticCollieAttach({
                focusHistory: history,
                focusHistoryCoordinator: coordinator,
                target: 'pane-1',
                isAgent: true,
                displayLabel: 'claude',
                targetSession: 'vscode',
                activeSidebarSession: 'vscode',
                targetWorkspaceId: 'ws-1',
                onRecordedActiveSession: () => { activeNotified++; }
            });

            expect(recorded).to.be.true;
            expect(cancelledSession).to.equal('vscode');
            expect(activeNotified).to.equal(1);
            const entries = history.getEntries('vscode');
            const summary = history.getSummary('vscode');
            expect(entries[summary.cursor]?.target).to.equal('pane-1');

            coordinator.dispose();
        });

        it('skips recording when target is empty or programmatic navigation is in progress', () => {
            const history = new FocusHistory();
            const coordinator = new FocusHistoryCoordinator(history);

            expect(recordNonProgrammaticCollieAttach({
                focusHistory: history,
                focusHistoryCoordinator: coordinator,
                target: '',
                isAgent: false,
                displayLabel: '',
                targetSession: 'vscode',
                activeSidebarSession: 'vscode'
            })).to.be.false;

            history.beginProgrammaticNavigation('vscode', 'ws-2');
            try {
                expect(recordNonProgrammaticCollieAttach({
                    focusHistory: history,
                    focusHistoryCoordinator: coordinator,
                    target: 'ws-2',
                    isAgent: false,
                    displayLabel: 'ws-2',
                    targetSession: 'vscode',
                    activeSidebarSession: 'vscode'
                })).to.be.false;
            } finally {
                history.endProgrammaticNavigation('vscode');
                coordinator.dispose();
            }
        });
    });

    it('aborts startup autoBindWorkspaceIfTrusted when extension is disposed while session startup is in flight', async () => {
        mockVscode.workspace.isTrusted = true;
        mockState.configurations.set('herdr-collie.autoStartServer', true);
        mockState.configurations.set('herdr-collie.sessionName', 'dispose-test');
        (mockVscode.workspace as any).workspaceFolders = [
            { uri: mockVscode.Uri.file(tempStorageDir), name: 'demo-app', index: 0 }
        ];

        const executors = require('../../executors');
        const origEnsureServer = executors.ensureSessionServerRunning;
        const origIsCmdAvail = executors.isCommandAvailable;
        let releaseServer!: (ok: boolean) => void;
        let markServerStartedEntered!: () => void;
        const serverStartedEntered = new Promise<void>(resolve => { markServerStartedEntered = resolve; });
        executors.ensureSessionServerRunning = () => new Promise<boolean>(resolve => {
            releaseServer = resolve;
            markServerStartedEntered();
        });
        executors.isCommandAvailable = async () => true;

        try {
            activate(fakeContext);
            await serverStartedEntered;

            // Dispose extension subscriptions before server startup finishes
            for (const sub of fakeContext.subscriptions) {
                try { sub.dispose?.(); } catch {}
            }
            fakeContext.subscriptions = [];

            releaseServer(true);
            await new Promise(resolve => setTimeout(resolve, 50));

            const autoBindCalls = execFileCalls.filter(c =>
                c.args.includes('workspace') && (c.args.includes('create') || c.args.includes('focus') || c.args.includes('list'))
            );
            expect(autoBindCalls).to.be.empty;
        } finally {
            executors.ensureSessionServerRunning = origEnsureServer;
            executors.isCommandAvailable = origIsCmdAvail;
        }
    });

    it('aborts in-flight session switch without connecting a new socket when disposed mid-switch', async () => {
        mockVscode.workspace.isTrusted = true;
        mockState.configurations.set('herdr-collie.autoStartServer', false);
        mockState.configurations.set('herdr-collie.sessionName', 'initial-session');

        const executors = require('../../executors');
        const { HerdrSocketClient } = require('../../socketClient');
        const origEnsureServer = executors.ensureSessionServerRunning;
        const origConnect = HerdrSocketClient.prototype.connect;
        let releaseServer!: (ok: boolean) => void;
        let markServerStartedEntered!: () => void;
        const serverStartedEntered = new Promise<void>(resolve => { markServerStartedEntered = resolve; });
        const connectedSessions: string[] = [];

        executors.ensureSessionServerRunning = (sessionName?: string) => new Promise<boolean>(resolve => {
            if (sessionName === 'switched-after-dispose') {
                releaseServer = resolve;
                markServerStartedEntered();
            } else {
                resolve(true);
            }
        });
        HerdrSocketClient.prototype.connect = function (this: any) {
            connectedSessions.push(this.sessionName);
        };

        try {
            activate(fakeContext);
            connectedSessions.length = 0;

            mockState.configurations.set('herdr-collie.sessionName', 'switched-after-dispose');
            const configPromises = [...mockState.configurationChangeListeners].map(listener =>
                listener({ affectsConfiguration: (s: string) => s === 'herdr-collie.sessionName' })
            );
            await serverStartedEntered;

            for (const sub of fakeContext.subscriptions) {
                try { sub.dispose?.(); } catch {}
            }
            fakeContext.subscriptions = [];

            releaseServer(true);
            await Promise.all(configPromises);
            await new Promise(resolve => setTimeout(resolve, 20));

            expect(connectedSessions).to.not.include('switched-after-dispose');
        } finally {
            executors.ensureSessionServerRunning = origEnsureServer;
            HerdrSocketClient.prototype.connect = origConnect;
        }
    });

    it('preserves fresh (maxAgeMs=0) refresh intent when connect and event coalesce within the debounce window', async () => {
        mockVscode.workspace.isTrusted = true;
        mockState.configurations.set('herdr-collie.autoStartServer', true);
        mockState.configurations.set('herdr-collie.sessionName', 'coalesce-session');

        const executors = require('../../executors');
        const { HerdrSocketClient } = require('../../socketClient');
        const { HerdrWorkspaceProvider } = require('../../sidebarProviders');
        const origEnsureServer = executors.ensureSessionServerRunning;
        const origConnect = HerdrSocketClient.prototype.connect;
        const origWsRefresh = HerdrWorkspaceProvider.prototype.refresh;

        let capturedClient: any;
        const refreshMaxAges: Array<number | undefined> = [];

        executors.ensureSessionServerRunning = async () => true;
        HerdrSocketClient.prototype.connect = function (this: any) {
            capturedClient = this;
            Object.defineProperty(this, 'isConnected', { configurable: true, get: () => true });
        };
        HerdrWorkspaceProvider.prototype.refresh = function (opts?: { maxAgeMs?: number }) {
            refreshMaxAges.push(opts?.maxAgeMs);
        };

        try {
            activate(fakeContext);
            expect(capturedClient).to.exist;

            // Case 1: fresh connect (maxAgeMs=0) followed by cached event (maxAgeMs=150) within debounce window
            refreshMaxAges.length = 0;
            capturedClient.emit('connect');
            capturedClient.emit('event', { type: 'pane_updated' });
            await new Promise(resolve => setTimeout(resolve, 180));
            expect(refreshMaxAges).to.deep.equal([0, 0]);

            // Case 2: cached event (maxAgeMs=150) followed by fresh connect (maxAgeMs=0) within debounce window
            refreshMaxAges.length = 0;
            capturedClient.emit('event', { type: 'pane_updated' });
            capturedClient.emit('connect');
            await new Promise(resolve => setTimeout(resolve, 180));
            expect(refreshMaxAges).to.deep.equal([0, 0]);

            // Case 3: cached event alone preserves maxAgeMs=150
            refreshMaxAges.length = 0;
            capturedClient.emit('event', { type: 'pane_updated' });
            await new Promise(resolve => setTimeout(resolve, 180));
            expect(refreshMaxAges).to.deep.equal([150, 150]);
        } finally {
            executors.ensureSessionServerRunning = origEnsureServer;
            HerdrSocketClient.prototype.connect = origConnect;
            HerdrWorkspaceProvider.prototype.refresh = origWsRefresh;
        }
    });
});
