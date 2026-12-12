/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import cp = require('child_process');
import { resetMockState, mockVscode, mockState } from '../helpers/mockVscode';
import {
    isHerdrRunningInTerminal,
    captureTerminalOutputWithClipboard,
    computeGitRelativePath,
    resolveGitContextForUri
} from '../../extension';

describe('Terminal Recovery & Health Unit Tests', () => {
    let originalExecFile: any;
    let mockStdout = '';
    let mockError: any = null;

    beforeEach(() => {
        originalExecFile = cp.execFile;
        mockStdout = '';
        mockError = null;
        (cp as any).execFile = (file: string, args: string[], optionsOrCallback?: any, callback?: any) => {
            let cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
            if (cb) {
                cb(mockError, mockStdout, '');
            }
            return {} as any;
        };
    });

    afterEach(() => {
        (cp as any).execFile = originalExecFile;
    });

    describe('isHerdrRunningInTerminal', () => {
        let origPlatformDesc: PropertyDescriptor | undefined;

        beforeEach(() => {
            origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
            Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
        });

        afterEach(() => {
            if (origPlatformDesc) {
                Object.defineProperty(process, 'platform', origPlatformDesc);
            }
        });

        it('returns false when terminal has exited (exitStatus is defined)', async () => {
            const mockTerminal: any = {
                name: 'Herdr (vscode)',
                exitStatus: { code: 0 },
                processId: Promise.resolve(100)
            };
            const result = await isHerdrRunningInTerminal(mockTerminal);
            expect(result).to.be.false;
        });

        it('returns false when terminal processId is undefined or 0', async () => {
            const mockTerminal: any = {
                name: 'Herdr (vscode)',
                exitStatus: undefined,
                processId: Promise.resolve(undefined)
            };
            const result = await isHerdrRunningInTerminal(mockTerminal);
            expect(result).to.be.false;
        });

        it('returns false when terminal processId rejects', async () => {
            const mockTerminal: any = {
                name: 'Herdr (vscode)',
                exitStatus: undefined,
                processId: Promise.reject(new Error('Process unavailable'))
            };
            const result = await isHerdrRunningInTerminal(mockTerminal);
            expect(result).to.be.false;
        });

        it('returns true when child process is herdr', async () => {
            mockStdout = [
                'PPID   PID COMM',
                '   1   100 /bin/zsh',
                ' 100   101 herdr'
            ].join('\n');

            const mockTerminal: any = {
                name: 'Herdr (vscode)',
                exitStatus: undefined,
                processId: Promise.resolve(100)
            };
            const result = await isHerdrRunningInTerminal(mockTerminal);
            expect(result).to.be.true;
        });

        it('returns false when child process is an idle shell or other tool', async () => {
            mockStdout = [
                'PPID   PID COMM',
                '   1   100 /bin/zsh',
                ' 100   101 /bin/bash'
            ].join('\n');

            const mockTerminal: any = {
                name: 'Herdr (vscode)',
                exitStatus: undefined,
                processId: Promise.resolve(100)
            };
            const result = await isHerdrRunningInTerminal(mockTerminal);
            expect(result).to.be.false;
        });
    });

    describe('captureTerminalOutputWithClipboard', () => {
        it('returns selected text even when selection matches original clipboard content without falling back to selectAll', async () => {
            let clipboardValue = 'Build failed at line 42';
            const executedCommands: string[] = [];
            const mockClipboard = {
                readText: async () => clipboardValue,
                writeText: async (v: string) => { clipboardValue = v; }
            };

            const result = await captureTerminalOutputWithClipboard(mockClipboard, async (cmd: string) => {
                executedCommands.push(cmd);
                if (cmd === 'workbench.action.terminal.copySelection') {
                    // Simulate terminal selection copying the exact same string as original clipboard
                    clipboardValue = 'Build failed at line 42';
                }
            });

            expect(result).to.equal('Build failed at line 42');
            expect(executedCommands).to.deep.equal(['workbench.action.terminal.copySelection']);
            expect(clipboardValue).to.equal('Build failed at line 42');
        });

        it('falls back to selectAll when no terminal selection is present and restores clipboard', async () => {
            let clipboardValue = 'prior clipboard';
            const executedCommands: string[] = [];
            let hasTerminalSelection = false;
            const mockClipboard = {
                readText: async () => clipboardValue,
                writeText: async (v: string) => { clipboardValue = v; }
            };

            const result = await captureTerminalOutputWithClipboard(mockClipboard, async (cmd: string) => {
                executedCommands.push(cmd);
                if (cmd === 'workbench.action.terminal.selectAll') {
                    hasTerminalSelection = true;
                } else if (cmd === 'workbench.action.terminal.copySelection' && hasTerminalSelection) {
                    clipboardValue = 'full terminal buffer output';
                } else if (cmd === 'workbench.action.terminal.clearSelection') {
                    hasTerminalSelection = false;
                }
            });

            expect(result).to.equal('full terminal buffer output');
            expect(executedCommands).to.deep.equal([
                'workbench.action.terminal.copySelection',
                'workbench.action.terminal.selectAll',
                'workbench.action.terminal.copySelection',
                'workbench.action.terminal.clearSelection'
            ]);
            expect(clipboardValue).to.equal('prior clipboard');
        });

        it('skips selectAll fallback when selectAllFallback is false and restores clipboard', async () => {
            let clipboardValue = 'prior clipboard';
            const executedCommands: string[] = [];
            const mockClipboard = {
                readText: async () => clipboardValue,
                writeText: async (v: string) => { clipboardValue = v; }
            };

            const result = await captureTerminalOutputWithClipboard(
                mockClipboard,
                async (cmd: string) => {
                    executedCommands.push(cmd);
                },
                { selectAllFallback: false }
            );

            expect(result).to.equal('');
            expect(executedCommands).to.deep.equal(['workbench.action.terminal.copySelection']);
            expect(clipboardValue).to.equal('prior clipboard');
        });
    });

    describe('Multi-root Git Context Resolution', () => {
        let tempRootA: string;
        let tempRootB: string;

        beforeEach(() => {
            resetMockState();
            tempRootA = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-multi-a-'));
            tempRootB = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-multi-b-'));
            (cp as any).execFile = originalExecFile;
        });

        afterEach(() => {
            delete (mockVscode.workspace as any).workspaceFolders;
            try {
                fs.rmSync(tempRootA, { recursive: true, force: true });
                fs.rmSync(tempRootB, { recursive: true, force: true });
            } catch {}
        });

        it('resolves repo root and clean repo-relative file path for resources in secondary workspace folders', async () => {
            fs.mkdirSync(path.join(tempRootB, 'src'), { recursive: true });
            const fileInB = path.join(tempRootB, 'src', 'worker.ts');
            fs.writeFileSync(fileInB, 'export {};\n', 'utf8');

            // Make tempRootB an actual git repository so getRepoRoot succeeds
            cp.execFileSync('git', ['init'], { cwd: tempRootB });

            (mockVscode.workspace as any).workspaceFolders = [
                { uri: mockVscode.Uri.file(tempRootA), name: 'frontend', index: 0 },
                { uri: mockVscode.Uri.file(tempRootB), name: 'backend', index: 1 }
            ];

            const resolvedRoot = await fs.promises.realpath(tempRootB);
            const symlinkFile = path.join(tempRootB, 'src', 'worker.ts');
            const ctx = await resolveGitContextForUri(mockVscode.Uri.file(symlinkFile) as any);

            expect(ctx).to.not.be.null;
            expect(ctx!.cwd).to.equal(resolvedRoot);
            expect(ctx!.targetFile).to.equal('src/worker.ts');
            expect(computeGitRelativePath(resolvedRoot, symlinkFile)).to.equal('src/worker.ts');
        });
    });

    describe('Extension activation configManager initialization', () => {
        let tempStorageDir: string;
        let tempConfigDir: string;
        let origConfigPathEnv: string | undefined;
        let origCommandsRegister: any;
        let origWindowExtras: Record<string, any>;
        let origWorkspaceExtras: Record<string, any>;
        let origSpawn: any;
        let spawnCount: number;
        let fakeContext: any;

        beforeEach(() => {
            resetMockState();
            tempStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-ext-storage-'));
            tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-ext-config-'));
            origConfigPathEnv = process.env['HERDR_CONFIG_PATH'];
            delete process.env['HERDR_CONFIG_PATH'];

            const { setOriginalConfigPathForTesting } = require('../../configManager');
            const originalConfigFile = path.join(tempConfigDir, 'config.toml');
            fs.writeFileSync(originalConfigFile, '[ui]\naccent = "cyan"\n', 'utf8');
            setOriginalConfigPathForTesting(originalConfigFile);

            spawnCount = 0;
            origSpawn = cp.spawn;
            (cp as any).spawn = () => {
                spawnCount++;
                return { unref: () => {}, on: () => {} } as any;
            };

            origCommandsRegister = (mockVscode.commands as any).registerCommand;
            (mockVscode.commands as any).registerCommand = () => ({ dispose: () => {} });

            origWindowExtras = {
                terminals: Object.getOwnPropertyDescriptor(mockVscode.window, 'terminals'),
                onDidOpenTerminal: (mockVscode.window as any).onDidOpenTerminal,
                onDidCloseTerminal: (mockVscode.window as any).onDidCloseTerminal,
                onDidChangeActiveTerminal: (mockVscode.window as any).onDidChangeActiveTerminal,
                onDidChangeWindowState: (mockVscode.window as any).onDidChangeWindowState,
                setStatusBarMessage: (mockVscode.window as any).setStatusBarMessage
            };
            Object.defineProperty(mockVscode.window, 'terminals', { configurable: true, get: () => [] });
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
            const { setOriginalConfigPathForTesting } = require('../../configManager');
            setOriginalConfigPathForTesting(null);
            (cp as any).spawn = origSpawn;
            (mockVscode.commands as any).registerCommand = origCommandsRegister;
            if (origWindowExtras.terminals) {
                Object.defineProperty(mockVscode.window, 'terminals', origWindowExtras.terminals);
            } else {
                delete (mockVscode.window as any).terminals;
            }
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

        it('initializes configManager eagerly in trusted workspace even when autoStartServer is false and responds to hideHerdrSidebar toggle without spawning server', async () => {
            mockVscode.workspace.isTrusted = true;
            mockState.configurations.set('herdr-collie.autoStartServer', false);
            mockState.configurations.set('herdr-collie.hideHerdrSidebar', true);

            const { activate } = require('../../extension');
            activate(fakeContext);

            // Wait for non-blocking initial config sync to complete
            const expectedEmbeddedPath = path.join(tempStorageDir, 'herdr_config_embedded.toml');
            for (let i = 0; i < 30 && !fakeContext._envMap.has('HERDR_CONFIG_PATH'); i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(fakeContext._envMap.get('HERDR_CONFIG_PATH')).to.equal(expectedEmbeddedPath);
            expect(spawnCount).to.equal(0);

            // Toggling hideHerdrSidebar to false should immediately update HERDR_CONFIG_PATH via configManager listener
            mockState.configurations.set('herdr-collie.hideHerdrSidebar', false);
            for (const listener of [...mockState.configurationChangeListeners]) {
                listener({ affectsConfiguration: (s: string) => s === 'herdr-collie.hideHerdrSidebar' });
            }
            for (let i = 0; i < 30 && fakeContext._envMap.has('HERDR_CONFIG_PATH'); i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(fakeContext._envMap.has('HERDR_CONFIG_PATH')).to.be.false;
            expect(spawnCount).to.equal(0);
        });

        it('initializes configManager when Workspace Trust is granted even when autoStartServer is false', async () => {
            mockVscode.workspace.isTrusted = false;
            mockState.configurations.set('herdr-collie.autoStartServer', false);
            mockState.configurations.set('herdr-collie.hideHerdrSidebar', true);

            const { activate } = require('../../extension');
            activate(fakeContext);

            await new Promise(resolve => setTimeout(resolve, 40));
            expect(fakeContext._envMap.has('HERDR_CONFIG_PATH')).to.be.false;

            // Grant trust
            mockVscode.workspace.isTrusted = true;
            for (const listener of [...mockState.grantWorkspaceTrustListeners]) {
                listener();
            }

            const expectedEmbeddedPath = path.join(tempStorageDir, 'herdr_config_embedded.toml');
            for (let i = 0; i < 30 && !fakeContext._envMap.has('HERDR_CONFIG_PATH'); i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(fakeContext._envMap.get('HERDR_CONFIG_PATH')).to.equal(expectedEmbeddedPath);
            expect(spawnCount).to.equal(0);
        });

        it('aborts autoBindWorkspaceIfTrusted when activeSidebarSession changes mid-flight', async () => {
            mockVscode.workspace.isTrusted = true;
            mockState.configurations.set('herdr-collie.autoStartServer', true);
            mockState.configurations.set('herdr-collie.sessionName', 'session-a');
            mockState.configurations.set('herdr-collie.hideHerdrSidebar', false);
            (mockVscode.workspace as any).workspaceFolders = [{ uri: mockVscode.Uri.file(tempStorageDir), name: 'app', index: 0 }];

            const executors = require('../../executors');
            const origEnsureServer = executors.ensureSessionServerRunning;
            const origIsCmdAvail = executors.isCommandAvailable;
            executors.ensureSessionServerRunning = async () => true;
            executors.isCommandAvailable = async () => true;

            const recordedHerdrCalls: string[][] = [];
            let releasePaneList!: () => void;
            const paneListStarted = new Promise<void>(resolve => {
                (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                    if (file === 'which' || file === 'where') {
                        callback?.(null, '/usr/local/bin/herdr', '');
                        return {} as any;
                    }
                    recordedHerdrCalls.push(args);
                    if (args[0] === '--session' && args[1] === 'session-a' && args[2] === 'pane' && args[3] === 'list') {
                        resolve();
                        releasePaneList = () => callback?.(null, '[]', '');
                        return {} as any;
                    }
                    callback?.(null, '[]', '');
                    return {} as any;
                };
            });

            const { activate } = require('../../extension');
            try {
                activate(fakeContext);
                await paneListStarted;

                // Switch configured session while session-a's `pane list` is still in flight
                mockState.configurations.set('herdr-collie.sessionName', 'session-b');
                for (const listener of [...mockState.configurationChangeListeners]) {
                    listener({ affectsConfiguration: (s: string) => s === 'herdr-collie.sessionName' });
                }
                await new Promise(resolve => setTimeout(resolve, 40));

                // Complete stale `pane list` from session-a
                releasePaneList();
                await new Promise(resolve => setTimeout(resolve, 40));

                // Stale auto-bind must NOT run workspace list/focus/create after session switch
                const staleFollowUps = recordedHerdrCalls.filter(
                    a => a[1] === 'session-a' && a[2] === 'workspace' && ['list', 'focus', 'create'].includes(a[3])
                );
                const mutatedCalls = recordedHerdrCalls.filter(
                    a => a[2] === 'workspace' && (a[3] === 'focus' || a[3] === 'create')
                );
                expect(staleFollowUps).to.be.empty;
                expect(mutatedCalls).to.be.empty;
            } finally {
                executors.ensureSessionServerRunning = origEnsureServer;
                executors.isCommandAvailable = origIsCmdAvail;
                delete (mockVscode.workspace as any).workspaceFolders;
            }
        });
    });
});
