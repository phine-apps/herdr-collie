/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { mockVscode, resetMockState } from '../helpers/mockVscode';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import cp = require('child_process');
import { runGitCmd } from '../../executors';
import { safeRealPath } from '../../formatters';
import { createWorktree, listGitBranches, listGitWorktrees, removeWorktree, resolveWorktreePath } from '../../worktreeManager';
import {
    buildBestOfNPlan,
    buildImplementReviewPlan,
    executeBestOfNPlaybook,
    executeImplementReviewPlaybook,
    launchSwarmPlaybookWizard
} from '../../swarmPlaybooks';

describe('Swarm Playbooks Integration Tests (Real Git Worktrees)', function() {
    this.timeout(15000);

    let tempRootDir: string;
    let mainRepoDir: string;
    const createdWorktreeDirs: string[] = [];

    beforeEach(async () => {
        resetMockState();
        createdWorktreeDirs.length = 0;
        tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-playbook-int-'));
        mainRepoDir = path.join(tempRootDir, 'repo');
        fs.mkdirSync(mainRepoDir, { recursive: true });

        await runGitCmd(['init', '-b', 'main'], mainRepoDir);
        await runGitCmd(['config', 'user.name', 'Playbook Tester'], mainRepoDir);
        await runGitCmd(['config', 'user.email', 'playbook@example.com'], mainRepoDir);

        fs.writeFileSync(path.join(mainRepoDir, 'README.md'), '# Demo\n', 'utf8');
        await runGitCmd(['add', '-A'], mainRepoDir);
        await runGitCmd(['commit', '-m', 'chore: init'], mainRepoDir);
    });

    afterEach(async () => {
        for (const wt of createdWorktreeDirs) {
            try {
                await removeWorktree(mainRepoDir, wt, true);
            } catch {}
        }
        try {
            fs.rmSync(tempRootDir, { recursive: true, force: true });
        } catch {}
    });

    it('provisions real isolated Git worktrees for Best-of-N candidates and launches agents per candidate', async () => {
        const plan = buildBestOfNPlan({
            repoRoot: mainRepoDir,
            baseBranch: 'main',
            branchPrefix: 'swarm/best',
            existingBranches: ['main'],
            locationPref: '.worktrees',
            agents: [
                { label: 'Claude', cmd: 'claude', agentKind: 'claude' },
                { label: 'Codex', cmd: 'codex', agentKind: 'codex' }
            ],
            taskPrompt: 'Implement health check endpoint'
        });

        for (const c of plan) {
            createdWorktreeDirs.push(c.worktreePath);
        }

        const startedAgents: Array<{ agentName: string; cwd?: string; prompt?: string }> = [];
        const result = await executeBestOfNPlaybook({
            sessionName: 'vscode',
            repoRoot: mainRepoDir,
            baseBranch: 'main',
            locationPref: '.worktrees',
            candidates: plan,
            deps: {
                createHerdrWorkspaceFn: async (opts) => ({
                    workspaceId: `ws-${path.basename(opts.cwd)}`,
                    rootPaneId: `ws-${path.basename(opts.cwd)}:p1`
                }),
                startAgentInPaneFn: async (opts) => {
                    startedAgents.push({ agentName: opts.agentName, cwd: opts.cwd, prompt: opts.prompt });
                    return { method: 'native', started: true, prompted: true };
                }
            }
        });

        expect(result.launched).to.have.lengthOf(2);
        expect(result.failures).to.be.empty;

        const worktrees = await listGitWorktrees(mainRepoDir);
        const branchNames = worktrees.map(w => w.branch);
        expect(branchNames).to.include('swarm/best-1');
        expect(branchNames).to.include('swarm/best-2');
        expect(fs.existsSync(path.join(plan[0].worktreePath, 'README.md'))).to.be.true;
        expect(fs.existsSync(path.join(plan[1].worktreePath, 'README.md'))).to.be.true;

        expect(startedAgents.map(a => a.agentName)).to.deep.equal(['swarm-best-1-claude', 'swarm-best-2-codex']);
        expect(startedAgents[0].prompt).to.include('Candidate 1/2');
        expect(startedAgents[1].prompt).to.include('Candidate 2/2');
    });

    it('provisions a shared Git worktree and launches Implementer + Reviewer in split panes', async () => {
        const plan = buildImplementReviewPlan({
            topology: 'new-worktree',
            repoRoot: mainRepoDir,
            branchName: 'feat/impl-review',
            baseBranch: 'main',
            locationPref: 'sibling',
            implementer: { label: 'Claude', cmd: 'claude', agentKind: 'claude' },
            reviewer: { label: 'Codex', cmd: 'codex', agentKind: 'codex' },
            taskPrompt: 'Add request validation'
        });
        createdWorktreeDirs.push(plan.worktreePath);

        const launchedRoles: Array<{ agentName: string; paneId: string; cwd?: string }> = [];
        const result = await executeImplementReviewPlaybook({
            sessionName: 'vscode',
            repoRoot: mainRepoDir,
            locationPref: 'sibling',
            plan,
            deps: {
                createHerdrWorkspaceFn: async () => ({
                    workspaceId: 'w10',
                    rootPaneId: 'w10:p1'
                }),
                splitHerdrPaneFn: async (opts) => {
                    expect(opts.direction).to.equal('right');
                    expect(opts.cwd).to.equal(plan.worktreePath);
                    return 'w10:p2';
                },
                startAgentInPaneFn: async (opts) => {
                    launchedRoles.push({ agentName: opts.agentName, paneId: opts.paneId, cwd: opts.cwd });
                    return { method: 'native', started: true, prompted: true };
                }
            }
        });

        expect(result.launched).to.have.lengthOf(2);
        expect(result.failures).to.be.empty;

        const worktrees = await listGitWorktrees(mainRepoDir);
        expect(worktrees.map(w => w.branch)).to.include('feat/impl-review');
        expect(fs.existsSync(path.join(plan.worktreePath, 'README.md'))).to.be.true;
        expect(launchedRoles).to.deep.equal([
            { agentName: 'impl-feat-impl-review', paneId: 'w10:p1', cwd: plan.worktreePath },
            { agentName: 'review-feat-impl-review', paneId: 'w10:p2', cwd: plan.worktreePath }
        ]);
    });

    it('launches Implementer + Reviewer Current Workspace + Split Panes in the active linked worktree rather than main repo', async () => {
        const linkedWtDir = resolveWorktreePath(mainRepoDir, 'feat/active-linked-wt', 'sibling');
        await createWorktree(mainRepoDir, 'feat/active-linked-wt', linkedWtDir, 'main');
        createdWorktreeDirs.push(linkedWtDir);
        const realLinkedWtDir = safeRealPath(linkedWtDir);

        const origExecFile = cp.execFile;
        const origShowQuickPick = mockVscode.window.showQuickPick;
        const origShowInputBox = mockVscode.window.showInputBox;
        const origWorkspaceFolders = Object.getOwnPropertyDescriptor(mockVscode.workspace, 'workspaceFolders');

        try {
            Object.defineProperty(mockVscode.workspace, 'workspaceFolders', {
                configurable: true,
                get: () => [{ uri: { fsPath: linkedWtDir }, name: 'active-linked-wt', index: 0 }]
            });

            (cp as any).execFile = (file: string, args: string[], optsOrCb?: any, cb?: any) => {
                if (file === 'git') {
                    return origExecFile.call(cp, file, args, optsOrCb, cb);
                }
                const callback = typeof optsOrCb === 'function' ? optsOrCb : cb;
                if ((file === 'which' || file === 'where') && (args[0] === 'claude' || args[0] === 'codex')) {
                    callback?.(null, args[0], '');
                    return {} as any;
                }
                callback?.(new Error('not found'), '', '');
                return {} as any;
            };

            const quickPickDescriptions: string[] = [];
            let agentPickCount = 0;
            mockVscode.window.showQuickPick = async (items: any[]) => {
                const duoItem = items.find((i: any) => i.playbook === 'implement-review');
                if (duoItem) return duoItem;
                const currentWsItem = items.find((i: any) => i.topology === 'current-workspace');
                if (currentWsItem) {
                    quickPickDescriptions.push(currentWsItem.description);
                    return currentWsItem;
                }
                agentPickCount++;
                const targetCmd = agentPickCount === 1 ? 'claude' : 'codex';
                return items.find((i: any) => i.cmd === targetCmd) || items[0];
            };

            mockVscode.window.showInputBox = async () => 'Work inside linked worktree';

            const createdWorkspaces: Array<{ cwd: string; label?: string }> = [];
            const splitCalls: Array<{ cwd?: string }> = [];
            const startedAgents: Array<{ name: string; kind: string; paneId: string }> = [];
            const sentPrompts: Array<{ agentName: string; prompt: string }> = [];
            const fakeSocket: any = {
                isConnected: true,
                listIntegrations: async () => [],
                getSnapshot: async () => ({
                    agents: [],
                    panes: [
                        { pane_id: 'w-linked:p1', workspace_id: 'w-linked', command: 'pwsh' },
                        { pane_id: 'w-linked:p2', workspace_id: 'w-linked', command: 'pwsh' }
                    ]
                }),
                createWorkspace: async (opts: any) => {
                    createdWorkspaces.push({ cwd: opts.cwd, label: opts.label });
                    return {
                        workspace: { workspace_id: 'w-linked' },
                        tab: { tab_id: 'w-linked:t1' },
                        root_pane: { pane_id: 'w-linked:p1' }
                    };
                },
                splitPane: async (opts: any) => {
                    splitCalls.push({ cwd: opts.cwd });
                    return { pane: { pane_id: 'w-linked:p2' } };
                },
                startAgent: async (opts: any) => {
                    startedAgents.push({ name: opts.name, kind: opts.kind, paneId: opts.paneId });
                },
                sendAgentPrompt: async (agentName: string, prompt: string) => {
                    sentPrompts.push({ agentName, prompt });
                }
            };

            await launchSwarmPlaybookWizard('vscode', undefined, fakeSocket);

            expect(quickPickDescriptions).to.deep.equal([path.basename(realLinkedWtDir)]);
            expect(createdWorkspaces).to.have.lengthOf(1);
            expect(createdWorkspaces[0].cwd).to.equal(realLinkedWtDir);
            expect(createdWorkspaces[0].label).to.equal(`${path.basename(realLinkedWtDir)} (feat/active-linked-wt)`);
            expect(splitCalls).to.deep.equal([{ cwd: realLinkedWtDir }]);
            expect(startedAgents).to.have.lengthOf(2);
            expect(startedAgents.map(a => ({ kind: a.kind, paneId: a.paneId }))).to.deep.equal([
                { kind: 'claude', paneId: 'w-linked:p1' },
                { kind: 'codex', paneId: 'w-linked:p2' }
            ]);
            expect(sentPrompts).to.have.lengthOf(2);
            expect(sentPrompts[1].prompt).to.include(realLinkedWtDir);
        } finally {
            (cp as any).execFile = origExecFile;
            mockVscode.window.showQuickPick = origShowQuickPick;
            mockVscode.window.showInputBox = origShowInputBox;
            if (origWorkspaceFolders) {
                Object.defineProperty(mockVscode.workspace, 'workspaceFolders', origWorkspaceFolders);
            } else {
                delete (mockVscode.workspace as any).workspaceFolders;
            }
        }
    });

    it('rolls back created worktrees, copied .env files, and newly created branches when workspace creation fails in Swarm playbooks', async () => {
        fs.writeFileSync(path.join(mainRepoDir, '.gitignore'), '.env*\n', 'utf8');
        await runGitCmd(['add', '.gitignore'], mainRepoDir);
        await runGitCmd(['commit', '-m', 'chore: ignore env'], mainRepoDir);
        fs.writeFileSync(path.join(mainRepoDir, '.env'), 'SECRET_TOKEN=xyz\n', 'utf8');

        // 1. Best-of-N: failure on createHerdrWorkspaceFn rolls back both candidates
        const bestPlan = buildBestOfNPlan({
            repoRoot: mainRepoDir,
            baseBranch: 'main',
            branchPrefix: 'swarm/fail-best',
            existingBranches: ['main'],
            locationPref: '.worktrees',
            agents: [
                { label: 'Claude', cmd: 'claude', agentKind: 'claude' },
                { label: 'Codex', cmd: 'codex', agentKind: 'codex' }
            ],
            taskPrompt: 'Test rollback'
        });

        const bestRes = await executeBestOfNPlaybook({
            sessionName: 'vscode',
            repoRoot: mainRepoDir,
            baseBranch: 'main',
            locationPref: '.worktrees',
            candidates: bestPlan,
            deps: {
                createHerdrWorkspaceFn: async () => {
                    throw new Error('herdr daemon unavailable');
                }
            }
        });

        expect(bestRes.launched).to.be.empty;
        expect(bestRes.failures).to.have.lengthOf(2);
        for (const c of bestPlan) {
            expect(fs.existsSync(c.worktreePath)).to.be.false;
        }
        const branchesAfterBest = await listGitBranches(mainRepoDir);
        expect(branchesAfterBest).to.not.include('swarm/fail-best-1');
        expect(branchesAfterBest).to.not.include('swarm/fail-best-2');

        // 2. Implement + Review: failure on createHerdrWorkspaceFn rolls back worktree and branch
        const irPlan = buildImplementReviewPlan({
            topology: 'new-worktree',
            repoRoot: mainRepoDir,
            branchName: 'feat/fail-impl-review',
            baseBranch: 'main',
            locationPref: 'sibling',
            implementer: { label: 'Claude', cmd: 'claude', agentKind: 'claude' },
            reviewer: { label: 'Codex', cmd: 'codex', agentKind: 'codex' },
            taskPrompt: 'Test rollback'
        });

        const irRes = await executeImplementReviewPlaybook({
            sessionName: 'vscode',
            repoRoot: mainRepoDir,
            locationPref: 'sibling',
            plan: irPlan,
            deps: {
                createHerdrWorkspaceFn: async () => {
                    throw new Error('workspace create failed');
                }
            }
        });

        expect(irRes.launched).to.be.empty;
        expect(irRes.failures).to.have.lengthOf(1);
        expect(fs.existsSync(irPlan.worktreePath)).to.be.false;
        expect(await listGitBranches(mainRepoDir)).to.not.include('feat/fail-impl-review');
    });
});
