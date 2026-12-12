/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import '../helpers/mockVscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { runGitCmd } from '../../executors';
import {
    HerdrReviewController,
    extractSnippetFromFile,
    formatReviewFeedback,
    ReviewCommentItem,
    HerdrReviewChangesProvider,
    prepareOriginalFileForDiff,
    resolveDiffTargets,
    getRepoChangedFiles,
    resolveWorktreeMergeBase,
    getWorktreeChangedFiles,
    createReviewCheckpoint,
    createReviewCheckpointWithDetails,
    rollbackReviewCheckpoint,
    listReviewCheckpoints
} from '../../reviewManager';

describe('Integrated Review & Diff-to-Prompt Integration Tests (P3)', function() {
    this.timeout(10000);

    let tempRepoDir: string;

    beforeEach(async () => {
        tempRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-review-int-'));

        await runGitCmd(['init', '-b', 'main'], tempRepoDir);
        await runGitCmd(['config', 'user.name', 'Review Tester'], tempRepoDir);
        await runGitCmd(['config', 'user.email', 'review@example.com'], tempRepoDir);
        await runGitCmd(['config', 'core.autocrlf', 'false'], tempRepoDir);

        // Create sample source files
        const authFile = path.join(tempRepoDir, 'auth.ts');
        fs.writeFileSync(authFile, [
            'export function login(user: string, pass: string) {',
            '    if (!user) {',
            '        throw new Error("Missing user");',
            '    }',
            '    return true;',
            '}'
        ].join('\n'), 'utf8');

        const configFile = path.join(tempRepoDir, 'config.ts');
        fs.writeFileSync(configFile, [
            'export const config = {',
            '    debug: true,',
            '    port: 8080',
            '};'
        ].join('\n'), 'utf8');

        await runGitCmd(['add', '.'], tempRepoDir);
        await runGitCmd(['commit', '-m', 'feat: initial auth and config'], tempRepoDir);
    });

    afterEach(() => {
        try {
            fs.rmSync(tempRepoDir, { recursive: true, force: true });
        } catch {}
    });

    it('extracts live code snippets directly from disk for review comments', () => {
        const authFile = path.join(tempRepoDir, 'auth.ts');
        const snippet = extractSnippetFromFile(authFile, 2, 4);

        expect(snippet).to.equal([
            '    if (!user) {',
            '        throw new Error("Missing user");',
            '    }'
        ].join('\n'));
    });

    it('manages full review lifecycle: add comments across files, format prompt, and clear', () => {
        const controller = new HerdrReviewController();

        const comment1: ReviewCommentItem = {
            id: 'c1',
            filePath: 'auth.ts',
            fileName: 'auth.ts',
            startLine: 3,
            endLine: 3,
            codeSnippet: '        throw new Error("Missing user");',
            commentText: 'Use AuthValidationError instead of generic Error.'
        };

        const comment2: ReviewCommentItem = {
            id: 'c2',
            filePath: 'config.ts',
            fileName: 'config.ts',
            startLine: 2,
            endLine: 2,
            codeSnippet: '    debug: true,',
            commentText: 'Disable debug flag in production.'
        };

        controller.addComment(comment1);
        controller.addComment(comment2);

        expect(controller.commentCount).to.equal(2);

        const prompt = controller.formatPrompt({
            agentName: 'claude',
            branchName: 'feat/auth-flow',
            customInstruction: 'Re-run vitest after applying fixes.'
        });

        expect(prompt).to.include('## 🔍 Code Review Feedback to claude');
        expect(prompt).to.include('**Branch / Worktree:** `feat/auth-flow`');
        expect(prompt).to.include('### 📄 `auth.ts`');
        expect(prompt).to.include('### 📄 `config.ts`');
        expect(prompt).to.include('#### 💬 Line 3');
        expect(prompt).to.include('```typescript');
        expect(prompt).to.include('throw new Error("Missing user");');
        expect(prompt).to.include('> Use AuthValidationError instead of generic Error.');
        expect(prompt).to.include('#### 💬 Line 2');
        expect(prompt).to.include('debug: true,');
        expect(prompt).to.include('> Disable debug flag in production.');
        expect(prompt).to.include('Re-run vitest after applying fixes.');

        // Verify clearAll
        controller.clearAll();
        expect(controller.commentCount).to.equal(0);
        expect(controller.formatPrompt()).to.equal('');

        controller.dispose();
    });

    it('enforces All-or-Nothing safe delivery across retries in submitSafely', async () => {
        const controller = new HerdrReviewController();
        controller.addComment({
            id: 'c1',
            filePath: 'auth.ts',
            fileName: 'auth.ts',
            startLine: 2,
            endLine: 4,
            codeSnippet: extractSnippetFromFile(path.join(tempRepoDir, 'auth.ts'), 2, 4),
            commentText: 'Ensure user string is trimmed before validation.'
        });

        // First attempt fails (e.g. user cancelled target picker)
        const firstAttempt = await controller.submitSafely(async () => false);
        expect(firstAttempt).to.be.false;
        expect(controller.commentCount).to.equal(1);

        // Second attempt succeeds (e.g. staged or submitted to agent)
        let capturedPayload = '';
        const secondAttempt = await controller.submitSafely(async (payload) => {
            capturedPayload = payload;
            return true;
        }, { branchName: 'main' });

        expect(secondAttempt).to.be.true;
        expect(capturedPayload).to.include('Ensure user string is trimmed before validation.');
        expect(capturedPayload).to.include('throw new Error("Missing user");');
        expect(controller.commentCount).to.equal(0);

        controller.dispose();
    });

    it('lists changed files in repository via HerdrReviewChangesProvider and prepares diff', async () => {
        // Modify auth.ts
        const authFile = path.join(tempRepoDir, 'auth.ts');
        fs.appendFileSync(authFile, '\n// Extra comment line\n');

        // Add untracked new.ts
        const newFile = path.join(tempRepoDir, 'new.ts');
        fs.writeFileSync(newFile, 'console.log("new");\n');

        const provider = new HerdrReviewChangesProvider(async () => tempRepoDir);
        const items = await provider.getChildren();

        expect(items.length).to.equal(2);
        const authItem = items.find(i => i.change.fileName === 'auth.ts');
        const newItem = items.find(i => i.change.fileName === 'new.ts');

        expect(authItem).to.not.be.undefined;
        expect(authItem?.change.status).to.equal('M');
        expect(authItem?.command?.command).to.equal('herdr-collie.openDiff');

        expect(newItem).to.not.be.undefined;
        expect(newItem?.change.status).to.equal('??');

        // Prepare original file for diff
        const originalAuthPath = await prepareOriginalFileForDiff(tempRepoDir, 'auth.ts');
        const originalContent = fs.readFileSync(originalAuthPath, 'utf8');
        expect(originalContent).to.not.include('// Extra comment line');
        expect(originalContent).to.include('export function login');

        provider.dispose();
    });

    it('supports hierarchical compact tree view and toggling to flat view in HerdrReviewChangesProvider', async () => {
        const nestedDir = path.join(tempRepoDir, 'src', 'components', 'buttons');
        fs.mkdirSync(nestedDir, { recursive: true });
        fs.writeFileSync(path.join(nestedDir, 'PrimaryButton.tsx'), 'export const PrimaryButton = () => null;\n', 'utf8');

        const provider = new HerdrReviewChangesProvider(async () => tempRepoDir, 'tree');
        expect(provider.getViewMode()).to.equal('tree');

        const rootItems = await provider.getChildren();
        expect(rootItems.length).to.equal(1);
        expect(rootItems[0].isFolder).to.be.true;
        expect(rootItems[0].label).to.equal('src/components/buttons');

        const folderChildren = await provider.getChildren(rootItems[0]);
        expect(folderChildren.length).to.equal(1);
        expect(folderChildren[0].isFolder).to.be.false;
        expect(folderChildren[0].change.fileName).to.equal('PrimaryButton.tsx');

        // Toggle to flat mode
        const newMode = provider.toggleViewMode();
        expect(newMode).to.equal('flat');
        const flatItems = await provider.getChildren();
        expect(flatItems.length).to.equal(1);
        expect(flatItems[0].isFolder).to.be.false;
        expect(flatItems[0].change.fileName).to.equal('PrimaryButton.tsx');
        expect(flatItems[0].description).to.include('src/components/buttons');

        provider.dispose();
    });

    it('creates a checkpoint, handles mutations, and rolls back cleanly', async () => {
        // Modify auth.ts before checkpoint
        const authFile = path.join(tempRepoDir, 'auth.ts');
        fs.writeFileSync(authFile, 'initial auth code\n', 'utf8');
        await runGitCmd(['commit', '-am', 'initial code'], tempRepoDir);

        // Create checkpoint
        const cp = await createReviewCheckpoint(tempRepoDir, 'pre-review-test');
        expect(cp).to.not.be.null;
        expect(cp?.id).to.include('checkpoint_');

        // Verify it appears in listReviewCheckpoints
        const checkpoints = await listReviewCheckpoints(tempRepoDir);
        expect(checkpoints.length).to.be.greaterThan(0);
        expect(checkpoints[0].id).to.equal(cp!.id);

        // Mutate working tree (e.g. agent makes bad edits, creates temp files, and developer has .env)
        fs.writeFileSync(authFile, 'corrupted code\n', 'utf8');
        const badFile = path.join(tempRepoDir, 'bad.tmp');
        fs.writeFileSync(badFile, 'temporary garbage\n', 'utf8');
        const envFile = path.join(tempRepoDir, '.env');
        fs.writeFileSync(envFile, 'SECRET_API_KEY=supersecret\n', 'utf8');

        expect(fs.readFileSync(authFile, 'utf8')).to.equal('corrupted code\n');
        expect(fs.existsSync(badFile)).to.be.true;
        expect(fs.existsSync(envFile)).to.be.true;

        // Verify invalid checkpoint ref is rejected
        const invalidSuccess = await rollbackReviewCheckpoint(tempRepoDir, '--dangerous-flag');
        expect(invalidSuccess).to.be.false;

        // Rollback
        const success = await rollbackReviewCheckpoint(tempRepoDir, cp!.hash);
        expect(success).to.be.true;

        // Verify restoration: auth.ts restored, bad.tmp removed, but critical .env preserved
        expect(fs.readFileSync(authFile, 'utf8')).to.equal('initial auth code\n');
        expect(fs.existsSync(badFile)).to.be.false;
        expect(fs.existsSync(envFile)).to.be.true;
        expect(fs.readFileSync(envFile, 'utf8')).to.equal('SECRET_API_KEY=supersecret\n');
    });

    it('prepares delta diff against a specific review checkpoint ref instead of HEAD', async () => {
        const authFile = path.join(tempRepoDir, 'auth.ts');
        // Modify auth.ts to v2 (uncommitted) and create a review checkpoint
        fs.writeFileSync(authFile, 'export const version = "v2-pre-review";\n', 'utf8');
        const cp = await createReviewCheckpoint(tempRepoDir, 'pre-review-submit');
        expect(cp).to.not.be.null;

        const provider = new HerdrReviewChangesProvider(async () => tempRepoDir, 'tree');
        expect(provider.getEffectiveBaseRef()).to.equal('HEAD');

        provider.setBaseCheckpoint(cp!);
        expect(provider.getEffectiveBaseRef()).to.equal(cp!.hash);
        expect(provider.getEffectiveBaseLabel()).to.equal(cp!.id);

        // Agent modifies auth.ts to v3
        fs.writeFileSync(authFile, 'export const version = "v3-post-agent-fix";\n', 'utf8');

        // Diff against checkpoint should return v2-pre-review, whereas diff against HEAD returns original v1
        const checkpointDiffPath = await prepareOriginalFileForDiff(tempRepoDir, 'auth.ts', provider.getEffectiveBaseRef());
        expect(fs.readFileSync(checkpointDiffPath, 'utf8')).to.equal('export const version = "v2-pre-review";\n');

        const headDiffPath = await prepareOriginalFileForDiff(tempRepoDir, 'auth.ts', 'HEAD');
        expect(fs.readFileSync(headDiffPath, 'utf8')).to.include('export function login');

        provider.dispose();
    });

    it('preserves pre-existing untracked files across checkpoint rollback while removing post-checkpoint untracked files', async () => {
        const preExistingUntracked = path.join(tempRepoDir, 'notes.md');
        fs.writeFileSync(preExistingUntracked, 'original untracked notes\n', 'utf8');

        const cp = await createReviewCheckpoint(tempRepoDir, 'with-untracked');
        expect(cp).to.not.be.null;

        // Post-checkpoint mutations: modify pre-existing untracked file and add new garbage file
        fs.writeFileSync(preExistingUntracked, 'corrupted untracked notes\n', 'utf8');
        const garbageFile = path.join(tempRepoDir, 'garbage.tmp');
        fs.writeFileSync(garbageFile, 'should be removed\n', 'utf8');

        const ok = await rollbackReviewCheckpoint(tempRepoDir, cp!.hash);
        expect(ok).to.be.true;

        expect(fs.existsSync(preExistingUntracked)).to.be.true;
        expect(fs.readFileSync(preExistingUntracked, 'utf8')).to.equal('original untracked notes\n');
        expect(fs.existsSync(garbageFile)).to.be.false;

        // Pre-existing untracked file remains untracked (not staged in .git/index)
        const changes = await getRepoChangedFiles(tempRepoDir);
        const notesChange = changes.find(c => c.filePath === 'notes.md');
        expect(notesChange?.status).to.equal('??');
    });

    it('resolves diff targets accurately for renamed (R) and deleted (D) files', async () => {
        // Rename config.ts -> settings.ts (staged so git status reports R)
        const oldPath = path.join(tempRepoDir, 'config.ts');
        const newPath = path.join(tempRepoDir, 'settings.ts');
        fs.renameSync(oldPath, newPath);
        await runGitCmd(['add', '-A'], tempRepoDir);

        // Delete auth.ts from working tree
        fs.unlinkSync(path.join(tempRepoDir, 'auth.ts'));

        const changes = await getRepoChangedFiles(tempRepoDir);
        const renamed = changes.find(c => c.filePath === 'settings.ts');
        const deleted = changes.find(c => c.filePath === 'auth.ts');

        expect(renamed?.status).to.equal('R');
        expect(renamed?.originalFilePath).to.equal('config.ts');
        expect(deleted?.status).to.equal('D');

        const renamedTargets = await resolveDiffTargets(renamed!, tempRepoDir, 'HEAD', 'HEAD');
        expect(fs.readFileSync(renamedTargets.originalPath, 'utf8')).to.include('port: 8080');
        expect(renamedTargets.workingPath).to.equal(renamed!.fullPath);
        expect(renamedTargets.title).to.include('config.ts → settings.ts');

        const deletedTargets = await resolveDiffTargets(deleted!, tempRepoDir, 'HEAD', 'HEAD');
        expect(fs.readFileSync(deletedTargets.originalPath, 'utf8')).to.include('export function login');
        expect(fs.existsSync(deletedTargets.workingPath)).to.be.true;
        expect(fs.readFileSync(deletedTargets.workingPath, 'utf8')).to.equal('');
        expect(deletedTargets.title).to.include('Deleted');
    });

    it('does not resurrect untracked files from an older checkpoint sharing the same HEAD hash', async () => {
        const notesPath = path.join(tempRepoDir, 'notes.md');
        fs.writeFileSync(notesPath, 'first checkpoint untracked\n', 'utf8');

        const cp1 = await createReviewCheckpoint(tempRepoDir, 'cp-one');
        expect(cp1).to.not.be.null;

        // Remove untracked file and create a second checkpoint on the exact same clean HEAD
        fs.unlinkSync(notesPath);
        await new Promise(r => setTimeout(r, 5));
        const cp2 = await createReviewCheckpoint(tempRepoDir, 'cp-two-empty');
        expect(cp2).to.not.be.null;
        expect(cp2!.hash).to.equal(cp1!.hash);

        // Rolling back to cp2 (by hash or ref) must NOT resurrect cp1's notes.md
        fs.writeFileSync(path.join(tempRepoDir, 'extra.tmp'), 'remove me\n', 'utf8');
        const ok2 = await rollbackReviewCheckpoint(tempRepoDir, cp2!.hash);
        expect(ok2).to.be.true;
        expect(fs.existsSync(notesPath)).to.be.false;
        expect(fs.existsSync(path.join(tempRepoDir, 'extra.tmp'))).to.be.false;

        // Rolling back explicitly by cp1 ref still restores cp1's untracked notes.md
        const ok1 = await rollbackReviewCheckpoint(tempRepoDir, `refs/herdr/checkpoints/${cp1!.id}`);
        expect(ok1).to.be.true;
        expect(fs.existsSync(notesPath)).to.be.true;
        expect(fs.readFileSync(notesPath, 'utf8')).to.equal('first checkpoint untracked\n');
    });

    it('reviews combined committed, uncommitted, and untracked changes of a linked Git worktree against merge-base', async () => {
        const wtDir = path.join(os.tmpdir(), `collie-review-wt-${Date.now()}`);
        try {
            await runGitCmd(['worktree', 'add', '-b', 'feat/cross-review', '--', wtDir, 'main'], tempRepoDir);

            // 1. Committed change inside the linked worktree
            fs.writeFileSync(path.join(wtDir, 'feature.ts'), 'export const featureFlag = true;\n', 'utf8');
            await runGitCmd(['add', 'feature.ts'], wtDir);
            await runGitCmd(['commit', '-m', 'Add feature flag in worktree'], wtDir);

            // 2. Uncommitted modification in the worktree
            fs.writeFileSync(path.join(wtDir, 'config.ts'), 'export const config = { port: 9090 };\n', 'utf8');

            // 3. Untracked file in the worktree
            fs.writeFileSync(path.join(wtDir, 'notes-wt.txt'), 'wip notes\n', 'utf8');

            const provider = new HerdrReviewChangesProvider(async () => tempRepoDir);
            provider.setReviewTarget({
                kind: 'worktree',
                repoRoot: tempRepoDir,
                worktreePath: wtDir,
                branchName: 'feat/cross-review',
                baseBranch: 'main',
                label: 'feat/cross-review'
            });

            const items = await provider.getChildren();
            const filePaths = items.map(i => (i as any).change?.filePath);
            expect(filePaths).to.include('feature.ts');
            expect(filePaths).to.include('config.ts');
            expect(filePaths).to.include('notes-wt.txt');

            const mergeBase = await resolveWorktreeMergeBase(wtDir, 'main');
            const wtChanges = await getWorktreeChangedFiles(wtDir, mergeBase.baseRef);
            const committedItem = wtChanges.find(c => c.filePath === 'feature.ts');
            expect(committedItem?.status).to.equal('A');

            const baseRef = provider.getEffectiveBaseRef();
            const baseLabel = provider.getEffectiveBaseLabel();
            const configItem = wtChanges.find(c => c.filePath === 'config.ts')!;
            const diffTargets = await resolveDiffTargets(configItem, wtDir, baseRef, baseLabel);
            expect(fs.readFileSync(diffTargets.originalPath, 'utf8')).to.include('port: 8080');
            expect(fs.readFileSync(diffTargets.workingPath, 'utf8')).to.include('port: 9090');

            provider.dispose();
        } finally {
            await runGitCmd(['worktree', 'remove', '--force', '--', wtDir], tempRepoDir).catch(() => {});
            fs.rmSync(wtDir, { recursive: true, force: true });
        }
    });

    it('returns descriptive error reason from createReviewCheckpointWithDetails when repository is invalid or has no commits', async () => {
        const nonRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-no-git-'));
        const emptyRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-empty-git-'));
        try {
            const nonRepoResult = await createReviewCheckpointWithDetails(nonRepoDir);
            expect(nonRepoResult.checkpoint).to.be.null;
            expect(nonRepoResult.error).to.be.a('string').and.not.empty;

            await runGitCmd(['init'], emptyRepoDir);
            const emptyRepoResult = await createReviewCheckpointWithDetails(emptyRepoDir);
            expect(emptyRepoResult.checkpoint).to.be.null;
            expect(emptyRepoResult.error).to.be.a('string').and.not.empty;
        } finally {
            fs.rmSync(nonRepoDir, { recursive: true, force: true });
            fs.rmSync(emptyRepoDir, { recursive: true, force: true });
        }
    });

    it('removes newly staged files on rollbackReviewCheckpoint while preserving protected .env files and generates unique diff temp paths', async () => {
        fs.writeFileSync(path.join(tempRepoDir, '.env'), 'SECRET=keep-me\n', 'utf8');
        const cp = await createReviewCheckpoint(tempRepoDir, 'before-staged-new-file');
        expect(cp).to.not.be.null;

        const stagedNewFile = path.join(tempRepoDir, 'new-agent-module.ts');
        fs.writeFileSync(stagedNewFile, 'export const leaked = true;\n', 'utf8');
        await runGitCmd(['add', 'new-agent-module.ts'], tempRepoDir);

        const rolledBack = await rollbackReviewCheckpoint(tempRepoDir, cp!.hash);
        expect(rolledBack).to.be.true;
        expect(fs.existsSync(stagedNewFile)).to.be.false;
        expect(fs.existsSync(path.join(tempRepoDir, '.env'))).to.be.true;
        const statusOut = await runGitCmd(['status', '--porcelain'], tempRepoDir);
        expect(statusOut).to.not.include('new-agent-module.ts');

        // prepareOriginalFileForDiff called twice in the same tick must yield unique paths
        const p1 = await prepareOriginalFileForDiff(tempRepoDir, 'auth.ts');
        const p2 = await prepareOriginalFileForDiff(tempRepoDir, 'auth.ts');
        expect(p1).to.not.equal(p2);
    });

    it('scopes review checkpoints to their originating worktree and prevents cross-worktree rollback', async () => {
        const wtPath = path.join(path.dirname(tempRepoDir), `${path.basename(tempRepoDir)}-cp-scope-wt`);
        try {
            await runGitCmd(['worktree', 'add', '-b', 'feat/cp-scope', wtPath, 'main'], tempRepoDir);
            const wtCp = await createReviewCheckpoint(wtPath, 'wt-only');
            expect(wtCp).to.not.be.null;

            // Main repo listReviewCheckpoints must exclude worktree-scoped checkpoint
            const mainList = await listReviewCheckpoints(tempRepoDir);
            expect(mainList.some(c => c.id === wtCp!.id)).to.be.false;

            // Originating worktree still lists its own checkpoint
            const wtList = await listReviewCheckpoints(wtPath);
            expect(wtList.some(c => c.id === wtCp!.id)).to.be.true;

            // Direct cross-worktree rollback attempt against main repo must be rejected
            const crossOk = await rollbackReviewCheckpoint(tempRepoDir, `refs/herdr/checkpoints/${wtCp!.id}`);
            expect(crossOk).to.be.false;
        } finally {
            await runGitCmd(['worktree', 'remove', '--force', wtPath], tempRepoDir).catch(() => {});
        }
    });

    it('preserves unstaged vs staged index state when rolling back to a dirty checkpoint', async () => {
        const authFile = path.join(tempRepoDir, 'auth.ts');
        fs.writeFileSync(authFile, 'export const state = "committed";\n', 'utf8');
        await runGitCmd(['add', 'auth.ts'], tempRepoDir);
        await runGitCmd(['commit', '-m', 'set committed state'], tempRepoDir);

        // Leave auth.ts modified ONLY in working tree (unstaged ` M`)
        fs.writeFileSync(authFile, 'export const state = "unstaged-dirty";\n', 'utf8');
        const cpDirty = await createReviewCheckpoint(tempRepoDir, 'dirty-unstaged');
        expect(cpDirty).to.not.be.null;

        // Further mutate and even stage wrong changes
        fs.writeFileSync(authFile, 'export const state = "bad-staged";\n', 'utf8');
        await runGitCmd(['add', 'auth.ts'], tempRepoDir);

        const ok = await rollbackReviewCheckpoint(tempRepoDir, `refs/herdr/checkpoints/${cpDirty!.id}`);
        expect(ok).to.be.true;
        expect(fs.readFileSync(authFile, 'utf8')).to.equal('export const state = "unstaged-dirty";\n');

        // Staged index must remain clean (auth.ts must NOT become staged `M `)
        const stagedOut = await runGitCmd(['diff', '--cached', '--name-only'], tempRepoDir);
        expect(stagedOut.trim()).to.equal('');
        const statusOut = await runGitCmd(['status', '--porcelain'], tempRepoDir);
        expect(statusOut).to.include(' M auth.ts');
    });

    it('does not treat a clean merge commit HEAD checkpoint as a stash commit on rollback', async () => {
        await runGitCmd(['checkout', '-b', 'feat/merge-test'], tempRepoDir);
        fs.writeFileSync(path.join(tempRepoDir, 'feat-only.ts'), 'export const feat = 1;\n', 'utf8');
        await runGitCmd(['add', 'feat-only.ts'], tempRepoDir);
        await runGitCmd(['commit', '-m', 'add feat-only'], tempRepoDir);

        await runGitCmd(['checkout', 'main'], tempRepoDir);
        fs.writeFileSync(path.join(tempRepoDir, 'main-only.ts'), 'export const mainOnly = 1;\n', 'utf8');
        await runGitCmd(['add', 'main-only.ts'], tempRepoDir);
        await runGitCmd(['commit', '-m', 'add main-only'], tempRepoDir);

        await runGitCmd(['merge', '--no-ff', 'feat/merge-test', '-m', 'Merge feat/merge-test into main'], tempRepoDir);

        const cp = await createReviewCheckpoint(tempRepoDir, 'clean-merge-head');
        expect(cp).to.not.be.null;

        // Post-checkpoint edits and untracked garbage
        fs.writeFileSync(path.join(tempRepoDir, 'auth.ts'), 'export const broken = true;\n', 'utf8');
        fs.writeFileSync(path.join(tempRepoDir, 'extra.tmp'), 'remove me\n', 'utf8');

        const ok = await rollbackReviewCheckpoint(tempRepoDir, cp!.hash);
        expect(ok).to.be.true;

        expect(fs.existsSync(path.join(tempRepoDir, 'main-only.ts'))).to.be.true;
        expect(fs.existsSync(path.join(tempRepoDir, 'feat-only.ts'))).to.be.true;
        expect(fs.existsSync(path.join(tempRepoDir, 'extra.tmp'))).to.be.false;
        expect(fs.readFileSync(path.join(tempRepoDir, 'auth.ts'), 'utf8')).to.include('export function login');
        const statusOut = await runGitCmd(['status', '--porcelain'], tempRepoDir);
        expect(statusOut.trim()).to.equal('');
    });

    it('fails cleanly instead of falling back to HEAD when git stash create fails on a dirty repo', async () => {
        await runGitCmd(['checkout', '-b', 'feat/conflict'], tempRepoDir);
        fs.writeFileSync(path.join(tempRepoDir, 'auth.ts'), 'export const side = "feat";\n', 'utf8');
        await runGitCmd(['commit', '-am', 'feat edit'], tempRepoDir);

        await runGitCmd(['checkout', 'main'], tempRepoDir);
        fs.writeFileSync(path.join(tempRepoDir, 'auth.ts'), 'export const side = "main";\n', 'utf8');
        await runGitCmd(['commit', '-am', 'main edit'], tempRepoDir);

        try {
            await runGitCmd(['merge', 'feat/conflict'], tempRepoDir);
        } catch {
            // Expected merge conflict
        }

        const result = await createReviewCheckpointWithDetails(tempRepoDir, 'during-conflict');
        expect(result.checkpoint).to.be.null;
        expect(result.error).to.be.a('string').and.not.empty;
    });

    it('snapshots pre-existing untracked files even when nested git repo directories exist', async () => {
        const notesPath = path.join(tempRepoDir, 'notes.md');
        fs.writeFileSync(notesPath, 'keep these untracked notes\n', 'utf8');

        // Create an untracked nested git repository without commits (simulating .worktrees/<slug>/ or empty subrepo)
        const nestedWtDir = path.join(tempRepoDir, '.worktrees', 'nested-slug');
        fs.mkdirSync(nestedWtDir, { recursive: true });
        await runGitCmd(['init', '-b', 'main'], nestedWtDir);
        fs.writeFileSync(path.join(nestedWtDir, 'nested.txt'), 'nested\n', 'utf8');

        const cp = await createReviewCheckpoint(tempRepoDir, 'with-nested-repo');
        expect(cp).to.not.be.null;

        fs.writeFileSync(notesPath, 'corrupted notes\n', 'utf8');
        const junkPath = path.join(tempRepoDir, 'junk.tmp');
        fs.writeFileSync(junkPath, 'delete me\n', 'utf8');

        const ok = await rollbackReviewCheckpoint(tempRepoDir, cp!.hash);
        expect(ok).to.be.true;
        expect(fs.existsSync(notesPath)).to.be.true;
        expect(fs.readFileSync(notesPath, 'utf8')).to.equal('keep these untracked notes\n');
        expect(fs.existsSync(junkPath)).to.be.false;
    });

    it('returns an error when untracked snapshotting fails while untracked files exist', async function() {
        if (process.platform === 'win32') {
            // POSIX chmod 0o000 does not revoke read permissions on Windows NTFS
            this.skip();
        }
        const unreadablePath = path.join(tempRepoDir, 'unreadable.txt');
        fs.writeFileSync(unreadablePath, 'secret data\n', 'utf8');
        fs.chmodSync(unreadablePath, 0o000);
        try {
            const result = await createReviewCheckpointWithDetails(tempRepoDir, 'unreadable-untracked');
            expect(result.checkpoint).to.be.null;
            expect(result.error).to.be.a('string').and.not.empty;
        } finally {
            fs.chmodSync(unreadablePath, 0o644);
        }
    });

    it('prevents cross-worktree untracked file leakage when rolling back by hash on shared HEAD', async () => {
        const wtPath = path.join(path.dirname(tempRepoDir), `${path.basename(tempRepoDir)}-shared-head-wt`);
        try {
            await runGitCmd(['worktree', 'add', '-b', 'feat/shared-head', wtPath, 'main'], tempRepoDir);

            // Main repo creates a checkpoint with main-only untracked file
            const mainNotes = path.join(tempRepoDir, 'main-notes.txt');
            fs.writeFileSync(mainNotes, 'main untracked\n', 'utf8');
            const mainCp = await createReviewCheckpoint(tempRepoDir, 'main-cp');
            expect(mainCp).to.not.be.null;

            // Linked worktree on the exact same HEAD creates a newer checkpoint with wt-only untracked file
            await new Promise(r => setTimeout(r, 10));
            const wtSecret = path.join(wtPath, 'wt-secret.txt');
            fs.writeFileSync(wtSecret, 'worktree untracked\n', 'utf8');
            const wtCp = await createReviewCheckpoint(wtPath, 'wt-cp');
            expect(wtCp).to.not.be.null;
            expect(wtCp!.hash).to.equal(mainCp!.hash);

            // Rolling back main repo by hash must restore main-notes.txt and NOT leak wt-secret.txt
            fs.writeFileSync(mainNotes, 'mutated main notes\n', 'utf8');
            const ok = await rollbackReviewCheckpoint(tempRepoDir, mainCp!.hash);
            expect(ok).to.be.true;
            expect(fs.existsSync(path.join(tempRepoDir, 'wt-secret.txt'))).to.be.false;
            expect(fs.existsSync(mainNotes)).to.be.true;
            expect(fs.readFileSync(mainNotes, 'utf8')).to.equal('main untracked\n');
        } finally {
            await runGitCmd(['worktree', 'remove', '--force', wtPath], tempRepoDir).catch(() => {});
            fs.rmSync(wtPath, { recursive: true, force: true });
        }
    });

    it('removes files that were unstaged-deleted at checkpoint time and recreated by an agent on rollback (both cleanUntracked true and false)', async () => {
        const configFile = path.join(tempRepoDir, 'config.ts');
        // Unstaged delete of tracked config.ts before creating checkpoint
        fs.unlinkSync(configFile);
        const cp = await createReviewCheckpoint(tempRepoDir, 'unstaged-delete-cp');
        expect(cp).to.not.be.null;

        // 1. Agent recreates config.ts -> rollback with default cleanUntracked: true must delete it again
        fs.writeFileSync(configFile, 'export const recreated = true;\n', 'utf8');
        const okClean = await rollbackReviewCheckpoint(tempRepoDir, `refs/herdr/checkpoints/${cp!.id}`, { cleanUntracked: true });
        expect(okClean).to.be.true;
        expect(fs.existsSync(configFile)).to.be.false;

        // 2. Agent recreates config.ts and creates an unrelated untracked file -> rollback with cleanUntracked: false
        //    must still remove recreated config.ts while preserving the unrelated untracked file
        fs.writeFileSync(configFile, 'export const recreatedAgain = true;\n', 'utf8');
        const keepUntracked = path.join(tempRepoDir, 'keep-me.txt');
        fs.writeFileSync(keepUntracked, 'do not delete\n', 'utf8');

        const okNoClean = await rollbackReviewCheckpoint(tempRepoDir, `refs/herdr/checkpoints/${cp!.id}`, { cleanUntracked: false });
        expect(okNoClean).to.be.true;
        expect(fs.existsSync(configFile)).to.be.false;
        expect(fs.existsSync(keepUntracked)).to.be.true;
    });

    it('uses baseCheckpoint in HerdrReviewChangesProvider.getChildren() in Current Workspace mode', async () => {
        const authFile = path.join(tempRepoDir, 'auth.ts');
        const configFile = path.join(tempRepoDir, 'config.ts');

        // Pre-checkpoint uncommitted edit to config.ts
        fs.writeFileSync(configFile, 'export const config = { port: 7070 };\n', 'utf8');
        const cp = await createReviewCheckpoint(tempRepoDir, 'current-ws-base');
        expect(cp).to.not.be.null;

        // Commit a post-checkpoint change to auth.ts (so HEAD diff no longer shows auth.ts, but checkpoint diff does)
        fs.writeFileSync(authFile, 'export const authV2 = true;\n', 'utf8');
        await runGitCmd(['add', 'auth.ts'], tempRepoDir);
        await runGitCmd(['commit', '-m', 'feat: post-checkpoint commit'], tempRepoDir);

        const provider = new HerdrReviewChangesProvider(async () => tempRepoDir, 'flat');
        try {
            // Without baseCheckpoint: HEAD-based -> only uncommitted config.ts appears
            const headItems = await provider.getChildren();
            expect(headItems.map(i => i.change.filePath)).to.deep.equal(['config.ts']);

            // With baseCheckpoint: checkpoint-based -> post-checkpoint committed auth.ts appears, unchanged config.ts does not
            provider.setBaseCheckpoint(cp!);
            const cpItems = await provider.getChildren();
            expect(cpItems.map(i => i.change.filePath)).to.deep.equal(['auth.ts']);
        } finally {
            provider.dispose();
        }
    });
});
