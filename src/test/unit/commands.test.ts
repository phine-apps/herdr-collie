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
import { registerContextCommands } from '../../commands/contextCommands';
import { registerReviewCommands } from '../../commands/reviewCommands';
import { registerSessionCommands } from '../../commands/sessionCommands';
import { CommandContext } from '../../commands/types';
import { createWorktree, resolveWorktreePath, listGitWorktrees } from '../../worktreeManager';
import { HerdrReviewController, HerdrReviewChangesProvider, getDiffCacheDir } from '../../reviewManager';
import { resolveMainRepositoryRoot } from '../../gitContext';
import { runGitCmd } from '../../executors';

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
        return fs.realpathSync(repoDir);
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

            // Comments preserved and baseCheckpoint NOT created/advanced on cancel
            expect(controller.commentCount).to.equal(1);
            expect(changesProvider.getBaseCheckpoint()).to.be.null;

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
        const expectedResolvedWt = fs.realpathSync(wtPath);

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

    it('herdr-collie.peekAgentOutput and attachWorkspace auto-ack target agent/workspace in active session', async () => {
        const fakeContext = { subscriptions: [] } as any;
        const ackedAgents: string[] = [];
        const ackedWorkspaces: string[] = [];
        const refreshCalls: any[] = [];
        const outputLines: string[] = [];

        const origCreateOutputChannel = (mockVscode.window as any).createOutputChannel;
        (mockVscode.window as any).createOutputChannel = () => ({
            clear: () => {},
            appendLine: (line: string) => { outputLines.push(line); },
            show: () => {},
            dispose: () => {}
        });

        (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
            const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
            callback?.(null, 'recent output line', '');
            return {} as any;
        };

        try {
            registerSessionCommands(fakeContext, createMockCommandContext({
                getActiveSidebarSession: () => 'vscode',
                refreshAllProviders: (opts) => { refreshCalls.push(opts); },
                agentHUD: {
                    acknowledgeAgent: (id: string) => { ackedAgents.push(id); return true; },
                    acknowledgeWorkspace: (id: string) => { ackedWorkspaces.push(id); return true; },
                    acknowledgeAllAgents: () => false,
                    jumpToNextAttention: async () => undefined,
                    getUnacknowledgedAgents: () => []
                } as any
            }));

            // peekAgentOutput auto-acks targetAgent (object and primitive string / non-object safe guard)
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!({ rawId: 'pane-peek-1' });
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!('pane-peek-str');
            await registeredHandlers.get('herdr-collie.peekAgentOutput')!(123 as any);
            expect(outputLines.some(l => l.includes('recent output line'))).to.be.true;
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
            if (origCreateOutputChannel !== undefined) {
                (mockVscode.window as any).createOutputChannel = origCreateOutputChannel;
            } else {
                delete (mockVscode.window as any).createOutputChannel;
            }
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
});
