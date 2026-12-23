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
import { mockState, mockVscode, resetMockState, MockUri } from '../helpers/mockVscode';
import { registerWorktreeCommands } from '../../commands/worktreeCommands';
import { WorkspaceFavoritesStore } from '../../workspaceFavorites';
import { registerContextCommands } from '../../commands/contextCommands';
import { registerReviewCommands } from '../../commands/reviewCommands';
import { registerSessionCommands } from '../../commands/sessionCommands';
import { CommandContext } from '../../commands/types';
import { createWorktree, resolveWorktreePath, listGitWorktrees } from '../../worktreeManager';
import { HerdrReviewController, HerdrReviewChangesProvider, getDiffCacheDir, listReviewCheckpoints } from '../../reviewManager';
import { resolveMainRepositoryRoot } from '../../gitContext';
import { runGitCmd } from '../../executors';
import { FocusHistory, FocusHistoryCoordinator } from '../../focusHistory';
import { AgentPeekProvider, buildAgentPeekUri } from '../../agentPeekProvider';
import { recordNonProgrammaticCollieAttach } from '../../extension';
import { HerdrWorkspaceProvider } from '../../sidebarProviders';

describe('Command Handler Unit & Multi-Root Tests', () => {
    let originalRegisterCommand: any;
    let originalExecFile: any;
    let registeredHandlers: Map<string, (...args: any[]) => any>;
    let tempDirs: string[];

    beforeEach(() => {
        resetMockState();
        registeredHandlers = new Map();
        tempDirs = [];
        originalRegisterCommand = (mockVscode.commands as any).registerCommand;
        originalExecFile = cp.execFile;

        (mockVscode.commands as any).registerCommand = (commandId: string, handler: (...args: any[]) => any) => {
            registeredHandlers.set(commandId, handler);
            return { dispose: () => registeredHandlers.delete(commandId) };
        };
    });

    afterEach(() => {
        resetMockState();
        if (originalRegisterCommand !== undefined) {
            (mockVscode.commands as any).registerCommand = originalRegisterCommand;
        } else {
            delete (mockVscode.commands as any).registerCommand;
        }
        (cp as any).execFile = originalExecFile;
        delete (mockVscode.workspace as any).workspaceFolders;
        delete (mockVscode.window as any).activeTextEditor;
        for (const dir of tempDirs) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    const createTempGitRepo = async (defaultBranch: string = 'main'): Promise<string> => {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-cmd-repo-'));
        tempDirs.push(repoDir);
        await runGitCmd(['init', '-b', defaultBranch], repoDir);
        await runGitCmd(['config', 'user.email', 'test@example.com'], repoDir);
        await runGitCmd(['config', 'user.name', 'Test User'], repoDir);
        fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
        await runGitCmd(['add', 'README.md'], repoDir);
        await runGitCmd(['commit', '-m', 'Initial commit'], repoDir);
        return typeof fs.realpathSync.native === 'function'
            ? fs.realpathSync.native(repoDir)
            : fs.realpathSync(repoDir);
    };

    const createMockCommandContext = (overrides?: Partial<CommandContext>): CommandContext => ({
        getActiveSidebarSession: () => 'vscode',
        getSocketClient: () => ({ isConnected: false } as any),
        refreshAllProviders: () => {},
        updateTreeViewDescriptions: () => {},
        openOrAttachTerminal: async () => {},
        sendToHerdr: async () => true,
        switchToSession: async () => {},
        performDeleteSession: async () => {},
        getActiveRepoRoot: async () => null,
        resolveMainRepoRoot: (hintPath?: string) => resolveMainRepositoryRoot(hintPath),
        loadWorktreeScorecards: async () => new Map(),
        activateWorktreeReviewTarget: async () => {},
        getAgentItems: () => [],
        sessionProvider: {} as any,
        agentProvider: {} as any,
        agentHUD: {
            acknowledgeAgent: () => false,
            acknowledgeWorkspace: () => false,
            acknowledgeAllAgents: () => false,
            jumpToNextAttention: async () => undefined,
            getUnacknowledgedAgents: () => []
        } as any,
        reviewController: {} as any,
        reviewChangesProvider: {} as any,
        terminalShellMonitor: {} as any,
        getConflictRadar: () => undefined,
        ...overrides
    });

    it('herdr-collie.removeWorktree awaits herdr workspace close before removing linked worktree via main repo root', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtPath = resolveWorktreePath(mainRepoDir, 'feat/remove-order', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(mainRepoDir, 'feat/remove-order', wtPath, 'main');

        const events: string[] = [];
        const realExecFile = cp.execFile;
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            const options = typeof optionsOrCb === 'object' ? optionsOrCb : {};
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (file === 'herdr' && args.includes('close')) {
                setTimeout(() => {
                    events.push('herdr:workspace:close');
                    callback?.(null, '', '');
                }, 40);
                return {} as any;
            }
            if (file === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
                events.push(`git:worktree:remove:${options.cwd}`);
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        let refreshed = false;
        const fakeContext = { subscriptions: [] } as any;
        registerWorktreeCommands(fakeContext, createMockCommandContext({
            refreshAllProviders: () => { refreshed = true; }
        }));

        mockState.warningMessageResponse = 'Remove Worktree';
        const handler = registeredHandlers.get('herdr-collie.removeWorktree')!;
        await handler({
            cwd: wtPath,
            rawId: 'ws-linked',
            label: 'feat/remove-order'
        });

        expect(events).to.deep.equal([
            'herdr:workspace:close',
            `git:worktree:remove:${mainRepoDir}`
        ]);
        expect(refreshed).to.be.true;
        const remaining = await listGitWorktrees(mainRepoDir);
        expect(remaining.some(w => w.worktree === wtPath)).to.be.false;
    });

    it('herdr-collie.mergeWorktree resolves main repo from item.cwd even in multi-root workspaces', async () => {
        const firstRoot = await createTempGitRepo('main');
        const secondRoot = await createTempGitRepo('main');
        const wtPath = resolveWorktreePath(secondRoot, 'feat/multi-root', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(secondRoot, 'feat/multi-root', wtPath, 'main');
        fs.writeFileSync(path.join(wtPath, 'second.txt'), 'from second root\n', 'utf8');
        await runGitCmd(['add', 'second.txt'], wtPath);
        await runGitCmd(['commit', '-m', 'Add second.txt'], wtPath);

        (mockVscode.workspace as any).workspaceFolders = [
            { uri: MockUri.file(firstRoot) },
            { uri: MockUri.file(secondRoot) }
        ];

        const fakeContext = { subscriptions: [] } as any;

        // Approve merge confirmation so mergeWorktree executes against secondRoot
        mockState.informationMessageResponse = 'Merge Branch';
        let mergeResolvedHint: string | undefined;
        registerWorktreeCommands(fakeContext, createMockCommandContext({
            resolveMainRepoRoot: async (hint?: string) => {
                mergeResolvedHint = hint;
                return resolveMainRepositoryRoot(hint);
            }
        }));

        const handler = registeredHandlers.get('herdr-collie.mergeWorktree')!;
        await handler({
            cwd: wtPath,
            branchName: 'feat/multi-root',
            label: 'feat/multi-root'
        });

        expect(mergeResolvedHint).to.equal(wtPath);
        expect(fs.existsSync(path.join(secondRoot, 'second.txt'))).to.be.true;
        expect(fs.existsSync(path.join(firstRoot, 'second.txt'))).to.be.false;
    });

    it('herdr-collie.sendBranchContext succeeds on repositories using non-standard default branch names (trunk)', async () => {
        const trunkRepo = await createTempGitRepo('trunk');
        (mockVscode.workspace as any).workspaceFolders = [{ uri: MockUri.file(trunkRepo) }];

        const sentPrompts: Array<{ richText: string; title: string }> = [];
        const fakeContext = { subscriptions: [] } as any;
        registerContextCommands(fakeContext, createMockCommandContext({
            sendToHerdr: async (richText, _successMsg, title) => {
                sentPrompts.push({ richText, title });
                return true;
            }
        }));

        const handler = registeredHandlers.get('herdr-collie.sendBranchContext')!;
        await handler();

        expect(sentPrompts).to.have.lengthOf(1);
        expect(sentPrompts[0].richText).to.include('trunk');
        expect(sentPrompts[0].richText).to.include('Initial commit');
    });

    it('herdr-collie.sendStagedChanges and sendWorkingTreeChanges scope diff to file when invoked from editor/context with a Uri', async () => {
        const repoDir = await createTempGitRepo('main');
        const fileA = path.join(repoDir, 'a.ts');
        const fileB = path.join(repoDir, 'b.ts');
        fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');
        fs.writeFileSync(fileB, 'export const b = 1;\n', 'utf8');
        await runGitCmd(['add', 'a.ts', 'b.ts'], repoDir);
        await runGitCmd(['commit', '-m', 'Add a and b'], repoDir);

        // Stage change in a.ts and working change in b.ts + a.ts
        fs.writeFileSync(fileA, 'export const a = 2;\n', 'utf8');
        await runGitCmd(['add', 'a.ts'], repoDir);
        fs.writeFileSync(fileA, 'export const a = 3;\n', 'utf8');
        fs.writeFileSync(fileB, 'export const b = 2;\n', 'utf8');

        const sentPrompts: string[] = [];
        const fakeContext = { subscriptions: [] } as any;
        registerContextCommands(fakeContext, createMockCommandContext({
            sendToHerdr: async (richText) => {
                sentPrompts.push(richText);
                return true;
            }
        }));

        await registeredHandlers.get('herdr-collie.sendStagedChanges')!(MockUri.file(fileA));
        await registeredHandlers.get('herdr-collie.sendWorkingTreeChanges')!(MockUri.file(fileB));

        expect(sentPrompts).to.have.lengthOf(2);
        expect(sentPrompts[0]).to.include('a.ts');
        expect(sentPrompts[0]).to.not.include('b.ts');
        expect(sentPrompts[1]).to.include('b.ts');
        expect(sentPrompts[1]).to.not.include('a.ts');
    });

    it('herdr-collie.submitReview does not advance baseCheckpoint when target QuickPick is cancelled, and openDiff respects Restricted Mode', async () => {
        const repoDir = await createTempGitRepo('main');
        fs.writeFileSync(path.join(repoDir, 'file.ts'), 'export const x = 1;\n', 'utf8');

        const controller = new HerdrReviewController();
        const changesProvider = new HerdrReviewChangesProvider(async () => repoDir, 'flat');
        try {
            controller.addCommentFromEditor(MockUri.file(path.join(repoDir, 'file.ts')) as any, 1, 1, 'Fix x', 'export const x = 1;', repoDir);
            expect(changesProvider.getBaseCheckpoint()).to.be.null;

            const fakeContext = { subscriptions: [] } as any;
            registerReviewCommands(fakeContext, createMockCommandContext({
                reviewController: controller,
                reviewChangesProvider: changesProvider,
                resolveMainRepoRoot: async () => repoDir,
                sendToHerdr: async () => false // User cancelled agent selection QuickPick
            }));

            // First QuickPick item from mockVscode is Standard Review
            await registeredHandlers.get('herdr-collie.submitReview')!();

            // Comments preserved, baseCheckpoint NOT advanced, and pre-review-submit checkpoint cleaned up on cancel
            expect(controller.commentCount).to.equal(1);
            expect(changesProvider.getBaseCheckpoint()).to.be.null;
            expect(await listReviewCheckpoints(repoDir)).to.be.empty;

            // openDiff must guard Restricted Mode
            mockVscode.workspace.isTrusted = false;
            mockState.workspaceTrustRequestResponse = false;
            await registeredHandlers.get('herdr-collie.openDiff')!({
                isFolder: false,
                repoRoot: repoDir,
                change: { filePath: 'file.ts', fileName: 'file.ts', status: 'M' }
            });
            expect(mockState.requestWorkspaceTrustCalls).to.have.lengthOf(1);
            expect(mockState.executedCommands).to.be.empty;
        } finally {
            controller.dispose();
            changesProvider.dispose();
        }
    });

    it('herdr-collie.renameWorkspace rejects leading-hyphen workspace IDs and switchSession handles createQuickPick.onDidHide cleanly', async () => {
        const execCalls: string[][] = [];
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execCalls.push(args);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (callback) {
                callback(null, JSON.stringify({ sessions: [{ name: 'vscode', default: false, running: true }] }), '');
            }
            return {} as any;
        };

        const fakeContext = { subscriptions: [] } as any;
        registerSessionCommands(fakeContext, createMockCommandContext());

        mockState.inputBoxResponse = 'New Label';
        await registeredHandlers.get('herdr-collie.renameWorkspace')!({
            rawId: '-malicious-id',
            label: 'Old'
        });
        expect(execCalls).to.be.empty;

        // Exercise switchSession QuickPick path (requires createQuickPick.onDidHide in mockVscode)
        await registeredHandlers.get('herdr-collie.switchSession')!();
        expect(execCalls.some(a => a[0] === 'session' && a[1] === 'list')).to.be.true;
    });

    it('rejects invalid session names in switchSessionDirect, unsafe target IDs in tree commands, and baseline diff-cache files in addReviewComment', async () => {
        const execCalls: string[][] = [];
        const switchedSessions: string[] = [];
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execCalls.push(args);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(null, '', '');
            return {} as any;
        };

        const controller = new HerdrReviewController();
        const changesProvider = new HerdrReviewChangesProvider(async () => null, 'flat');
        const fakeContext = { subscriptions: [] } as any;
        try {
            registerSessionCommands(fakeContext, createMockCommandContext({
                switchToSession: async (s: string) => { switchedSessions.push(s); }
            }));
            registerReviewCommands(fakeContext, createMockCommandContext({
                reviewController: controller,
                reviewChangesProvider: changesProvider
            }));

            // switchSessionDirect must reject path traversal / flag injection
            await registeredHandlers.get('herdr-collie.switchSessionDirect')!('../evil');
            await registeredHandlers.get('herdr-collie.switchSessionDirect')!('--flag');
            expect(switchedSessions).to.be.empty;
            expect(mockState.lastWarningMessage?.message).to.include('Invalid session name');

            // Tree commands must reject leading-hyphen target IDs before invoking execHerdr
            await registeredHandlers.get('herdr-collie.closeWorkspace')!({ rawId: '-bad-ws' });
            await registeredHandlers.get('herdr-collie.closeTab')!({ tabId: '-bad-tab' });
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!({ rawId: '-bad-agent' });
            expect(execCalls).to.be.empty;

            // addReviewComment must warn and abort for temporary diff-cache baseline URIs
            const baselineUri = MockUri.file(path.join(getDiffCacheDir(), 'head-baseline.ts'));
            await registeredHandlers.get('herdr-collie.addReviewComment')!(baselineUri);
            expect(mockState.lastWarningMessage?.message).to.include('temporary baseline file');
            expect(controller.commentCount).to.equal(0);
        } finally {
            controller.dispose();
            changesProvider.dispose();
        }
    });

    it('herdr-collie.removeWorktree matches linked worktree when item.cwd is a nested subdirectory inside it', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtPath = resolveWorktreePath(mainRepoDir, 'feat/sub-cwd-remove', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(mainRepoDir, 'feat/sub-cwd-remove', wtPath, 'main');
        const expectedResolvedWt = typeof fs.realpathSync.native === 'function'
            ? fs.realpathSync.native(wtPath)
            : fs.realpathSync(wtPath);

        const nestedSubdir = path.join(wtPath, 'packages', 'sub');
        fs.mkdirSync(nestedSubdir, { recursive: true });

        let removedTargetArg: string | undefined;
        const realExecFile = cp.execFile;
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            if (file === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
                removedTargetArg = args[args.length - 1];
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        const fakeContext = { subscriptions: [] } as any;
        registerWorktreeCommands(fakeContext, createMockCommandContext());
        mockState.warningMessageResponse = 'Remove Worktree';

        await registeredHandlers.get('herdr-collie.removeWorktree')!({
            cwd: nestedSubdir,
            label: 'feat/sub-cwd-remove'
        });

        expect(removedTargetArg).to.exist;
        expect(path.resolve(removedTargetArg!)).to.equal(expectedResolvedWt);
        expect(fs.existsSync(wtPath)).to.be.false;
    });

    it('enforces isSafeCliTargetId on renameWorkspace/createTab and sets skipAutoStart on closeWorkspace/closeTab', async () => {
        const execCalls: Array<{ args: string[]; opts: any }> = [];
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            const opts = typeof optionsOrCb === 'object' ? optionsOrCb : {};
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            execCalls.push({ args, opts });
            callback?.(null, '', '');
            return {} as any;
        };

        const fakeContext = { subscriptions: [] } as any;
        registerSessionCommands(fakeContext, createMockCommandContext());

        // renameWorkspace and createTab must reject unsafe workspace IDs (whitespace / leading hyphen / shell metacharacters)
        mockState.inputBoxResponse = 'New Label';
        await registeredHandlers.get('herdr-collie.renameWorkspace')!({ rawId: 'bad id', label: 'Bad' });
        await registeredHandlers.get('herdr-collie.createTab')!({ rawId: '-bad-ws' });
        expect(execCalls).to.be.empty;

        // closeWorkspace and closeTab must pass skipAutoStart: true
        mockState.warningMessageResponse = 'Close Workspace';
        await registeredHandlers.get('herdr-collie.closeWorkspace')!({ rawId: 'ws_1', label: 'WS 1' });
        mockState.warningMessageResponse = 'Close Tab';
        await registeredHandlers.get('herdr-collie.closeTab')!({ tabId: 'tab_1', label: 'Tab 1' });

        expect(execCalls).to.have.lengthOf(2);
        expect(execCalls[0].args).to.include.members(['workspace', 'close', 'ws_1']);
        expect(execCalls[0].opts?.skipAutoStart).to.be.true;
        expect(execCalls[1].args).to.include.members(['tab', 'close', 'tab_1']);
        expect(execCalls[1].opts?.skipAutoStart).to.be.true;
    });

    it('herdr-collie.removeWorktree resets ReviewTarget matching deleted worktree and clearReview displays clear-specific message', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtPath = resolveWorktreePath(mainRepoDir, 'feat/clear-review-target', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(mainRepoDir, 'feat/clear-review-target', wtPath, 'main');

        let clearedTarget: any = 'NOT_CALLED';
        let updatedDescriptions = 0;
        const controller = new HerdrReviewController();
        const fakeContext = { subscriptions: [] } as any;
        try {
            registerWorktreeCommands(fakeContext, createMockCommandContext({
                reviewChangesProvider: {
                    getReviewTarget: () => ({ kind: 'worktree', worktreePath: wtPath, repoRoot: mainRepoDir, branchName: 'feat/clear-review-target', baseBranch: 'main', label: 'feat/clear-review-target' }),
                    setReviewTarget: (val: any) => { clearedTarget = val; }
                } as any,
                updateTreeViewDescriptions: () => { updatedDescriptions++; }
            }));
            registerReviewCommands(fakeContext, createMockCommandContext({
                reviewController: controller
            }));

            mockState.warningMessageResponse = 'Remove Worktree';
            await registeredHandlers.get('herdr-collie.removeWorktree')!({
                cwd: wtPath,
                label: 'feat/clear-review-target'
            });
            expect(clearedTarget).to.be.null;
            expect(updatedDescriptions).to.equal(1);

            await registeredHandlers.get('herdr-collie.clearReview')!();
            expect(mockState.lastInformationMessage?.message).to.equal('No pending review comments to clear');
        } finally {
            controller.dispose();
        }
    });

    it('resolves workspaceId via workspace list when removeWorktree runs from Command Palette and shows target branch in mergeWorktree dialog', async () => {
        const mainRepoDir = await createTempGitRepo('trunk');
        const wtPath = resolveWorktreePath(mainRepoDir, 'feat/cmd-palette-close', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(mainRepoDir, 'feat/cmd-palette-close', wtPath, 'trunk');
        fs.writeFileSync(path.join(wtPath, 'palette.txt'), 'ok\n', 'utf8');
        await runGitCmd(['add', 'palette.txt'], wtPath);
        await runGitCmd(['commit', '-m', 'add palette.txt'], wtPath);

        const realExecFile = cp.execFile;
        const herdrCalls: Array<{ args: string[]; opts: any }> = [];
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            if (file === 'herdr') {
                const opts = typeof optionsOrCb === 'object' ? optionsOrCb : {};
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                herdrCalls.push({ args, opts });
                if (args.includes('workspace') && args.includes('list')) {
                    callback?.(null, JSON.stringify({
                        workspaces: [{ id: 'ws-palette', label: 'feat/cmd-palette-close', cwd: wtPath, focused: false }]
                    }), '');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        const fakeContext = { subscriptions: [] } as any;
        registerWorktreeCommands(fakeContext, createMockCommandContext({
            resolveMainRepoRoot: async () => mainRepoDir
        }));

        // 1. mergeWorktree from Command Palette (no item) must show branch name 'trunk' in confirmation dialog
        const shownInfoMessages: string[] = [];
        const origShowInfo = mockVscode.window.showInformationMessage;
        (mockVscode.window as any).showInformationMessage = async (msg: string, ...items: any[]) => {
            shownInfoMessages.push(msg);
            return await origShowInfo(msg, ...items);
        };
        try {
            mockState.informationMessageResponse = 'Merge Branch';
            await registeredHandlers.get('herdr-collie.mergeWorktree')!();
            expect(shownInfoMessages.some(m => m.includes("into 'trunk'"))).to.be.true;
        } finally {
            mockVscode.window.showInformationMessage = origShowInfo;
        }

        // 2. removeWorktree from Command Palette (no item) must resolve ws-palette and close it with skipAutoStart: true
        mockState.warningMessageResponse = 'Remove Worktree';
        await registeredHandlers.get('herdr-collie.removeWorktree')!();
        const closeCall = herdrCalls.find(c => c.args.includes('workspace') && c.args.includes('close'));
        expect(closeCall?.args).to.include('ws-palette');
        expect(closeCall?.opts?.skipAutoStart).to.be.true;
        expect(fs.existsSync(wtPath)).to.be.false;
    });

    it('rejects leading-hyphen workspace labels in createWorkspace and renameWorkspace', async () => {
        const execCalls: string[][] = [];
        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            execCalls.push(args);
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(null, '', '');
            return {} as any;
        };

        const fakeContext = { subscriptions: [] } as any;
        registerSessionCommands(fakeContext, createMockCommandContext());

        mockState.inputBoxResponse = '--evil-label';
        await registeredHandlers.get('herdr-collie.createWorkspace')!();
        await registeredHandlers.get('herdr-collie.renameWorkspace')!({ rawId: 'ws1', label: 'Valid' });
        expect(execCalls).to.be.empty;
    });

    it('herdr-collie.jumpToNextAttention respects Workspace Trust, attaches to next agent, or shows message when empty', async () => {
        const fakeContext = { subscriptions: [] } as any;
        const attachedCalls: any[] = [];
        let jumpResult: any = undefined;
        let jumpCalls = 0;

        registerSessionCommands(fakeContext, createMockCommandContext({
            getActiveSidebarSession: () => 'work-sess',
            openOrAttachTerminal: async (...args: any[]) => {
                attachedCalls.push(args);
            },
            agentHUD: {
                acknowledgeAgent: () => false,
                acknowledgeWorkspace: () => false,
                acknowledgeAllAgents: () => false,
                getUnacknowledgedAgents: () => [],
                jumpToNextAttention: async () => {
                    jumpCalls++;
                    return jumpResult;
                }
            } as any
        }));

        const handler = registeredHandlers.get('herdr-collie.jumpToNextAttention')!;
        expect(handler).to.be.a('function');

        // 1. Respects Restricted Mode
        mockVscode.workspace.isTrusted = false;
        mockState.workspaceTrustRequestResponse = false;
        await handler();
        expect(mockState.requestWorkspaceTrustCalls).to.have.lengthOf(1);
        expect(jumpCalls).to.equal(0);

        // 2. Empty queue shows informational message
        mockVscode.workspace.isTrusted = true;
        jumpResult = undefined;
        await handler();
        expect(jumpCalls).to.equal(1);
        expect(mockState.lastInformationMessage?.message).to.equal('No agents currently need attention.');
        expect(attachedCalls).to.be.empty;

        // 3. Returns agent -> calls openOrAttachTerminal
        jumpResult = {
            agent: {
                id: 'pane-9',
                name: 'Worker-Nine',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                workspaceId: 'ws-9',
                workspaceLabel: 'auth'
            },
            reason: 'blocked',
            index: 0,
            total: 1
        };
        await handler();
        expect(attachedCalls).to.have.lengthOf(1);
        expect(attachedCalls[0]).to.deep.equal([
            'pane-9',
            true,
            'Worker-Nine [auth]',
            'work-sess',
            'ws-9'
        ]);
    });

    it('herdr-collie.acknowledgeAgent acknowledges from TreeItem or QuickPick and refreshes providers, and acknowledgeAllAgents clears all', async () => {
        const fakeContext = { subscriptions: [] } as any;
        const ackedAgents: string[] = [];
        let ackAllCount = 0;
        const refreshCalls: any[] = [];

        registerSessionCommands(fakeContext, createMockCommandContext({
            refreshAllProviders: (opts) => { refreshCalls.push(opts); },
            agentHUD: {
                acknowledgeAgent: (id: string) => { ackedAgents.push(id); return true; },
                acknowledgeWorkspace: () => false,
                acknowledgeAllAgents: () => { ackAllCount++; return true; },
                jumpToNextAttention: async () => undefined,
                getUnacknowledgedAgents: () => [
                    {
                        id: 'agent-qp-1',
                        name: 'QP Agent',
                        status: 'done',
                        statusType: 'done',
                        statusIcon: '⚪',
                        isWorking: false,
                        isBlocked: false,
                        unacknowledged: true,
                        unacknowledgedReason: 'done',
                        workspaceLabel: 'api'
                    } as any
                ]
            } as any
        }));

        const ackHandler = registeredHandlers.get('herdr-collie.acknowledgeAgent')!;
        const ackAllHandler = registeredHandlers.get('herdr-collie.acknowledgeAllAgents')!;
        expect(ackHandler).to.be.a('function');
        expect(ackAllHandler).to.be.a('function');

        // 1. From TreeItem
        await ackHandler({ rawId: 'agent-tree-1' });
        expect(ackedAgents).to.deep.equal(['agent-tree-1']);
        expect(refreshCalls).to.have.lengthOf(1);

        // 1b. From primitive string, { targetId }, and non-object primitive (must not throw)
        await ackHandler('agent-str-1');
        await ackHandler({ targetId: 'agent-obj-1' });
        await ackHandler(42 as any);
        expect(ackedAgents).to.deep.equal(['agent-tree-1', 'agent-str-1', 'agent-obj-1', 'agent-qp-1']);
        expect(refreshCalls).to.have.lengthOf(4);

        // 2. From Command Palette (QuickPick)
        await ackHandler();
        expect(ackedAgents).to.deep.equal(['agent-tree-1', 'agent-str-1', 'agent-obj-1', 'agent-qp-1', 'agent-qp-1']);
        expect(refreshCalls).to.have.lengthOf(5);

        // 3. acknowledgeAllAgents
        await ackAllHandler();
        expect(ackAllCount).to.equal(1);
        expect(refreshCalls).to.have.lengthOf(6);
    });

    it('herdr-collie.peekAgentOutput opens Virtual Document via AgentPeekProvider, auto-acks only on read success in active session, and attachWorkspace auto-acks target agent/workspace', async () => {
        const fakeContext = { subscriptions: [] } as any;
        const ackedAgents: string[] = [];
        const ackedWorkspaces: string[] = [];
        const refreshCalls: any[] = [];
        let shouldFailRead = false;

        (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            if (shouldFailRead) {
                callback?.(new Error('read failed'), '', 'read failed');
            } else {
                callback?.(null, 'recent output line', '');
            }
            return {} as any;
        };

        const peekProvider = new AgentPeekProvider();
        mockVscode.workspace.registerTextDocumentContentProvider('herdr-peek', peekProvider);
        try {
            registerSessionCommands(fakeContext, createMockCommandContext({
                getActiveSidebarSession: () => 'vscode',
                refreshAllProviders: (opts?: any) => { refreshCalls.push(opts); },
                agentPeekProvider: peekProvider,
                agentHUD: {
                    acknowledgeAgent: (id: string) => { ackedAgents.push(id); return true; },
                    acknowledgeWorkspace: (id: string) => { ackedWorkspaces.push(id); return true; },
                    acknowledgeAllAgents: () => false,
                    jumpToNextAttention: async () => undefined,
                    getUnacknowledgedAgents: () => [],
                    getLatestEnrichedAgents: () => []
                } as any
            }));

            // peekAgentOutput opens Virtual Document and auto-acks targetAgent on read success
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!({ rawId: 'pane-peek-1' });
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!('pane-peek-str');
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!(123 as any);

            expect(mockState.openedTextDocuments.map(d => d.uri.toString())).to.deep.equal([
                'herdr-peek:///vscode/pane-peek-1.log',
                'herdr-peek:///vscode/pane-peek-str.log'
            ]);
            expect(mockState.openedTextDocuments[0].content).to.include('=== Herdr Agent Peek: pane-peek-1 ===');
            expect(mockState.openedTextDocuments[0].content).to.include('recent output line');
            expect(mockState.shownDocuments).to.have.lengthOf(2);
            expect(ackedAgents).to.deep.equal(['pane-peek-1', 'pane-peek-str']);
            expect(refreshCalls).to.have.lengthOf(2);
            expect(refreshCalls[0]).to.deep.equal({ includeHUDs: true, includeSessions: false });

            // Failed read must NOT auto-ack or refresh
            shouldFailRead = true;
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!('pane-peek-fail');
            expect(ackedAgents).to.deep.equal(['pane-peek-1', 'pane-peek-str']);
            expect(refreshCalls).to.have.lengthOf(2);

            // attachWorkspace auto-acks agent when isAgent === true
            await registeredHandlers.get('herdr-collie.attachWorkspace')!('pane-attach-1', true, 'Worker', 'vscode', 'ws-1');
            expect(ackedAgents).to.deep.equal(['pane-peek-1', 'pane-peek-str', 'pane-attach-1']);

            // attachWorkspace auto-acks workspace when isAgent === false
            await registeredHandlers.get('herdr-collie.attachWorkspace')!('ws-2', false, 'WS 2', 'vscode', 'ws-2');
            expect(ackedWorkspaces).to.deep.equal(['ws-2']);

            // attachWorkspace does NOT auto-ack when session differs from active sidebar session
            await registeredHandlers.get('herdr-collie.attachWorkspace')!('pane-other', true, 'Other', 'other-session', 'ws-3');
            expect(ackedAgents).to.deep.equal(['pane-peek-1', 'pane-peek-str', 'pane-attach-1']);
        } finally {
            peekProvider.dispose();
        }
    });

    it('guards acknowledge commands in Restricted Mode, skips auto-ack when attach returns false, and aborts jumpToNextAttention on session switch', async () => {
        const fakeContext = { subscriptions: [] } as any;
        let currentSession = 'sess-a';
        let attachReturnValue: boolean = false;
        const attachCalls: any[] = [];
        const ackedAgents: string[] = [];
        const ackedWorkspaces: string[] = [];
        let ackAllCount = 0;
        let resolveJump: ((val: any) => void) | undefined;
        let markJumpRequested: (() => void) | undefined;
        const jumpRequested = new Promise<void>((resolve) => { markJumpRequested = resolve; });

        registerSessionCommands(fakeContext, createMockCommandContext({
            getActiveSidebarSession: () => currentSession,
            openOrAttachTerminal: async (...args: any[]) => {
                attachCalls.push(args);
                return attachReturnValue;
            },
            agentHUD: {
                acknowledgeAgent: (id: string) => { ackedAgents.push(id); return true; },
                acknowledgeWorkspace: (id: string) => { ackedWorkspaces.push(id); return true; },
                acknowledgeAllAgents: () => { ackAllCount++; return true; },
                getUnacknowledgedAgents: () => [],
                jumpToNextAttention: () => {
                    markJumpRequested?.();
                    return new Promise<any>((resolve) => { resolveJump = resolve; });
                }
            } as any
        }));

        // 1. acknowledgeAgent & acknowledgeAllAgents block in Restricted Mode
        mockVscode.workspace.isTrusted = false;
        mockState.workspaceTrustRequestResponse = false;
        await registeredHandlers.get('herdr-collie.acknowledgeAgent')!('agent-untrusted');
        await registeredHandlers.get('herdr-collie.acknowledgeAllAgents')!();
        expect(mockState.requestWorkspaceTrustCalls).to.have.lengthOf(2);
        expect(ackedAgents).to.be.empty;
        expect(ackAllCount).to.equal(0);

        // 2. attachWorkspace does NOT auto-ack when openOrAttachTerminal returns false
        mockVscode.workspace.isTrusted = true;
        attachReturnValue = false;
        await registeredHandlers.get('herdr-collie.attachWorkspace')!('pane-fail', true, 'Fail', 'sess-a', 'ws-fail');
        await registeredHandlers.get('herdr-collie.attachWorkspace')!('ws-fail', false, 'WS Fail', 'sess-a', 'ws-fail');
        expect(ackedAgents).to.be.empty;
        expect(ackedWorkspaces).to.be.empty;

        // 3. jumpToNextAttention aborts if active sidebar session changes while awaiting HUD queue
        const prevAttachLen = attachCalls.length;
        const jumpPromise = registeredHandlers.get('herdr-collie.jumpToNextAttention')!();
        await jumpRequested;
        currentSession = 'sess-b';
        resolveJump?.({
            agent: {
                id: 'pane-race',
                name: 'Racer',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                workspaceId: 'ws-race',
                workspaceLabel: 'race'
            },
            reason: 'blocked',
            index: 0,
            total: 1
        });
        await jumpPromise;
        expect(attachCalls).to.have.lengthOf(prevAttachLen);
    });

    it('focusHistoryBack, focusHistoryForward, and showFocusHistory enforce Restricted Mode, prune dead targets, guard programmatic navigation, and sync context keys', async () => {
        const fakeContext = { subscriptions: [] } as any;
        const focusHistory = new FocusHistory();
        let activeSession = 'vscode';
        let liveSnapshot: any = {
            workspaces: [{ workspace_id: 'ws-1', label: 'api' }, { workspace_id: 'ws-2', label: 'web' }, { workspace_id: 'ws-3', label: 'docs' }],
            agents: [
                { pane_id: 'ws-1:p1', name: 'claude', agent_status: 'working', workspace_id: 'ws-1' },
                { pane_id: 'ws-2:p1', name: 'codex', agent_status: 'idle', workspace_id: 'ws-2' },
                { pane_id: 'ws-3:p1', name: 'gemini', agent_status: 'done', workspace_id: 'ws-3' }
            ]
        };

        const attachCalls: any[] = [];
        const programmaticStateDuringAttach: boolean[] = [];
        let attachReturnValue: boolean = true;

        const getLastContextValue = (key: string): boolean | undefined => {
            const matches = mockState.executedCommands.filter(
                c => c.command === 'setContext' && c.args[0] === key
            );
            return matches.length > 0 ? matches[matches.length - 1].args[1] : undefined;
        };

        registerSessionCommands(fakeContext, createMockCommandContext({
            getActiveSidebarSession: () => activeSession,
            getSocketClient: () => ({
                isConnected: true,
                getSnapshot: async () => liveSnapshot
            } as any),
            focusHistory,
            openOrAttachTerminal: async (target: string, isAgent: boolean, label: string, session: string, wsId?: string, tabId?: string) => {
                programmaticStateDuringAttach.push(focusHistory.isNavigatingProgrammatically(session));
                attachCalls.push({ target, isAgent, label, session, wsId, tabId });
                return attachReturnValue;
            }
        }));

        const backHandler = registeredHandlers.get('herdr-collie.focusHistoryBack')!;
        const forwardHandler = registeredHandlers.get('herdr-collie.focusHistoryForward')!;
        const showHandler = registeredHandlers.get('herdr-collie.showFocusHistory')!;
        expect(backHandler).to.be.a('function');
        expect(forwardHandler).to.be.a('function');
        expect(showHandler).to.be.a('function');

        // 1. Restricted Mode blocks all Focus History commands
        mockVscode.workspace.isTrusted = false;
        mockState.workspaceTrustRequestResponse = false;
        await backHandler();
        await forwardHandler();
        await showHandler();
        expect(mockState.requestWorkspaceTrustCalls).to.have.lengthOf(3);
        expect(attachCalls).to.be.empty;

        // 2. Empty history shows informational messages and updates context keys to false
        mockVscode.workspace.isTrusted = true;
        await backHandler();
        expect(mockState.lastInformationMessage?.message).to.equal('No previous focus target in history.');
        await forwardHandler();
        expect(mockState.lastInformationMessage?.message).to.equal('No forward focus target in history.');
        await showHandler();
        expect(mockState.lastInformationMessage?.message).to.equal('No focus history recorded for this session.');
        expect(getLastContextValue('herdr-collie.canFocusBack')).to.equal(false);
        expect(getLastContextValue('herdr-collie.canFocusForward')).to.equal(false);

        // 3. Seed stack with a dead intermediate entry; Back skips/prunes dead entry, locks navigation, and updates context keys
        focusHistory.recordCollieAttach({ sessionName: 'vscode', target: 'ws-1:p1', isAgent: true, displayLabel: 'claude [api]', workspaceId: 'ws-1' }, 1000);
        focusHistory.recordCollieAttach({ sessionName: 'vscode', target: 'ws-1:pdead', isAgent: true, displayLabel: 'dead [api]', workspaceId: 'ws-1' }, 2000);
        focusHistory.recordCollieAttach({ sessionName: 'vscode', target: 'ws-2:p1', isAgent: true, displayLabel: 'codex [web]', workspaceId: 'ws-2' }, 3000);
        focusHistory.recordCollieAttach({ sessionName: 'vscode', target: 'ws-3:p1', isAgent: true, displayLabel: 'gemini [docs]', workspaceId: 'ws-3' }, 4000);
        focusHistory.navigateToIndex('vscode', 2); // current: ws-2:p1

        await backHandler();
        expect(attachCalls).to.have.lengthOf(1);
        expect(attachCalls[0]).to.deep.equal({
            target: 'ws-1:p1',
            isAgent: true,
            label: 'claude [api]',
            session: 'vscode',
            wsId: 'ws-1',
            tabId: undefined
        });
        expect(programmaticStateDuringAttach[0]).to.be.true;
        expect(focusHistory.isNavigatingProgrammatically('vscode')).to.be.false;
        expect(focusHistory.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1', 'ws-2:p1', 'ws-3:p1']);
        expect(getLastContextValue('herdr-collie.canFocusBack')).to.equal(false);
        expect(getLastContextValue('herdr-collie.canFocusForward')).to.equal(true);

        // Echo suppression right after Back keeps forward stack intact
        expect(focusHistory.observeSnapshotFocus({ sessionName: 'vscode', target: 'ws-1:p1', isAgent: true, displayLabel: 'claude [api]', workspaceId: 'ws-1' })).to.be.false;

        // 4. Forward moves cleanly to ws-2:p1 then ws-3:p1
        await forwardHandler();
        expect(attachCalls[1].target).to.equal('ws-2:p1');
        expect(getLastContextValue('herdr-collie.canFocusBack')).to.equal(true);
        expect(getLastContextValue('herdr-collie.canFocusForward')).to.equal(true);

        await forwardHandler();
        expect(attachCalls[2].target).to.equal('ws-3:p1');
        expect(getLastContextValue('herdr-collie.canFocusBack')).to.equal(true);
        expect(getLastContextValue('herdr-collie.canFocusForward')).to.equal(false);

        // 5. showFocusHistory displays newest-first with $(location) on current entry and jumps via navigateToIndex
        let capturedQuickPickItems: any[] = [];
        const origShowQuickPick = mockVscode.window.showQuickPick;
        (mockVscode.window as any).showQuickPick = async (items: any[]) => {
            capturedQuickPickItems = items;
            // Pick oldest entry (last in newest-first QuickPick list: ws-1:p1)
            return items[items.length - 1];
        };
        try {
            await showHandler();
        } finally {
            mockVscode.window.showQuickPick = origShowQuickPick;
        }
        expect(capturedQuickPickItems).to.have.lengthOf(3);
        expect(capturedQuickPickItems[0].label).to.include('$(location)');
        expect(capturedQuickPickItems[0].label).to.include('gemini [docs]');
        expect(capturedQuickPickItems[2].label).to.include('claude [api]');
        expect(attachCalls[3].target).to.equal('ws-1:p1');
        expect(programmaticStateDuringAttach[3]).to.be.true;
        expect(focusHistory.isNavigatingProgrammatically('vscode')).to.be.false;
        expect(getLastContextValue('herdr-collie.canFocusBack')).to.equal(false);
        expect(getLastContextValue('herdr-collie.canFocusForward')).to.equal(true);

        // 6. Session switch while awaiting getSnapshot aborts cleanly before attach
        let resolveSnap: ((s: any) => void) | undefined;
        let markSnapRequested: (() => void) | undefined;
        const snapRequested = new Promise<void>(r => { markSnapRequested = r; });
        registerSessionCommands(fakeContext, createMockCommandContext({
            getActiveSidebarSession: () => activeSession,
            getSocketClient: () => ({
                isConnected: true,
                getSnapshot: () => {
                    markSnapRequested?.();
                    return new Promise(r => { resolveSnap = r; });
                }
            } as any),
            focusHistory,
            openOrAttachTerminal: async (target: string, isAgent: boolean, label: string, session: string, wsId?: string, tabId?: string) => {
                attachCalls.push({ target, isAgent, label, session, wsId, tabId });
                return true;
            }
        }));

        const prevAttachCount = attachCalls.length;
        const raceForward = registeredHandlers.get('herdr-collie.focusHistoryForward')!();
        await snapRequested;
        activeSession = 'other-session';
        resolveSnap?.(liveSnapshot);
        await raceForward;
        expect(attachCalls).to.have.lengthOf(prevAttachCount);
        expect(focusHistory.isNavigatingProgrammatically('vscode')).to.be.false;

        // 7. attach returning false releases programmatic lock without crashing
        activeSession = 'vscode';
        attachReturnValue = false;
        registerSessionCommands(fakeContext, createMockCommandContext({
            getActiveSidebarSession: () => activeSession,
            getSocketClient: () => ({ isConnected: false } as any),
            focusHistory,
            openOrAttachTerminal: async () => attachReturnValue
        }));
        await registeredHandlers.get('herdr-collie.focusHistoryForward')!();
        expect(focusHistory.isNavigatingProgrammatically('vscode')).to.be.false;
    });

    it('wires Peek action commands (refresh, changeLines, reply, approve, deny, acknowledge, focus) with URI fallback, dispatch routing, deferred refresh, and Restricted Mode guards', async () => {
        const fakeContext = { subscriptions: [] } as any;
        let activeSession = 'vscode';
        let readCounter = 0;
        const readLineArgs: string[] = [];

        (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            readCounter++;
            const linesIdx = args.indexOf('--lines');
            if (linesIdx >= 0) {
                readLineArgs.push(args[linesIdx + 1]);
            }
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(null, `peek output #${readCounter}`, '');
            return {} as any;
        };

        const peekProvider = new AgentPeekProvider();
        mockVscode.workspace.registerTextDocumentContentProvider('herdr-peek', peekProvider);
        const focusHistory = new FocusHistory();

        const keyActionCalls: Array<{ agentId: string; keys: string[]; sessionName?: string }> = [];
        const replyInputCalls: Array<{ agentId: string; text: string; keys?: string[]; sessionName?: string }> = [];
        const promptCalls: Array<{ agentId: string; prompt: string; cwd?: string; sessionName?: string }> = [];
        const ackedAgents: string[] = [];
        const refreshCalls: any[] = [];
        const attachCalls: any[] = [];
        const errorMessages: string[] = [];
        let dispatchSuccess = true;
        let enrichedAgents: any[] = [
            {
                id: 'w1:p1',
                name: 'claude',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                blockedKind: 'permission',
                workspaceId: 'w1',
                workspaceLabel: 'auth',
                workspaceCwd: '/repo/auth',
                unacknowledged: true,
                unacknowledgedReason: 'done'
            }
        ];

        const origShowError = mockVscode.window.showErrorMessage;
        const origShowQuickPick = mockVscode.window.showQuickPick;
        (mockVscode.window as any).showErrorMessage = async (msg: string, ...items: any[]) => {
            errorMessages.push(msg);
            return await origShowError(msg, ...items);
        };

        try {
            registerSessionCommands(fakeContext, createMockCommandContext({
                getActiveSidebarSession: () => activeSession,
                refreshAllProviders: (opts?: any) => { refreshCalls.push(opts); },
                agentPeekProvider: peekProvider,
                focusHistory,
                openOrAttachTerminal: async (target: string, isAgent: boolean, displayLabel: string, targetSession: string, targetWorkspaceId?: string) => {
                    attachCalls.push({ target, isAgent, displayLabel, targetSession, targetWorkspaceId });
                    focusHistory.recordCollieAttach({
                        sessionName: targetSession,
                        target,
                        isAgent,
                        displayLabel,
                        workspaceId: targetWorkspaceId
                    });
                    return true;
                },
                agentHUD: {
                    acknowledgeAgent: (id: string) => {
                        ackedAgents.push(id);
                        enrichedAgents = enrichedAgents.map(a => a.id === id ? { ...a, unacknowledged: false } : a);
                        return true;
                    },
                    acknowledgeWorkspace: () => false,
                    acknowledgeAllAgents: () => false,
                    jumpToNextAttention: async () => undefined,
                    getUnacknowledgedAgents: () => [],
                    getLatestEnrichedAgents: () => enrichedAgents,
                    sendKeyActionToAgent: async (agentId: string, keys: string[], sessionName?: string) => {
                        keyActionCalls.push({ agentId, keys, sessionName });
                        return dispatchSuccess;
                    },
                    sendReplyInputToAgent: async (agentId: string, text: string, keys?: string[], sessionName?: string) => {
                        replyInputCalls.push({ agentId, text, keys, sessionName });
                        return dispatchSuccess;
                    },
                    sendPromptToAgentPublic: async (agentId: string, prompt: string, cwd?: string, sessionName?: string) => {
                        promptCalls.push({ agentId, prompt, cwd, sessionName });
                        return dispatchSuccess;
                    }
                } as any
            }));

            peekProvider.syncAgentMetadata('vscode', enrichedAgents);
            await peekProvider.openPeek('w1:p1', 'vscode', 50);
            const canonicalUri = buildAgentPeekUri('vscode', 'w1:p1');

            const scheduledRefreshCalls: Array<{ uri: string; delayMs?: number }> = [];
            const origScheduleDeferred = peekProvider.scheduleDeferredRefresh.bind(peekProvider);
            peekProvider.scheduleDeferredRefresh = (uri: any, delayMs?: number) => {
                scheduledRefreshCalls.push({ uri: uri.toString(), delayMs });
                origScheduleDeferred(uri, 10);
            };

            const refreshCmd = registeredHandlers.get('herdr-collie.refreshPeekOutput')!;
            const linesCmd = registeredHandlers.get('herdr-collie.changePeekLines')!;
            const replyCmd = registeredHandlers.get('herdr-collie.replyFromPeek')!;
            const approveCmd = registeredHandlers.get('herdr-collie.approveFromPeek')!;
            const denyCmd = registeredHandlers.get('herdr-collie.denyFromPeek')!;
            const ackCmd = registeredHandlers.get('herdr-collie.acknowledgeFromPeek')!;
            const focusCmd = registeredHandlers.get('herdr-collie.focusFromPeek')!;

            // 1. Restricted Mode guards all Peek action commands
            mockVscode.workspace.isTrusted = false;
            mockState.workspaceTrustRequestResponse = false;
            await refreshCmd(canonicalUri);
            await linesCmd(canonicalUri, 200);
            await replyCmd(canonicalUri);
            await approveCmd(canonicalUri);
            await denyCmd(canonicalUri);
            await ackCmd(canonicalUri);
            await focusCmd(canonicalUri);
            expect(mockState.requestWorkspaceTrustCalls).to.have.lengthOf(7);
            expect(keyActionCalls).to.be.empty;

            // 2. Refresh & ChangeLines (both explicit CodeLens arg and QuickPick via activeTextEditor fallback)
            mockVscode.workspace.isTrusted = true;
            // activeTextEditor was set by showTextDocument during openPeek
            await refreshCmd();
            expect(readLineArgs).to.deep.equal(['50', '50']);

            await linesCmd(canonicalUri, 200);
            expect(peekProvider.getCachedState(canonicalUri as any)?.lines).to.equal(200);
            expect(readLineArgs).to.deep.equal(['50', '50', '200']);

            let quickPickSeenItems: any[] = [];
            (mockVscode.window as any).showQuickPick = async (items: any[]) => {
                quickPickSeenItems = items;
                return items.find(i => i.lines === 500);
            };
            await linesCmd(); // undefined args -> activeTextEditor fallback + QuickPick
            expect(quickPickSeenItems.map(i => i.lines)).to.deep.equal([50, 200, 500]);
            expect(quickPickSeenItems.find(i => i.lines === 200)?.description).to.equal('Current');
            expect(peekProvider.getCachedState(canonicalUri as any)?.lines).to.equal(500);
            mockVscode.window.showQuickPick = origShowQuickPick;

            // 3. replyFromPeek routes blocked agent via sendReplyInputToAgent & schedules 400ms deferred refresh
            mockState.inputBoxResponse = 'yes, run tests';
            await replyCmd();
            expect(replyInputCalls).to.deep.equal([
                { agentId: 'w1:p1', text: 'yes, run tests', keys: ['enter'], sessionName: 'vscode' }
            ]);
            expect(promptCalls).to.be.empty;
            expect(scheduledRefreshCalls).to.deep.equal([{ uri: canonicalUri.toString(), delayMs: 400 }]);

            // 4. replyFromPeek routes non-blocked agent via sendPromptToAgentPublic
            enrichedAgents = [{
                ...enrichedAgents[0],
                status: 'working',
                statusType: 'working',
                isWorking: true,
                isBlocked: false,
                blockedKind: undefined
            }];
            peekProvider.syncAgentMetadata('vscode', enrichedAgents);
            mockState.inputBoxResponse = 'summarize changes';
            await replyCmd(canonicalUri.toString()); // Also verifies string URI argument resolution
            expect(promptCalls).to.deep.equal([
                { agentId: 'w1:p1', prompt: 'summarize changes', cwd: '/repo/auth', sessionName: 'vscode' }
            ]);

            // 5. approveFromPeek & denyFromPeek send ['y','enter'] and ['n','enter']
            await approveCmd(canonicalUri);
            await denyCmd(canonicalUri);
            expect(keyActionCalls).to.deep.equal([
                { agentId: 'w1:p1', keys: ['y', 'enter'], sessionName: 'vscode' },
                { agentId: 'w1:p1', keys: ['n', 'enter'], sessionName: 'vscode' }
            ]);

            // 6. Never report false success on false return, and do not schedule deferred refresh on failure
            dispatchSuccess = false;
            const deferredCountBeforeFailure = scheduledRefreshCalls.length;
            await approveCmd(canonicalUri);
            await replyCmd(canonicalUri);
            expect(errorMessages.length).to.be.greaterThanOrEqual(2);
            expect(scheduledRefreshCalls).to.have.lengthOf(deferredCountBeforeFailure);
            dispatchSuccess = true;

            // 7. acknowledgeFromPeek updates HUD in active session & shows info on cross-session
            await ackCmd(canonicalUri);
            expect(ackedAgents).to.deep.equal(['w1:p1']);
            expect(refreshCalls.length).to.be.greaterThanOrEqual(1);
            expect(
                peekProvider.provideCodeLenses({ uri: canonicalUri } as any).map(l => l.command?.command)
            ).to.not.include('herdr-collie.acknowledgeFromPeek');

            const crossSessionUri = buildAgentPeekUri('other-session', 'w9:p1');
            await ackCmd(crossSessionUri);
            expect(ackedAgents).to.deep.equal(['w1:p1']); // unchanged
            expect(mockState.lastInformationMessage?.message).to.include('other-session');

            // 8. focusFromPeek delegates to openOrAttachTerminal so FocusHistory records it
            await focusCmd(canonicalUri);
            expect(attachCalls).to.deep.equal([
                {
                    target: 'w1:p1',
                    isAgent: true,
                    displayLabel: 'claude [auth]',
                    targetSession: 'vscode',
                    targetWorkspaceId: 'w1'
                }
            ]);
            expect(focusHistory.getEntries('vscode').map(e => e.target)).to.deep.equal(['w1:p1']);
        } finally {
            mockVscode.window.showErrorMessage = origShowError;
            mockVscode.window.showQuickPick = origShowQuickPick;
            peekProvider.dispose();
        }
    });

    it('handles missing optional FocusHistory / AgentPeekProvider cleanly in isolated CommandContext', async () => {
        const fakeContext = { subscriptions: [] } as any;
        registerSessionCommands(fakeContext, createMockCommandContext());

        await registeredHandlers.get('herdr-collie.focusHistoryBack')!();
        await registeredHandlers.get('herdr-collie.focusHistoryForward')!();
        await registeredHandlers.get('herdr-collie.showFocusHistory')!();
        await registeredHandlers.get('herdr-collie.refreshPeekOutput')!(buildAgentPeekUri('vscode', 'w1:p1'));
        await registeredHandlers.get('herdr-collie.changePeekLines')!(buildAgentPeekUri('vscode', 'w1:p1'), 200);
        await registeredHandlers.get('herdr-collie.acknowledgeFromPeek')!(buildAgentPeekUri('vscode', 'w1:p1'));
        await registeredHandlers.get('herdr-collie.focusFromPeek')!(buildAgentPeekUri('vscode', 'w1:p1'));
    });

    it('recordNonProgrammaticCollieAttach cancels pending FocusHistoryCoordinator debounce before recording so stale snapshots cannot clobber new attaches', async () => {
        const focusHistory = new FocusHistory();
        const coordinator = new FocusHistoryCoordinator(focusHistory, 25);
        let contextSynced = 0;

        try {
            // Seed initial focus and schedule a stale snapshot debounce for ws-old:p1
            focusHistory.recordCollieAttach({
                sessionName: 'vscode',
                target: 'ws-old:p1',
                isAgent: true,
                displayLabel: 'claude [old]',
                workspaceId: 'ws-old'
            }, 1000);
            coordinator.scheduleSnapshot(
                {
                    focused_workspace_id: 'ws-other',
                    focused_pane_id: 'ws-other:p1',
                    workspaces: [{ workspace_id: 'ws-other', label: 'other' }]
                },
                [
                    {
                        id: 'ws-other:p1',
                        name: 'codex',
                        status: 'working',
                        statusType: 'working',
                        statusIcon: '🟢',
                        isWorking: true,
                        isBlocked: false,
                        workspaceId: 'ws-other',
                        workspaceLabel: 'other'
                    }
                ],
                'vscode'
            );
            expect(coordinator.hasPending('vscode')).to.be.true;

            // User clicks workspace ws-new in Collie sidebar -> must cancel pending ws-other:p1 timer
            const recorded = recordNonProgrammaticCollieAttach({
                focusHistory,
                focusHistoryCoordinator: coordinator,
                target: 'ws-new',
                isAgent: false,
                displayLabel: 'new',
                targetSession: 'vscode',
                activeSidebarSession: 'vscode',
                onRecordedActiveSession: () => { contextSynced++; }
            });
            expect(recorded).to.be.true;
            expect(contextSynced).to.equal(1);
            expect(coordinator.hasPending('vscode')).to.be.false;

            // Wait past the 25ms settle window -> stale ws-other:p1 must NOT have fired onto ws-new
            await new Promise(resolve => setTimeout(resolve, 60));
            const entries = focusHistory.getEntries('vscode');
            expect(entries.map(e => e.target)).to.deep.equal(['ws-old:p1', 'ws-new']);
            expect(entries[1].coalescedFromWorkspaceId).to.equal('ws-new');
        } finally {
            coordinator.dispose();
        }
    });

    it('peekAgentOutput rejects traversal/bare-% targets, falls back on snapshot rejection, and focus history reconciles shifted indices and aborted attaches', async () => {
        const fakeContext = { subscriptions: [] } as any;
        const focusHistory = new FocusHistory();
        let attachShouldSucceed = false;
        const attachCalls: any[] = [];
        let markQuickPickOpened: (() => void) | undefined;
        const quickPickOpened = new Promise<void>((resolve) => { markQuickPickOpened = resolve; });
        let resolveQuickPick: ((val: any) => void) | undefined;

        const origShowQuickPick = mockVscode.window.showQuickPick;
        const peekProviderCalls: string[] = [];

        focusHistory.recordCollieAttach({
            sessionName: 'vscode',
            target: 'ws-1:p1',
            isAgent: true,
            displayLabel: 'Worker 1',
            workspaceId: 'ws-1'
        }, 100);
        focusHistory.recordCollieAttach({
            sessionName: 'vscode',
            target: 'ws-2:p1',
            isAgent: true,
            displayLabel: 'Worker 2',
            workspaceId: 'ws-2'
        }, 200);
        focusHistory.recordCollieAttach({
            sessionName: 'vscode',
            target: 'ws-3:p1',
            isAgent: true,
            displayLabel: 'Worker 3',
            workspaceId: 'ws-3'
        }, 300);

        registerSessionCommands(fakeContext, createMockCommandContext({
            getSocketClient: () => ({
                isConnected: true,
                getSnapshot: async () => { throw new Error('snapshot error'); }
            } as any),
            openOrAttachTerminal: async (...args: any[]) => {
                attachCalls.push(args);
                return attachShouldSucceed;
            },
            agentHUD: {
                acknowledgeAgent: () => true,
                acknowledgeWorkspace: () => true,
                acknowledgeAllAgents: () => true,
                jumpToNextAttention: async () => undefined,
                getUnacknowledgedAgents: () => [],
                getLatestEnrichedAgents: () => [
                    {
                        id: 'ws-1:p1',
                        name: 'Fallback Agent',
                        status: 'idle',
                        statusType: 'idle',
                        statusIcon: '🟡',
                        isWorking: false,
                        isBlocked: false
                    } as any
                ]
            } as any,
            focusHistory,
            agentPeekProvider: {
                openPeek: async (id: string) => { peekProviderCalls.push(id); return true; },
                refreshPeek: async () => true,
                setPeekLines: async () => true,
                getCachedState: () => undefined,
                syncAgentMetadata: () => {},
                scheduleDeferredRefresh: () => {}
            } as any
        }));

        try {
            // 1. peekAgentOutput rejects traversal and bare-% IDs without invoking openPeek
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!('../evil');
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!('agent%1');
            expect(peekProviderCalls).to.be.empty;

            // 2. peekAgentOutput recovers via getLatestEnrichedAgents when getSnapshot rejects
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!();
            expect(peekProviderCalls).to.deep.equal(['ws-1:p1']);

            // 3. focusHistoryBack rolls back cursor when openOrAttachTerminal returns false
            attachShouldSucceed = false;
            expect(focusHistory.getSummary('vscode').cursor).to.equal(2);
            await registeredHandlers.get('herdr-collie.focusHistoryBack')!();
            expect(attachCalls).to.have.lengthOf(1);
            expect(focusHistory.getSummary('vscode').cursor).to.equal(2);
            expect(focusHistory.isNavigatingProgrammatically('vscode')).to.be.false;

            // 4. showFocusHistory reconciles target identity when stack shifts while QuickPick is open
            attachShouldSucceed = true;
            (mockVscode.window as any).showQuickPick = (items: any[]) => {
                const worker1Item = items.find((item) => item.entrySnapshot?.target === 'ws-1:p1');
                markQuickPickOpened?.();
                return new Promise((resolve) => { resolveQuickPick = () => resolve(worker1Item); });
            };
            const showPromise = registeredHandlers.get('herdr-collie.showFocusHistory')!();
            await quickPickOpened;

            // Mutate stack while QuickPick is open (push ws-4:p1 after Back moves cursor from 2 -> 1, truncating ws-3:p1 and shifting indices)
            focusHistory.navigate('back', 'vscode');
            focusHistory.recordCollieAttach({
                sessionName: 'vscode',
                target: 'ws-4:p1',
                isAgent: true,
                displayLabel: 'Worker 4',
                workspaceId: 'ws-4'
            }, 400);

            resolveQuickPick?.(undefined);
            await showPromise;
            expect(attachCalls[attachCalls.length - 1][0]).to.equal('ws-1:p1');
            expect(focusHistory.getSummary('vscode').cursor).to.equal(0);
        } finally {
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
        }
    });

    it('resolveWorkspaceIdForPath in removeWorktree prefers exact/subpath worktree workspace over ancestor main repo and populates cwd via pane list fallback', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtPath = path.join(mainRepoDir, '.worktrees', 'feat-nested-close');
        await createWorktree(mainRepoDir, 'feat/nested-close', wtPath, 'main');
        const wtSubdir = path.join(wtPath, 'packages', 'sub');
        fs.mkdirSync(wtSubdir, { recursive: true });

        const realExecFile = cp.execFile;
        const herdrCalls: string[][] = [];
        let socketConnected = true;
        let snapshotData: any = {
            workspaces: [
                { workspace_id: 'ws-main', label: 'main' },
                { workspace_id: 'ws-sub', label: 'sub' },
                { workspace_id: 'ws-wt', label: 'feat/nested-close' }
            ],
            panes: [
                { pane_id: 'p-main', workspace_id: 'ws-main', cwd: mainRepoDir },
                { pane_id: 'p-sub', workspace_id: 'ws-sub', cwd: wtSubdir },
                { pane_id: 'p-wt', workspace_id: 'ws-wt', cwd: wtPath }
            ]
        };
        let cliPanes: Array<{ pane_id: string; workspace_id: string; cwd: string }> = [];

        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            if (file === 'herdr') {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                herdrCalls.push(args);
                if (args.includes('workspace') && args.includes('list')) {
                    callback?.(null, JSON.stringify({
                        workspaces: [
                            { workspace_id: 'ws-main', label: 'main' },
                            { workspace_id: 'ws-wt-cli', label: 'feat/nested-close' }
                        ]
                    }), '');
                    return {} as any;
                }
                if (args.includes('pane') && args.includes('list')) {
                    callback?.(null, JSON.stringify({ panes: cliPanes }), '');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        const fakeContext = { subscriptions: [] } as any;
        registerWorktreeCommands(fakeContext, createMockCommandContext({
            resolveMainRepoRoot: async () => mainRepoDir,
            getSocketClient: () => ({
                isConnected: socketConnected,
                getSnapshot: async () => snapshotData
            } as any)
        }));

        // 1. Connected snapshot: ancestor mainRepoDir appears first, nested wtSubdir second, exact wtPath third -> must close ws-wt
        mockState.warningMessageResponse = 'Remove Worktree';
        await registeredHandlers.get('herdr-collie.removeWorktree')!();
        let closeCalls = herdrCalls.filter(a => a.includes('workspace') && a.includes('close'));
        expect(closeCalls).to.have.lengthOf(1);
        expect(closeCalls[0]).to.deep.equal(['--session', 'vscode', 'workspace', 'close', 'ws-wt']);
        expect(fs.existsSync(wtPath)).to.be.false;

        // 2. CLI fallback: workspace list omits cwd, pane list supplies cwd; ancestor ws-main must NOT match, ws-wt-cli must match
        const wtPath2 = path.join(mainRepoDir, '.worktrees', 'feat-cli-pane-list');
        await createWorktree(mainRepoDir, 'feat/cli-pane-list', wtPath2, 'main');
        herdrCalls.length = 0;
        socketConnected = false;
        cliPanes = [
            { pane_id: 'p-main', workspace_id: 'ws-main', cwd: mainRepoDir },
            { pane_id: 'p-wt-cli', workspace_id: 'ws-wt-cli', cwd: wtPath2 }
        ];
        await registeredHandlers.get('herdr-collie.removeWorktree')!();
        expect(herdrCalls.some(a => a.includes('pane') && a.includes('list'))).to.be.true;
        closeCalls = herdrCalls.filter(a => a.includes('workspace') && a.includes('close'));
        expect(closeCalls).to.have.lengthOf(1);
        expect(closeCalls[0]).to.deep.equal(['--session', 'vscode', 'workspace', 'close', 'ws-wt-cli']);
        expect(fs.existsSync(wtPath2)).to.be.false;

        // 3. Ancestor-only workspace in snapshot/CLI must NOT be closed when worktree has no matching workspace
        const wtPath3 = path.join(mainRepoDir, '.worktrees', 'feat-no-ws');
        await createWorktree(mainRepoDir, 'feat/no-ws', wtPath3, 'main');
        herdrCalls.length = 0;
        socketConnected = true;
        snapshotData = {
            workspaces: [{ workspace_id: 'ws-main', label: 'main' }],
            panes: [{ pane_id: 'p-main', workspace_id: 'ws-main', cwd: mainRepoDir }]
        };
        cliPanes = [{ pane_id: 'p-main', workspace_id: 'ws-main', cwd: mainRepoDir }];
        await registeredHandlers.get('herdr-collie.removeWorktree')!();
        closeCalls = herdrCalls.filter(a => a.includes('workspace') && a.includes('close'));
        expect(closeCalls).to.be.empty;
        expect(fs.existsSync(wtPath3)).to.be.false;
    });

    it('captures active sidebar session before modal/input prompts in renameWorkspace, closeWorkspace, and removeWorktree', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtPath = resolveWorktreePath(mainRepoDir, 'feat/session-race', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(mainRepoDir, 'feat/session-race', wtPath, 'main');
        const nonWorktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-nonwt-'));
        tempDirs.push(nonWorktreeDir);

        let activeSession = 'sess-a';
        const herdrCalls: string[][] = [];
        const realExecFile = cp.execFile;
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            if (file === 'herdr') {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                herdrCalls.push(args);
                if (args.includes('workspace') && args.includes('list')) {
                    callback?.(null, JSON.stringify({
                        workspaces: [{ workspace_id: 'ws-race-wt', label: 'feat/session-race' }]
                    }), '');
                    return {} as any;
                }
                if (args.includes('pane') && args.includes('list')) {
                    callback?.(null, JSON.stringify({
                        panes: [{ pane_id: 'p-race', workspace_id: 'ws-race-wt', cwd: wtPath }]
                    }), '');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        const fakeContext = { subscriptions: [] } as any;
        const cmdCtx = createMockCommandContext({
            getActiveSidebarSession: () => activeSession,
            resolveMainRepoRoot: async () => mainRepoDir,
            getSocketClient: () => ({
                isConnected: true,
                getSnapshot: async () => ({
                    workspaces: [{ workspace_id: 'ws-wrong-session', label: 'wrong' }],
                    panes: [{ pane_id: 'p-wrong', workspace_id: 'ws-wrong-session', cwd: wtPath }]
                })
            } as any)
        });
        registerSessionCommands(fakeContext, cmdCtx);
        registerWorktreeCommands(fakeContext, cmdCtx);

        const origShowInputBox = mockVscode.window.showInputBox;
        const origShowWarning = mockVscode.window.showWarningMessage;
        try {
            // 1. renameWorkspace switches session while showInputBox is open
            (mockVscode.window as any).showInputBox = async () => {
                activeSession = 'sess-b';
                return 'Renamed Workspace';
            };
            await registeredHandlers.get('herdr-collie.renameWorkspace')!({ rawId: 'ws-1', label: 'Old' });
            expect(herdrCalls[0]).to.deep.equal(['--session', 'sess-a', 'workspace', 'rename', 'ws-1', 'Renamed Workspace']);

            // 2. closeWorkspace switches session while showWarningMessage is open
            herdrCalls.length = 0;
            activeSession = 'sess-a';
            (mockVscode.window as any).showWarningMessage = async (_msg: string, _opts: any, btn: string) => {
                activeSession = 'sess-b';
                return btn;
            };
            await registeredHandlers.get('herdr-collie.closeWorkspace')!({ rawId: 'ws-2', label: 'WS 2' });
            expect(herdrCalls[0]).to.deep.equal(['--session', 'sess-a', 'workspace', 'close', 'ws-2']);

            // 3. removeWorktree (non-linked worktree branch) switches session while showWarningMessage is open
            herdrCalls.length = 0;
            activeSession = 'sess-a';
            await registeredHandlers.get('herdr-collie.removeWorktree')!({
                cwd: nonWorktreeDir,
                rawId: 'ws-nonwt',
                label: 'NonWorktree'
            });
            expect(herdrCalls[0]).to.deep.equal(['--session', 'sess-a', 'workspace', 'close', 'ws-nonwt']);

            // 4. removeWorktree (linked worktree via Command Palette) switches session while showWarningMessage is open
            // Must NOT read snapshot from switched sess-b socket; must query CLI and close with captured sess-a
            herdrCalls.length = 0;
            activeSession = 'sess-a';
            await registeredHandlers.get('herdr-collie.removeWorktree')!();
            expect(herdrCalls.some(a => a[1] === 'sess-b')).to.be.false;
            expect(herdrCalls).to.deep.include(['--session', 'sess-a', 'workspace', 'list']);
            expect(herdrCalls).to.deep.include(['--session', 'sess-a', 'pane', 'list']);
            expect(herdrCalls).to.deep.include(['--session', 'sess-a', 'workspace', 'close', 'ws-race-wt']);
            expect(fs.existsSync(wtPath)).to.be.false;
        } finally {
            (mockVscode.window as any).showInputBox = origShowInputBox;
            (mockVscode.window as any).showWarningMessage = origShowWarning;
        }
    });

    it('herdr-collie.removeWorktree clears activeReviewTarget even when worktreePath uses a symlink alias', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtPath = resolveWorktreePath(mainRepoDir, 'feat/symlink-review-clear', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(mainRepoDir, 'feat/symlink-review-clear', wtPath, 'main');

        const symlinkDir = path.join(path.dirname(wtPath), `symlink-${path.basename(wtPath)}`);
        fs.symlinkSync(wtPath, symlinkDir, process.platform === 'win32' ? 'junction' : undefined);
        tempDirs.push(symlinkDir);

        let clearedTarget: any = 'NOT_CALLED';
        let updatedDescriptions = 0;
        const fakeContext = { subscriptions: [] } as any;
        registerWorktreeCommands(fakeContext, createMockCommandContext({
            reviewChangesProvider: {
                getReviewTarget: () => ({
                    kind: 'worktree',
                    worktreePath: symlinkDir,
                    repoRoot: mainRepoDir,
                    branchName: 'feat/symlink-review-clear',
                    baseBranch: 'main',
                    label: 'feat/symlink-review-clear'
                }),
                setReviewTarget: (val: any) => { clearedTarget = val; }
            } as any,
            updateTreeViewDescriptions: () => { updatedDescriptions++; }
        }));

        mockState.warningMessageResponse = 'Remove Worktree';
        await registeredHandlers.get('herdr-collie.removeWorktree')!({
            cwd: wtPath,
            label: 'feat/symlink-review-clear'
        });

        expect(fs.existsSync(wtPath)).to.be.false;
        expect(clearedTarget).to.be.null;
        expect(updatedDescriptions).to.equal(1);
    });

    it('herdr-collie.sendContext sends full file line range (1..lineCount) when selection is empty', async () => {
        const repoDir = await createTempGitRepo('main');
        const filePath = path.join(repoDir, 'sample.ts');
        const content = 'line 1\nline 2\nline 3\nline 4';
        fs.writeFileSync(filePath, content, 'utf8');
        (mockVscode.workspace as any).workspaceFolders = [{ uri: MockUri.file(repoDir) }];
        (mockVscode.window as any).activeTextEditor = {
            document: {
                uri: MockUri.file(filePath),
                lineCount: 4,
                getText: () => content
            },
            selection: {
                isEmpty: true,
                start: { line: 2, character: 0 },
                end: { line: 2, character: 0 }
            }
        };

        const sentPrompts: string[] = [];
        const fakeContext = { subscriptions: [] } as any;
        registerContextCommands(fakeContext, createMockCommandContext({
            sendToHerdr: async (richText) => {
                sentPrompts.push(richText);
                return true;
            }
        }));

        await registeredHandlers.get('herdr-collie.sendContext')!();
        expect(sentPrompts).to.have.lengthOf(1);
        expect(sentPrompts[0]).to.include('1-4');
    });

    it('herdr-collie.submitReview creates pre-review-submit checkpoint before dispatching (including crystallize) and skips stage/clipboard', async () => {
        const repoDir = await createTempGitRepo('main');
        const targetFile = path.join(repoDir, 'app.ts');
        fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf8');

        const controller = new HerdrReviewController();
        const changesProvider = new HerdrReviewChangesProvider(async () => repoDir, 'flat');
        const origShowQuickPick = mockVscode.window.showQuickPick;
        const realExecFile = cp.execFile;

        try {
            const events: string[] = [];
            (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                if (file === 'git' && args[0] === 'update-ref' && args[1]?.startsWith('refs/herdr/checkpoints/') && args[1]?.includes('pre-review-submit')) {
                    events.push('checkpoint:created');
                }
                return (realExecFile as any)(file, args, optionsOrCb, cb);
            };

            const fakeContext = { subscriptions: [] } as any;
            registerReviewCommands(fakeContext, createMockCommandContext({
                reviewController: controller,
                reviewChangesProvider: changesProvider,
                resolveMainRepoRoot: async () => repoDir,
                sendToHerdr: async () => {
                    events.push('agent:dispatched');
                    return true;
                }
            }));

            // 1. crystallize mode: checkpoint must be created BEFORE agent:dispatched and set as baseCheckpoint
            controller.addCommentFromEditor(MockUri.file(targetFile) as any, 1, 1, 'Rule fix', 'export const v = 1;', repoDir);
            (mockVscode.window as any).showQuickPick = async (items: any[]) => items.find(i => i.mode === 'crystallize');
            await registeredHandlers.get('herdr-collie.submitReview')!();
            expect(events).to.deep.equal(['checkpoint:created', 'agent:dispatched']);
            expect(changesProvider.getBaseCheckpoint()?.id).to.include('pre-review-submit');

            // 2. stage mode: must NOT create a checkpoint
            events.length = 0;
            changesProvider.setBaseCheckpoint(null);
            controller.addCommentFromEditor(MockUri.file(targetFile) as any, 1, 1, 'Stage only', 'export const v = 1;', repoDir);
            (mockVscode.window as any).showQuickPick = async (items: any[]) => items.find(i => i.mode === 'stage');
            await registeredHandlers.get('herdr-collie.submitReview')!();
            expect(events).to.deep.equal(['agent:dispatched']);
            expect(changesProvider.getBaseCheckpoint()).to.be.null;
        } finally {
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
            (cp as any).execFile = realExecFile;
            controller.dispose();
            changesProvider.dispose();
        }
    });

    it('passes preferredCwd from target file URI in fixDiagnosticWithAgent, fixTestWithAgent, and completeTodoWithAgent', async () => {
        const repoA = await createTempGitRepo('main');
        const repoB = await createTempGitRepo('main');
        const subDirB = path.join(repoB, 'src');
        fs.mkdirSync(subDirB, { recursive: true });
        const fileB = path.join(subDirB, 'target.ts');
        fs.writeFileSync(fileB, '// TODO: implement feature\nexport const broken: number = "oops";\n', 'utf8');
        const uriB = MockUri.file(fileB);

        const origOpenTextDocument = mockVscode.workspace.openTextDocument;
        const origShowQuickPick = mockVscode.window.showQuickPick;
        const pickedFirstAgents: string[] = [];

        (mockVscode.workspace as any).openTextDocument = async () => ({
            uri: uriB,
            lineCount: 2,
            getText: () => '// TODO: implement feature\nexport const broken: number = "oops";\n'
        });
        (mockVscode.window as any).showQuickPick = async (items: any[]) => {
            const agentItems = items.filter((i: any) => i.agent?.id);
            if (agentItems.length > 0) {
                pickedFirstAgents.push(agentItems[0].agent.id);
            }
            return undefined; // Cancel after inspecting agent ordering
        };

        const fakeSocket = {
            isConnected: true,
            getSnapshot: async () => ({
                workspaces: [
                    { workspace_id: 'w-a', label: 'repo-a', cwd: repoA },
                    { workspace_id: 'w-b', label: 'repo-b', cwd: repoB }
                ],
                panes: [
                    { pane_id: 'w-a:p1', name: 'agent-a', workspace_id: 'w-a', foreground_cwd: repoA, command: 'claude' },
                    { pane_id: 'w-b:p1', name: 'agent-b', workspace_id: 'w-b', foreground_cwd: repoB, command: 'claude' }
                ],
                agents: [
                    { pane_id: 'w-a:p1', name: 'agent-a', agent_status: 'idle', workspace_id: 'w-a' },
                    { pane_id: 'w-b:p1', name: 'agent-b', agent_status: 'idle', workspace_id: 'w-b' }
                ]
            })
        } as any;

        try {
            const fakeContext = { subscriptions: [] } as any;
            registerContextCommands(fakeContext, createMockCommandContext({
                getSocketClient: () => fakeSocket
            }));

            const fakeDiag = {
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } },
                severity: mockVscode.DiagnosticSeverity.Error,
                message: 'Type string is not assignable to type number'
            };

            await registeredHandlers.get('herdr-collie.fixDiagnosticWithAgent')!(uriB, fakeDiag);
            await registeredHandlers.get('herdr-collie.fixTestWithAgent')!(uriB, 'should work', 1, 'fix');
            await registeredHandlers.get('herdr-collie.completeTodoWithAgent')!(uriB, 'TODO', 'implement feature', 1);

            expect(pickedFirstAgents).to.deep.equal(['w-b:p1', 'w-b:p1', 'w-b:p1']);
        } finally {
            (mockVscode.workspace as any).openTextDocument = origOpenTextDocument;
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
        }
    });

    it('herdr-collie.createPullRequestFromWorktree ignores detached HEAD instead of treating HEAD as a branch name', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtPath = resolveWorktreePath(mainRepoDir, 'feat/detached-pr', 'sibling');
        tempDirs.push(wtPath);
        await createWorktree(mainRepoDir, 'feat/detached-pr', wtPath, 'main');
        await runGitCmd(['checkout', '--detach', 'HEAD'], wtPath);

        const quickPickTitles: string[] = [];
        const origShowQuickPick = mockVscode.window.showQuickPick;
        (mockVscode.window as any).showQuickPick = async (_items: any[], options?: any) => {
            if (options?.title) quickPickTitles.push(options.title);
            return undefined;
        };

        try {
            const fakeContext = { subscriptions: [] } as any;
            registerWorktreeCommands(fakeContext, createMockCommandContext({
                reviewChangesProvider: {
                    getReviewTarget: () => null
                } as any
            }));

            const handler = registeredHandlers.get('herdr-collie.createPullRequestFromWorktree')!;
            await handler({ cwd: wtPath, label: 'detached' });
            expect(quickPickTitles).to.be.empty;
            expect(mockState.lastInformationMessage?.message).to.equal('No active Git worktree branches found.');

            mockState.lastInformationMessage = undefined;
            await handler({ cwd: wtPath, branchName: 'HEAD', label: 'detached' });
            expect(quickPickTitles).to.be.empty;
            expect((mockState.lastInformationMessage as { message: string } | undefined)?.message).to.equal('No active Git worktree branches found.');
        } finally {
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
        }
    });

    it('herdr-collie.sendTerminalOutput avoids capturing activeTerminal selection when invoked on a non-active terminalArg', async () => {
        const origActiveTermDesc = Object.getOwnPropertyDescriptor(mockVscode.window, 'activeTerminal');
        const origExecuteCommand = mockVscode.commands.executeCommand;
        const origClipboard = mockVscode.env.clipboard;

        let clipboardText = 'initial';
        const events: string[] = [];
        const sentRecords: any[] = [];
        const sentPrompts: string[] = [];

        const activeTerm: any = {
            name: 'Active Shell',
            show: () => events.push('show:active')
        };
        const backgroundTerm: any = {
            name: 'Background Build',
            show: (preserveFocus?: boolean) => events.push(`show:background:${preserveFocus}`)
        };

        Object.defineProperty(mockVscode.window, 'activeTerminal', {
            configurable: true,
            get: () => activeTerm
        });
        mockVscode.env.clipboard = {
            readText: async () => clipboardText,
            writeText: async (text: string) => { clipboardText = text; }
        };
        (mockVscode.commands as any).executeCommand = async (cmd: string) => {
            events.push(`cmd:${cmd}`);
            if (cmd === 'workbench.action.terminal.copySelection') {
                clipboardText = events.some(e => e.startsWith('show:background:'))
                    ? 'background terminal output'
                    : 'WRONG active terminal selection';
            }
        };

        let latestExecForBg: any = {
            id: 'exec-bg',
            terminalName: 'Background Build',
            commandLine: 'npm run build',
            output: 'Build failed on line 10',
            exitCode: 1
        };

        try {
            const fakeContext = { subscriptions: [] } as any;
            registerContextCommands(fakeContext, createMockCommandContext({
                sendToHerdr: async (richText) => {
                    sentPrompts.push(richText);
                    return true;
                },
                terminalShellMonitor: {
                    getLatestExecution: (t?: any) => (t === backgroundTerm ? latestExecForBg : undefined),
                    sendExecutionRecord: async (rec: any) => { sentRecords.push(rec); }
                } as any
            }));

            const handler = registeredHandlers.get('herdr-collie.sendTerminalOutput')!;

            // Case 1: Non-active terminal has latestExecution -> sends it directly without copying activeTerminal selection
            await handler(backgroundTerm);
            expect(sentRecords).to.deep.equal([latestExecForBg]);
            expect(sentPrompts).to.be.empty;
            expect(events).to.be.empty;

            // Case 2: Non-active terminal has no latestExecution -> focuses backgroundTerm before clipboard fallback
            latestExecForBg = undefined;
            await handler(backgroundTerm);
            expect(events[0]).to.equal('show:background:false');
            expect(sentPrompts).to.have.lengthOf(1);
            expect(sentPrompts[0]).to.include('Background Build');
            expect(sentPrompts[0]).to.include('background terminal output');
            expect(sentPrompts[0]).to.not.include('WRONG active terminal selection');
        } finally {
            if (origActiveTermDesc) {
                Object.defineProperty(mockVscode.window, 'activeTerminal', origActiveTermDesc);
            } else {
                delete (mockVscode.window as any).activeTerminal;
            }
            mockVscode.commands.executeCommand = origExecuteCommand;
            mockVscode.env.clipboard = origClipboard;
        }
    });

    it('filterWorkspaces, clearWorkspaceFilter, filterAgents, and clearAgentFilter support live InputBox filtering, Escape revert, and context sync', async () => {
        const fakeSocket = { isConnected: false, getSnapshot: async () => null } as any;
        const wsProvider = new HerdrWorkspaceProvider('workspaces', fakeSocket, () => 'vscode');
        const agProvider = new HerdrWorkspaceProvider('agents', fakeSocket, () => 'vscode');
        const origCreateInputBox = (mockVscode.window as any).createInputBox;

        let activeInputBox: any;
        (mockVscode.window as any).createInputBox = () => {
            const changeListeners: Array<(v: string) => void> = [];
            const acceptListeners: Array<() => void> = [];
            const hideListeners: Array<() => void> = [];
            activeInputBox = {
                title: '',
                prompt: '',
                placeholder: '',
                value: '',
                onDidChangeValue: (cb: (v: string) => void) => { changeListeners.push(cb); return { dispose: () => {} }; },
                onDidAccept: (cb: () => void) => { acceptListeners.push(cb); return { dispose: () => {} }; },
                onDidHide: (cb: () => void) => { hideListeners.push(cb); return { dispose: () => {} }; },
                show: () => {},
                hide: () => { for (const cb of [...hideListeners]) cb(); },
                dispose: () => {},
                _emitChange: (v: string) => {
                    activeInputBox.value = v;
                    for (const cb of [...changeListeners]) cb(v);
                },
                _emitAccept: () => {
                    for (const cb of [...acceptListeners]) cb();
                }
            };
            return activeInputBox;
        };

        let descriptionUpdates = 0;
        const getLastContextValue = (key: string): boolean | undefined => {
            const matches = mockState.executedCommands.filter(
                c => c.command === 'setContext' && c.args[0] === key
            );
            return matches.length > 0 ? matches[matches.length - 1].args[1] : undefined;
        };

        try {
            const fakeContext = { subscriptions: [] } as any;
            registerSessionCommands(fakeContext, createMockCommandContext({
                workspaceProvider: wsProvider,
                agentProvider: agProvider,
                updateTreeViewDescriptions: () => { descriptionUpdates++; }
            }));

            // 1. Live filtering on workspaces + Enter accept (ignoreFocusOut prevents blur revert on sidebar click)
            const wsFilterPromise = registeredHandlers.get('herdr-collie.filterWorkspaces')!();
            await Promise.resolve();
            expect(activeInputBox.ignoreFocusOut).to.equal(true);
            activeInputBox._emitChange('back');
            expect(wsProvider.getFilterQuery()).to.equal('back');
            expect(getLastContextValue('herdr-collie.workspaceFilterActive')).to.equal(true);
            activeInputBox._emitAccept();
            await wsFilterPromise;
            expect(wsProvider.getFilterQuery()).to.equal('back');

            // 2. Escape reverts to previous filter ('back')
            const wsRevertPromise = registeredHandlers.get('herdr-collie.filterWorkspaces')!();
            await Promise.resolve();
            expect(activeInputBox.value).to.equal('back');
            activeInputBox._emitChange('temporary');
            expect(wsProvider.getFilterQuery()).to.equal('temporary');
            activeInputBox.hide(); // Simulate Escape without accept
            await wsRevertPromise;
            expect(wsProvider.getFilterQuery()).to.equal('back');

            // 2b. Invoking clearWorkspaceFilter while InputBox is open clears filter without reverting to previousQuery
            const wsClearWhileOpenPromise = registeredHandlers.get('herdr-collie.filterWorkspaces')!();
            await Promise.resolve();
            activeInputBox._emitChange('zzz');
            expect(wsProvider.getFilterQuery()).to.equal('zzz');
            registeredHandlers.get('herdr-collie.clearWorkspaceFilter')!();
            await wsClearWhileOpenPromise;
            expect(wsProvider.getFilterQuery()).to.equal('');
            expect(getLastContextValue('herdr-collie.workspaceFilterActive')).to.equal(false);

            // 2c. Re-entering filterWorkspaces while InputBox is already open preserves typed query instead of reverting
            const firstBoxPromise = registeredHandlers.get('herdr-collie.filterWorkspaces')!();
            await Promise.resolve();
            activeInputBox._emitChange('api');
            expect(wsProvider.getFilterQuery()).to.equal('api');
            const secondBoxPromise = registeredHandlers.get('herdr-collie.filterWorkspaces')!();
            await Promise.resolve();
            await firstBoxPromise;
            expect(wsProvider.getFilterQuery()).to.equal('api');
            expect(activeInputBox.value).to.equal('api');
            activeInputBox._emitAccept();
            await secondBoxPromise;
            expect(wsProvider.getFilterQuery()).to.equal('api');

            // 3. Clear workspace filter
            registeredHandlers.get('herdr-collie.clearWorkspaceFilter')!();
            expect(wsProvider.getFilterQuery()).to.equal('');
            expect(getLastContextValue('herdr-collie.workspaceFilterActive')).to.equal(false);

            // 4. Direct queryArg & clear for agents
            await registeredHandlers.get('herdr-collie.filterAgents')!('claude auth');
            expect(agProvider.getFilterQuery()).to.equal('claude auth');
            expect(getLastContextValue('herdr-collie.agentFilterActive')).to.equal(true);

            registeredHandlers.get('herdr-collie.clearAgentFilter')!();
            expect(agProvider.getFilterQuery()).to.equal('');
            expect(getLastContextValue('herdr-collie.agentFilterActive')).to.equal(false);
            expect(descriptionUpdates).to.be.greaterThan(0);

            // 5. Restricted Mode blocks filterWorkspaces / filterAgents when trust is denied
            mockVscode.workspace.isTrusted = false;
            mockState.workspaceTrustRequestResponse = false;
            await registeredHandlers.get('herdr-collie.filterWorkspaces')!('blocked-in-restricted');
            await registeredHandlers.get('herdr-collie.filterAgents')!('blocked-in-restricted');
            expect(wsProvider.getFilterQuery()).to.equal('');
            expect(agProvider.getFilterQuery()).to.equal('');
            expect(mockState.requestWorkspaceTrustCalls).to.have.lengthOf(2);
        } finally {
            if (origCreateInputBox !== undefined) {
                (mockVscode.window as any).createInputBox = origCreateInputBox;
            } else {
                delete (mockVscode.window as any).createInputBox;
            }
            wsProvider.dispose();
            agProvider.dispose();
        }
    });

    it('herdr-collie.selectReviewTarget uses longest-prefix agent matching for nested worktrees and marks active target across symlink aliases', async () => {
        const mainRepoDir = await createTempGitRepo('main');
        const wtParent = path.join(mainRepoDir, '.worktrees', 'feat-parent');
        const wtNested = path.join(wtParent, 'nested-wt');
        await createWorktree(mainRepoDir, 'feat/parent', wtParent, 'main');
        await createWorktree(mainRepoDir, 'feat/nested-review', wtNested, 'main');
        const nestedAppDir = path.join(wtNested, 'packages', 'app');
        fs.mkdirSync(nestedAppDir, { recursive: true });

        const symlinkWt = path.join(path.dirname(mainRepoDir), `sym-review-${path.basename(mainRepoDir)}`);
        fs.symlinkSync(wtNested, symlinkWt, process.platform === 'win32' ? 'junction' : undefined);
        tempDirs.push(symlinkWt);

        let quickPickItems: any[] = [];
        const origShowQuickPick = mockVscode.window.showQuickPick;
        (mockVscode.window as any).showQuickPick = async (items: any[]) => {
            quickPickItems = items;
            return undefined; // Inspect rendered QuickPick items without mutating
        };

        try {
            const fakeContext = { subscriptions: [] } as any;
            registerReviewCommands(fakeContext, createMockCommandContext({
                resolveMainRepoRoot: async () => mainRepoDir,
                getAgentItems: () => [{
                    id: 'w-nested:p1',
                    rawId: 'w-nested:p1',
                    label: 'nested-claude',
                    cwd: nestedAppDir
                } as any],
                reviewChangesProvider: {
                    getReviewTarget: () => ({
                        kind: 'worktree',
                        repoRoot: mainRepoDir,
                        worktreePath: symlinkWt,
                        branchName: 'feat/nested-review',
                        label: 'feat/nested-review'
                    }),
                    setReviewTarget: () => {}
                } as any
            }));

            await registeredHandlers.get('herdr-collie.selectReviewTarget')!();

            const parentItem = quickPickItems.find(i => i.targetKind === 'worktree' && i.branchName === 'feat/parent');
            const nestedItem = quickPickItems.find(i => i.targetKind === 'worktree' && i.branchName === 'feat/nested-review');

            expect(parentItem).to.exist;
            expect(nestedItem).to.exist;
            expect(parentItem.detail ?? '').to.not.include('nested-claude');
            expect(nestedItem.detail).to.include('nested-claude');
            expect(nestedItem.description).to.include('(active)');
        } finally {
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
        }
    });

    it('awaits execHerdr completion before resolving session commands and non-worktree removeWorktree', async () => {
        const nonWorktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-await-nonwt-'));
        tempDirs.push(nonWorktreeDir);
        const mainRepoDir = await createTempGitRepo('main');

        const events: string[] = [];
        const realExecFile = cp.execFile;
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            if (file === 'herdr') {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                setTimeout(() => {
                    events.push(`herdr:${args.slice(2, 4).join(':')}`);
                    callback?.(null, '', '');
                }, 25);
                return {} as any;
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        let refreshCount = 0;
        const fakeContext = { subscriptions: [] } as any;
        const cmdCtx = createMockCommandContext({
            resolveMainRepoRoot: async () => mainRepoDir,
            refreshAllProviders: () => { refreshCount++; }
        });
        registerSessionCommands(fakeContext, cmdCtx);
        registerWorktreeCommands(fakeContext, cmdCtx);

        // 1. createWorkspace
        events.length = 0;
        mockState.inputBoxResponse = 'New WS';
        await registeredHandlers.get('herdr-collie.createWorkspace')!();
        events.push('resolved');
        expect(events).to.deep.equal(['herdr:workspace:create', 'resolved']);

        // 2. renameWorkspace
        events.length = 0;
        mockState.inputBoxResponse = 'Renamed WS';
        await registeredHandlers.get('herdr-collie.renameWorkspace')!({ rawId: 'ws-1', label: 'Old' });
        events.push('resolved');
        expect(events).to.deep.equal(['herdr:workspace:rename', 'resolved']);

        // 3. closeWorkspace
        events.length = 0;
        mockState.warningMessageResponse = 'Close Workspace';
        await registeredHandlers.get('herdr-collie.closeWorkspace')!({ rawId: 'ws-1', label: 'WS 1' });
        events.push('resolved');
        expect(events).to.deep.equal(['herdr:workspace:close', 'resolved']);

        // 4. createTab
        events.length = 0;
        await registeredHandlers.get('herdr-collie.createTab')!({ rawId: 'ws-1' });
        events.push('resolved');
        expect(events).to.deep.equal(['herdr:tab:create', 'resolved']);

        // 5. closeTab
        events.length = 0;
        mockState.warningMessageResponse = 'Close Tab';
        await registeredHandlers.get('herdr-collie.closeTab')!({ tabId: 'tab-1', label: 'Tab 1' });
        events.push('resolved');
        expect(events).to.deep.equal(['herdr:tab:close', 'resolved']);

        // 6. removeWorktree (non-worktree close branch)
        events.length = 0;
        mockState.warningMessageResponse = 'Close Workspace';
        await registeredHandlers.get('herdr-collie.removeWorktree')!({
            cwd: nonWorktreeDir,
            rawId: 'ws-nonwt',
            label: 'NonWorktree'
        });
        events.push('resolved');
        expect(events).to.deep.equal(['herdr:workspace:close', 'resolved']);
        expect(refreshCount).to.equal(6);
    });

    it('supports favoriteWorkspace, unfavoriteWorkspace, toggleFavoriteWorkspace QuickPick, selectWorkspace ordering, and closeWorkspace cleanup', async () => {
        const favoritesStore = new WorkspaceFavoritesStore();
        let wsRefreshCalls = 0;
        let agentRefreshCalls = 0;
        const quickPickCaptured: any[][] = [];

        const origShowQuickPick = mockVscode.window.showQuickPick;
        (mockVscode.window as any).showQuickPick = async (items: any[]) => {
            quickPickCaptured.push(items);
            return items[0];
        };

        const realExecFile = cp.execFile;
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            if (file === 'herdr') {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, '', '');
                return {} as any;
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        const fakeContext = { subscriptions: [] } as any;
        const mockSocket: any = {
            isConnected: true,
            getSnapshot: async () => ({
                workspaces: [
                    { workspace_id: 'ws-1', label: 'alpha' },
                    { workspace_id: 'ws-2', label: 'beta' }
                ],
                panes: [
                    { pane_id: 'p1', workspace_id: 'ws-1', cwd: '/tmp/alpha' },
                    { pane_id: 'p2', workspace_id: 'ws-2', cwd: '/tmp/beta' }
                ],
                agents: []
            })
        };
        const currentWsItems: any[] = [
            { rawId: 'ws-1', label: 'alpha', cwd: '/tmp/alpha' },
            { rawId: 'ws-2', label: 'beta', cwd: '/tmp/beta' }
        ];
        const cmdCtx = createMockCommandContext({
            getSocketClient: () => mockSocket,
            workspaceFavorites: favoritesStore,
            workspaceProvider: {
                getCurrentItems: () => currentWsItems,
                refresh: () => { wsRefreshCalls++; }
            } as any,
            agentProvider: {
                refresh: () => { agentRefreshCalls++; }
            } as any
        });
        registerSessionCommands(fakeContext, cmdCtx);

        try {
            // 1. Star ws-2 directly
            await registeredHandlers.get('herdr-collie.favoriteWorkspace')!({ rawId: 'ws-2', label: 'beta' });
            expect(favoritesStore.isFavorite('vscode', 'ws-2')).to.be.true;
            expect(wsRefreshCalls).to.equal(1);
            expect(agentRefreshCalls).to.equal(1);

            // 2. selectWorkspace QuickPick puts favorite ws-2 first with $(star-full)
            await registeredHandlers.get('herdr-collie.selectWorkspace')!();
            expect(quickPickCaptured).to.have.lengthOf(1);
            expect(quickPickCaptured[0].map((i: any) => i.targetId)).to.deep.equal(['ws-2', 'ws-1']);
            expect(quickPickCaptured[0][0].label).to.include('$(star-full)');

            // 3. toggleFavoriteWorkspace without args opens QuickPick with ws-2 first and toggles it off
            await registeredHandlers.get('herdr-collie.toggleFavoriteWorkspace')!();
            expect(quickPickCaptured).to.have.lengthOf(2);
            expect(quickPickCaptured[1][0].workspaceId).to.equal('ws-2');
            expect(favoritesStore.isFavorite('vscode', 'ws-2')).to.be.false;

            // 4. Star ws-1, then closeWorkspace cleans up favorite entry
            await registeredHandlers.get('herdr-collie.favoriteWorkspace')!({ rawId: 'ws-1', label: 'alpha' });
            expect(favoritesStore.isFavorite('vscode', 'ws-1')).to.be.true;
            mockState.warningMessageResponse = 'Close Workspace';
            await registeredHandlers.get('herdr-collie.closeWorkspace')!({ rawId: 'ws-1', label: 'alpha' });
            expect(favoritesStore.isFavorite('vscode', 'ws-1')).to.be.false;

            // 5. unfavoriteWorkspace is idempotent
            await registeredHandlers.get('herdr-collie.unfavoriteWorkspace')!({ rawId: 'ws-1', label: 'alpha' });
            expect(favoritesStore.isFavorite('vscode', 'ws-1')).to.be.false;
        } finally {
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
            (cp as any).execFile = realExecFile;
        }
    });

    it('guards session switches during toggleFavoriteWorkspace QuickPick, suppresses no-op/cap false toasts, keeps multi-session CLI selectWorkspace favorites first, and cleans favorites on removeWorktree', async () => {
        const nonWorktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-fav-nonwt-'));
        tempDirs.push(nonWorktreeDir);
        const mainRepoDir = await createTempGitRepo('main');

        let activeSession = 'vscode';
        const favoritesStore = new WorkspaceFavoritesStore();
        await favoritesStore.setFavorite('work', 'w-work-fav', true);
        await favoritesStore.setFavorite('vscode', 'ws-nonwt', true);

        const statusMessages: string[] = [];
        let wsRefreshCalls = 0;
        let quickPickCalls = 0;
        const capturedSelectItems: any[] = [];
        const acknowledgedIds: string[] = [];

        const origShowQuickPick = mockVscode.window.showQuickPick;
        const origSetStatusBarMessage = (mockVscode.window as any).setStatusBarMessage;
        (mockVscode.window as any).setStatusBarMessage = (msg: string) => {
            statusMessages.push(msg);
            return { dispose: () => {} };
        };
        (mockVscode.window as any).showQuickPick = async (items: any[]) => {
            quickPickCalls++;
            if (quickPickCalls === 1) {
                // Simulate active session switching while toggleFavoriteWorkspace QuickPick is open
                activeSession = 'work';
                return items[0];
            }
            capturedSelectItems.push(...items);
            return undefined;
        };

        const realExecFile = cp.execFile;
        (cp as any).execFile = (file: string, args: string[], optionsOrCb?: any, cb?: any) => {
            if (file === 'herdr') {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (args[0] === 'session' && args[1] === 'list') {
                    callback?.(null, JSON.stringify({ sessions: [{ name: 'default', running: true }, { name: 'work', running: true }] }), '');
                    return {} as any;
                }
                const session = args[1];
                if (args[2] === 'workspace' && args[3] === 'list') {
                    // Delay 'work' (which has a favorite) so 'default' (no favorites) completes first
                    const delay = session === 'work' ? 25 : 0;
                    const payload = session === 'work'
                        ? { workspaces: [{ workspace_id: 'w-work-fav', label: 'work-fav' }, { workspace_id: 'w-work-reg', label: 'work-reg' }] }
                        : { workspaces: [{ workspace_id: 'w-def-1', label: 'def-1' }] };
                    setTimeout(() => callback?.(null, JSON.stringify(payload), ''), delay);
                    return {} as any;
                }
                if (args[2] === 'pane' || args[2] === 'agent') {
                    callback?.(null, JSON.stringify({ panes: [], agents: [] }), '');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            }
            return (realExecFile as any)(file, args, optionsOrCb, cb);
        };

        const fakeContext = { subscriptions: [] } as any;
        const cmdCtx = createMockCommandContext({
            getActiveSidebarSession: () => activeSession,
            getSocketClient: () => ({ isConnected: false }) as any,
            resolveMainRepoRoot: async () => mainRepoDir,
            workspaceFavorites: favoritesStore,
            workspaceProvider: {
                getCurrentItems: () => [{ rawId: 'ws-a', label: 'alpha', cwd: '/tmp/alpha' }],
                refresh: () => { wsRefreshCalls++; }
            } as any,
            agentProvider: { refresh: () => {} } as any,
            agentHUD: {
                acknowledgeAgent: (id: string) => { acknowledgedIds.push(id); },
                getUnacknowledgedAgents: () => []
            } as any
        });
        registerSessionCommands(fakeContext, cmdCtx);
        registerWorktreeCommands(fakeContext, cmdCtx);

        try {
            // 1. Session switch during QuickPick aborts without mutating favorites or emitting toast
            await registeredHandlers.get('herdr-collie.toggleFavoriteWorkspace')!();
            expect(favoritesStore.isFavorite('vscode', 'ws-a')).to.be.false;
            expect(favoritesStore.isFavorite('work', 'ws-a')).to.be.false;
            expect(wsRefreshCalls).to.equal(0);
            expect(statusMessages).to.be.empty;

            // 2. No-op favoriteWorkspace on already-favorited item suppresses redundant refresh & toast
            await registeredHandlers.get('herdr-collie.favoriteWorkspace')!({ rawId: 'w-work-fav', label: 'work-fav' });
            expect(wsRefreshCalls).to.equal(0);
            expect(statusMessages).to.be.empty;

            // 3. Multi-session CLI fallback selectWorkspace still places favorite 'w-work-fav' first even when its session finishes later
            await registeredHandlers.get('herdr-collie.selectWorkspace')!();
            expect(capturedSelectItems.map(i => i.targetId)).to.deep.equal(['w-work-fav', 'w-def-1', 'w-work-reg']);

            // 4. extractAgentTargetId must not truncate compound pane IDs via id.split(':')
            await registeredHandlers.get('herdr-collie.acknowledgeAgent')!({ id: 'w1:p1' });
            expect(acknowledgedIds).to.be.empty;

            // 5. removeWorktree non-worktree close branch cleans up favorite entry
            activeSession = 'vscode';
            mockState.warningMessageResponse = 'Close Workspace';
            await registeredHandlers.get('herdr-collie.removeWorktree')!({
                cwd: nonWorktreeDir,
                rawId: 'ws-nonwt',
                label: 'NonWorktree'
            });
            expect(favoritesStore.isFavorite('vscode', 'ws-nonwt')).to.be.false;
        } finally {
            (mockVscode.window as any).showQuickPick = origShowQuickPick;
            (mockVscode.window as any).setStatusBarMessage = origSetStatusBarMessage;
            (cp as any).execFile = realExecFile;
        }
    });
});
