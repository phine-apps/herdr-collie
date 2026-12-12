/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { resetMockState } from '../helpers/mockVscode';
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { runGitCmd } from '../../executors';
import { safeRealPath } from '../../formatters';
import {
    getRepoRoot,
    listGitWorktrees,
    listGitBranches,
    getCurrentGitBranch,
    createWorktree,
    removeWorktree,
    mergeWorktreeBranch,
    verifyWorktreeMerge,
    resolveWorktreePath,
    sanitizeBranchSlug,
    bootstrapWorktreeEnvironment,
    collectWorktreeScorecardMap,
    formatWorktreeScorecardBadge,
    resolveMainRepoRootFromPath,
    rollbackCreatedWorktree
} from '../../worktreeManager';
import { resolveMainRepositoryRoot } from '../../gitContext';

describe('Smart Swarm & Git Worktree Integration Tests (W-01 ~ W-06, A-02, A-05)', function() {
    this.timeout(15000);

    let tempRootDir: string;
    let mainRepoDir: string;

    beforeEach(async () => {
        resetMockState();
        tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-wt-int-'));
        mainRepoDir = path.join(tempRootDir, 'main-repo');
        fs.mkdirSync(mainRepoDir, { recursive: true });

        // Initialize Git repo with an initial commit
        await runGitCmd(['init', '-b', 'main'], mainRepoDir);
        await runGitCmd(['config', 'user.name', 'Collie Test User'], mainRepoDir);
        await runGitCmd(['config', 'user.email', 'collie@example.com'], mainRepoDir);

        const readmePath = path.join(mainRepoDir, 'README.md');
        fs.writeFileSync(readmePath, '# Main Repository\nInitial content\n', 'utf8');
        await runGitCmd(['add', 'README.md'], mainRepoDir);
        await runGitCmd(['commit', '-m', 'chore: initial commit'], mainRepoDir);
    });

    afterEach(async () => {
        try {
            // Clean up any locked worktrees first if possible
            if (fs.existsSync(mainRepoDir)) {
                await runGitCmd(['worktree', 'prune'], mainRepoDir).catch(() => {});
            }
            fs.rmSync(tempRootDir, { recursive: true, force: true });
        } catch (e) {}
    });

    describe('Repository and Branch Inspection', () => {
        it('identifies repository root directory accurately', async () => {
            const root = await getRepoRoot(mainRepoDir);
            expect(root).to.equal(safeRealPath(mainRepoDir));
        });

        it('returns null when querying a non-git directory (A-02)', async () => {
            const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
            try {
                const root = await getRepoRoot(nonGitDir);
                expect(root).to.be.null;
            } finally {
                fs.rmSync(nonGitDir, { recursive: true, force: true });
            }
        });

        it('detects current active branch and branch list', async () => {
            const currentBranch = await getCurrentGitBranch(mainRepoDir);
            expect(currentBranch).to.equal('main');

            const branches = await listGitBranches(mainRepoDir);
            expect(branches).to.include('main');
        });
    });

    describe('Worktree Lifecycle: Creation, Inspection, Merging, and Cleanup (W-01 ~ W-06)', () => {
        it('creates a new worktree on a new branch and verifies in listGitWorktrees', async () => {
            const branchName = 'feature/swarm-task-1';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, 'sibling');

            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');

            // Verify filesystem
            expect(fs.existsSync(worktreePath)).to.be.true;
            expect(fs.existsSync(path.join(worktreePath, 'README.md'))).to.be.true;

            // Verify git worktree list
            const worktrees = await listGitWorktrees(mainRepoDir);
            expect(worktrees.length).to.be.at.least(2);

            const createdWt = worktrees.find(w => w.branch === branchName);
            expect(createdWt).to.not.be.undefined;
            expect(safeRealPath(createdWt!.worktree)).to.equal(safeRealPath(worktreePath));
        });

        it('creates a worktree in .worktrees subfolder when configured', async () => {
            const branchName = 'feature/subfolder-swarm';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, '.worktrees');

            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');

            expect(fs.existsSync(worktreePath)).to.be.true;
            expect(worktreePath).to.include(path.join(mainRepoDir, '.worktrees'));

            const worktrees = await listGitWorktrees(mainRepoDir);
            const found = worktrees.find(w => w.branch === branchName);
            expect(found).to.not.be.undefined;
        });

        it('merges worktree changes back to the main branch cleanly (W-05)', async () => {
            const branchName = 'feature/add-feature-file';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, 'sibling');

            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');

            // Make a commit inside the worktree
            const newFilePath = path.join(worktreePath, 'FEATURE.md');
            fs.writeFileSync(newFilePath, '# New Feature by AI Agent\n', 'utf8');
            await runGitCmd(['add', 'FEATURE.md'], worktreePath);
            await runGitCmd(['commit', '-m', 'feat: add feature file by agent'], worktreePath);

            // Merge back into main repository
            const mergeOutput = await mergeWorktreeBranch(mainRepoDir, branchName);
            expect(mergeOutput).to.include('FEATURE.md');

            // Verify file exists on main branch
            const mergedFilePath = path.join(mainRepoDir, 'FEATURE.md');
            expect(fs.existsSync(mergedFilePath)).to.be.true;
            const content = fs.readFileSync(mergedFilePath, 'utf8');
            expect(content).to.include('New Feature by AI Agent');
        });

        it('throws an error and prevents merge when conflicts occur (A-05)', async () => {
            const branchName = 'feature/conflict-branch';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, 'sibling');

            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');

            // Commit change in worktree
            const wtFile = path.join(worktreePath, 'README.md');
            fs.writeFileSync(wtFile, '# Main Repository\nAgent Modification\n', 'utf8');
            await runGitCmd(['add', 'README.md'], worktreePath);
            await runGitCmd(['commit', '-m', 'feat: modify readme in worktree'], worktreePath);

            // Commit conflicting change in main repository
            const mainFile = path.join(mainRepoDir, 'README.md');
            fs.writeFileSync(mainFile, '# Main Repository\nConflicting Main Modification\n', 'utf8');
            await runGitCmd(['add', 'README.md'], mainRepoDir);
            await runGitCmd(['commit', '-m', 'fix: conflicting change in main'], mainRepoDir);

            // Attempting to merge should throw conflict error
            let mergeFailed = false;
            let mergeErrorMessage = '';
            try {
                await mergeWorktreeBranch(mainRepoDir, branchName);
            } catch (e: any) {
                mergeFailed = true;
                mergeErrorMessage = e.message || '';
            } finally {
                // Abort merge to keep repo clean
                await runGitCmd(['merge', '--abort'], mainRepoDir).catch(() => {});
            }

            expect(mergeFailed, 'Merge should have failed due to conflict').to.be.true;
            expect(mergeErrorMessage.toLowerCase()).to.include('conflict');
        });

        it('removes worktree cleanly and prunes it from listGitWorktrees (W-06)', async () => {
            const branchName = 'feature/cleanup-task';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, 'sibling');

            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');
            expect(fs.existsSync(worktreePath)).to.be.true;

            // Remove worktree
            await removeWorktree(mainRepoDir, worktreePath, true);

            // Directory should no longer exist
            expect(fs.existsSync(worktreePath)).to.be.false;

            // Should be removed from worktree list
            const worktrees = await listGitWorktrees(mainRepoDir);
            const found = worktrees.find(w => w.branch === branchName);
            expect(found).to.be.undefined;
        });

        it('pre-verifies worktree merge: detects uncommitted changes and merge conflicts non-destructively', async () => {
            const branchName = 'feature/pre-verify-branch';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, 'sibling');

            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');

            // 1. Create uncommitted file in worktree
            const dirtyFile = path.join(worktreePath, 'UNCOMMITTED.txt');
            fs.writeFileSync(dirtyFile, 'uncommitted work\n', 'utf8');

            const checkDirty = await verifyWorktreeMerge(mainRepoDir, branchName, worktreePath);
            expect(checkDirty.canMerge).to.be.false;
            expect(checkDirty.hasUncommittedWorktreeChanges).to.be.true;
            expect(checkDirty.uncommittedFiles).to.include('UNCOMMITTED.txt');
            expect(checkDirty.hasConflicts).to.be.false;

            // 2. Commit the file in worktree -> now clean and conflict-free
            await runGitCmd(['add', 'UNCOMMITTED.txt'], worktreePath);
            await runGitCmd(['commit', '-m', 'feat: commit worktree file'], worktreePath);

            const checkClean = await verifyWorktreeMerge(mainRepoDir, branchName, worktreePath);
            expect(checkClean.canMerge).to.be.true;
            expect(checkClean.hasUncommittedWorktreeChanges).to.be.false;
            expect(checkClean.hasConflicts).to.be.false;

            // 3. Introduce conflicting commits on README.md between main and worktree
            fs.writeFileSync(path.join(worktreePath, 'README.md'), '# Worktree conflict line\n', 'utf8');
            await runGitCmd(['add', 'README.md'], worktreePath);
            await runGitCmd(['commit', '-m', 'feat: edit readme in worktree'], worktreePath);

            fs.writeFileSync(path.join(mainRepoDir, 'README.md'), '# Main conflict line\n', 'utf8');
            await runGitCmd(['add', 'README.md'], mainRepoDir);
            await runGitCmd(['commit', '-m', 'fix: edit readme in main'], mainRepoDir);

            const checkConflict = await verifyWorktreeMerge(mainRepoDir, branchName, worktreePath);
            expect(checkConflict.canMerge).to.be.false;
            expect(checkConflict.hasConflicts).to.be.true;

            // Verify mainRepoDir working tree remained completely untouched by pre-verification
            const mainStatus = await runGitCmd(['status', '--porcelain'], mainRepoDir);
            expect(mainStatus.trim()).to.equal('');
        });

        it('bootstraps ignored .env files from main repository into newly created worktree', async () => {
            fs.writeFileSync(path.join(mainRepoDir, '.gitignore'), '.env*\n', 'utf8');
            await runGitCmd(['add', '.gitignore'], mainRepoDir);
            await runGitCmd(['commit', '-m', 'chore: ignore env files'], mainRepoDir);

            fs.writeFileSync(path.join(mainRepoDir, '.env'), 'API_KEY=local-dev\n', 'utf8');
            fs.writeFileSync(path.join(mainRepoDir, '.env.local'), 'DEBUG=true\n', 'utf8');

            const branchName = 'feature/bootstrap-env';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, 'sibling');
            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');

            const bootRes = await bootstrapWorktreeEnvironment(mainRepoDir, worktreePath);
            expect(bootRes.copiedFiles).to.deep.equal(['.env', '.env.local']);
            expect(bootRes.warnings).to.be.empty;
            expect(fs.readFileSync(path.join(worktreePath, '.env'), 'utf8')).to.equal('API_KEY=local-dev\n');
            expect(fs.readFileSync(path.join(worktreePath, '.env.local'), 'utf8')).to.equal('DEBUG=true\n');

            // Ignored files must not dirty git status in either repo or worktree
            const wtStatus = await runGitCmd(['status', '--porcelain'], worktreePath);
            expect(wtStatus.trim()).to.equal('');
        });

        it('collects comparison scorecards across parallel candidate worktrees (diff stats, conflicts, untracked)', async () => {
            const cleanBranch = 'swarm/cand-clean';
            const cleanWt = resolveWorktreePath(mainRepoDir, cleanBranch, 'sibling');
            await createWorktree(mainRepoDir, cleanBranch, cleanWt, 'main');
            fs.writeFileSync(path.join(cleanWt, 'feature.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
            await runGitCmd(['add', 'feature.ts'], cleanWt);
            await runGitCmd(['commit', '-m', 'feat: add feature.ts'], cleanWt);

            const conflictBranch = 'swarm/cand-conflict';
            const conflictWt = resolveWorktreePath(mainRepoDir, conflictBranch, 'sibling');
            await createWorktree(mainRepoDir, conflictBranch, conflictWt, 'main');
            fs.writeFileSync(path.join(conflictWt, 'README.md'), '# Conflict candidate\n', 'utf8');
            await runGitCmd(['add', 'README.md'], conflictWt);
            await runGitCmd(['commit', '-m', 'feat: edit readme in conflictWt'], conflictWt);
            fs.writeFileSync(path.join(conflictWt, 'draft.tmp'), 'pending\n', 'utf8');

            fs.writeFileSync(path.join(mainRepoDir, 'README.md'), '# Main updated\n', 'utf8');
            await runGitCmd(['add', 'README.md'], mainRepoDir);
            await runGitCmd(['commit', '-m', 'fix: update readme in main'], mainRepoDir);

            const scorecards = await collectWorktreeScorecardMap(mainRepoDir, [
                { worktree: cleanWt, branch: cleanBranch },
                { worktree: conflictWt, branch: conflictBranch }
            ]);

            const cleanCard = scorecards.get(cleanWt)!;
            expect(cleanCard).to.not.be.undefined;
            expect(cleanCard.filesChanged).to.equal(1);
            expect(cleanCard.insertions).to.equal(2);
            expect(cleanCard.deletions).to.equal(0);
            expect(cleanCard.canMerge).to.be.true;
            expect(cleanCard.hasConflicts).to.be.false;
            expect(formatWorktreeScorecardBadge(cleanCard)).to.equal('1 file (+2/-0) • ✓ Clean merge • 0 LSP errors');

            const conflictCard = scorecards.get(conflictWt)!;
            expect(conflictCard).to.not.be.undefined;
            expect(conflictCard.filesChanged).to.equal(2); // README.md + untracked draft.tmp
            expect(conflictCard.untrackedFiles).to.equal(1);
            expect(conflictCard.canMerge).to.be.false;
            expect(conflictCard.hasConflicts).to.be.true;
            expect(conflictCard.hasUncommittedChanges).to.be.true;
            expect(formatWorktreeScorecardBadge(conflictCard)).to.include('2 files');
            expect(formatWorktreeScorecardBadge(conflictCard)).to.include('conflict');
        });

        it('resolves the main repository root even when hinted with a linked worktree path and removes the worktree cleanly', async () => {
            const branchName = 'feat/linked-root-check';
            const worktreePath = resolveWorktreePath(mainRepoDir, branchName, 'sibling');
            await createWorktree(mainRepoDir, branchName, worktreePath, 'main');

            // git rev-parse inside the linked worktree returns worktreePath, whereas resolveMainRepositoryRoot must return mainRepoDir
            const realWorktreePath = safeRealPath(worktreePath);
            const realMainRepoDir = safeRealPath(mainRepoDir);
            const toplevel = await getRepoRoot(worktreePath);
            expect(toplevel).to.equal(realWorktreePath);

            const resolvedMain = await resolveMainRepositoryRoot(worktreePath);
            expect(resolvedMain).to.equal(realMainRepoDir);

            await removeWorktree(resolvedMain!, worktreePath, true);
            const remaining = await listGitWorktrees(mainRepoDir);
            expect(remaining.some(w => w.worktree === realWorktreePath)).to.be.false;
        });

        it('returns canMerge: false with errorDetails for unrelated histories and invalid refs in verifyWorktreeMerge', async () => {
            // Invalid / non-existent branch ref
            const missingRefRes = await verifyWorktreeMerge(mainRepoDir, 'feat/does-not-exist');
            expect(missingRefRes.canMerge).to.be.false;
            expect(missingRefRes.hasConflicts).to.be.false;
            expect(missingRefRes.errorDetails).to.be.a('string').and.not.be.empty;

            // Orphan branch with unrelated histories
            const orphanWt = resolveWorktreePath(mainRepoDir, 'feat/orphan-history', 'sibling');
            await runGitCmd(['worktree', 'add', '--orphan', '-b', 'feat/orphan-history', orphanWt], mainRepoDir);
            try {
                fs.writeFileSync(path.join(orphanWt, 'ORPHAN.md'), '# Unrelated history\n', 'utf8');
                await runGitCmd(['add', 'ORPHAN.md'], orphanWt);
                await runGitCmd(['commit', '-m', 'chore: orphan root'], orphanWt);

                const orphanRes = await verifyWorktreeMerge(mainRepoDir, 'feat/orphan-history', orphanWt);
                expect(orphanRes.canMerge).to.be.false;
                expect(orphanRes.errorDetails).to.be.a('string').and.not.be.empty;
            } finally {
                await removeWorktree(mainRepoDir, orphanWt, true).catch(() => {});
            }
        });

        it('still computes committed diff stats in collectWorktreeScorecardMap when main repo has detached HEAD', async () => {
            const wtBranch = 'swarm/detached-check';
            const wtPath = resolveWorktreePath(mainRepoDir, wtBranch, 'sibling');
            await createWorktree(mainRepoDir, wtBranch, wtPath, 'main');
            fs.writeFileSync(path.join(wtPath, 'added.ts'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
            await runGitCmd(['add', 'added.ts'], wtPath);
            await runGitCmd(['commit', '-m', 'feat: add file in linked worktree'], wtPath);

            await runGitCmd(['checkout', '--detach'], mainRepoDir);

            const scorecards = await collectWorktreeScorecardMap(mainRepoDir, [
                { worktree: wtPath, branch: wtBranch }
            ]);

            const card = scorecards.get(wtPath);
            expect(card).to.not.be.undefined;
            expect(card!.filesChanged).to.equal(1);
            expect(card!.insertions).to.equal(2);
            expect(card!.deletions).to.equal(0);
        });

        it('resolves repoRoot to the linked worktree rather than the bare .git directory in bare repository layouts', async () => {
            const bareDir = path.join(tempRootDir, 'bare-repo.git');
            const linkedWt = path.join(tempRootDir, 'bare-linked-wt');
            await runGitCmd(['clone', '--bare', mainRepoDir, bareDir], tempRootDir);
            await runGitCmd(['worktree', 'add', '-b', 'feat/from-bare', linkedWt, 'main'], bareDir);
            try {
                const resolved = await resolveMainRepoRootFromPath(linkedWt);
                expect(resolved).to.equal(safeRealPath(linkedWt));
                expect(resolved).to.not.equal(safeRealPath(bareDir));
            } finally {
                await runGitCmd(['worktree', 'remove', '--force', linkedWt], bareDir).catch(() => {});
            }
        });

        it('rolls back newly created worktree, copied .env files, and newly created branch via rollbackCreatedWorktree', async () => {
            fs.writeFileSync(path.join(mainRepoDir, '.gitignore'), '.env*\n', 'utf8');
            await runGitCmd(['add', '.gitignore'], mainRepoDir);
            await runGitCmd(['commit', '-m', 'chore: ignore env'], mainRepoDir);
            fs.writeFileSync(path.join(mainRepoDir, '.env'), 'SECRET=123\n', 'utf8');

            // Case 1: newly created branch -> both worktree and branch are removed
            const newBranch = 'feat/rollback-new-branch';
            const newWt = resolveWorktreePath(mainRepoDir, newBranch, 'sibling');
            await createWorktree(mainRepoDir, newBranch, newWt, 'main');
            await bootstrapWorktreeEnvironment(mainRepoDir, newWt);
            expect(fs.existsSync(path.join(newWt, '.env'))).to.be.true;

            await rollbackCreatedWorktree(mainRepoDir, newWt, newBranch, true);
            expect(fs.existsSync(newWt)).to.be.false;
            expect(await listGitBranches(mainRepoDir)).to.not.include(newBranch);

            // Case 2: pre-existing branch -> worktree is removed, branch is preserved
            const existingBranch = 'feat/rollback-existing-branch';
            await runGitCmd(['branch', existingBranch, 'main'], mainRepoDir);
            const existingWt = resolveWorktreePath(mainRepoDir, existingBranch, 'sibling');
            await createWorktree(mainRepoDir, existingBranch, existingWt, 'main');

            await rollbackCreatedWorktree(mainRepoDir, existingWt, existingBranch, false);
            expect(fs.existsSync(existingWt)).to.be.false;
            expect(await listGitBranches(mainRepoDir)).to.include(existingBranch);
        });
    });
});
