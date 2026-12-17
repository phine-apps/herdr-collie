/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import '../helpers/mockVscode';
import * as l10n from '@vscode/l10n';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import cp = require('child_process');
import {
    detectLanguage,
    extractSnippet,
    formatReviewFeedback,
    HerdrReviewController,
    HerdrReviewChangesProvider,
    ReviewTarget,
    ReviewCommentItem,
    parseGitStatusPorcelain,
    parseGitDiffNameStatus,
    getWorktreeChangedFiles,
    validateCheckpointRef,
    listReviewCheckpoints,
    deleteReviewCheckpoint,
    computeWorktreeScopeId,
    cleanDiffCache,
    getDiffCacheDir,
    prepareOriginalFileForDiff,
    buildReviewChangeTree,
    ReviewFolderTreeItem
} from '../../reviewManager';

describe('reviewManager Unit Tests', () => {
    describe('detectLanguage', () => {
        it('detects common programming and markup languages from extension', () => {
            expect(detectLanguage('src/auth.ts')).to.equal('typescript');
            expect(detectLanguage('components/Button.tsx')).to.equal('tsx');
            expect(detectLanguage('index.js')).to.equal('javascript');
            expect(detectLanguage('app.py')).to.equal('python');
            expect(detectLanguage('main.rs')).to.equal('rust');
            expect(detectLanguage('server.go')).to.equal('go');
            expect(detectLanguage('config.json')).to.equal('json');
            expect(detectLanguage('README.md')).to.equal('markdown');
            expect(detectLanguage('styles.css')).to.equal('css');
            expect(detectLanguage('script.sh')).to.equal('bash');
            expect(detectLanguage('query.sql')).to.equal('sql');
        });

        it('returns text for unknown extensions or extensionless files', () => {
            expect(detectLanguage('Dockerfile')).to.equal('text');
            expect(detectLanguage('LICENSE')).to.equal('text');
            expect(detectLanguage('data.xyz')).to.equal('text');
        });
    });

    describe('extractSnippet', () => {
        const sampleCode = [
            'function add(a: number, b: number): number {',
            '    // Sum two numbers',
            '    const result = a + b;',
            '    return result;',
            '}'
        ].join('\n');

        it('extracts single line snippet correctly (1-based)', () => {
            const snippet = extractSnippet(sampleCode, 3, 3);
            expect(snippet).to.equal('    const result = a + b;');
        });

        it('extracts multi-line snippet correctly', () => {
            const snippet = extractSnippet(sampleCode, 2, 4);
            expect(snippet).to.equal([
                '    // Sum two numbers',
                '    const result = a + b;',
                '    return result;'
            ].join('\n'));
        });

        it('handles out of bounds gracefully', () => {
            expect(extractSnippet(sampleCode, 10, 15)).to.equal('');
            expect(extractSnippet(sampleCode, 4, 2)).to.equal('');
            expect(extractSnippet('', 1, 2)).to.equal('');
        });

        it('truncates snippet when exceeding maxLines', () => {
            const longCode = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
            const snippet = extractSnippet(longCode, 1, 40, 6);
            expect(snippet).to.include('line 1');
            expect(snippet).to.include('line 40');
            expect(snippet).to.include('truncated');
        });
    });

    describe('formatReviewFeedback', () => {
        it('returns empty string when comments list is empty', () => {
            expect(formatReviewFeedback([])).to.equal('');
            expect(formatReviewFeedback(null as any)).to.equal('');
        });

        it('formats structured markdown prompt with single and multi-line comments', () => {
            const comments: ReviewCommentItem[] = [
                {
                    id: 'c1',
                    filePath: 'src/auth.ts',
                    fileName: 'auth.ts',
                    startLine: 45,
                    endLine: 47,
                    codeSnippet: 'if (!user) {\n    throw new Error("404");\n}',
                    commentText: 'Use AuthUserNotFoundError instead of generic Error.'
                },
                {
                    id: 'c2',
                    filePath: 'src/auth.ts',
                    fileName: 'auth.ts',
                    startLine: 12,
                    endLine: 12,
                    commentText: 'Remove unused import.'
                },
                {
                    id: 'c3',
                    filePath: 'src/config.ts',
                    fileName: 'config.ts',
                    startLine: 8,
                    endLine: 8,
                    codeSnippet: 'export const DEBUG = true;',
                    commentText: 'Never hardcode DEBUG to true in production.'
                }
            ];

            const prompt = formatReviewFeedback(comments, {
                agentName: 'claude',
                branchName: 'feat/login-flow',
                customInstruction: 'Make sure all tests in auth.test.ts pass.'
            });

            expect(prompt).to.include('## 🔍 Code Review Feedback to claude');
            expect(prompt).to.include('**Branch / Worktree:** `feat/login-flow`');
            expect(prompt).to.include('### 📄 `src/auth.ts`');
            expect(prompt).to.include('### 📄 `src/config.ts`');
            expect(prompt).to.include('#### 💬 Line 12');
            expect(prompt).to.include('#### 💬 Lines 45-47');
            expect(prompt).to.include('```typescript');
            expect(prompt).to.include('> Use AuthUserNotFoundError instead of generic Error.');
            expect(prompt).to.include('> Remove unused import.');
            expect(prompt).to.include('**Additional Instructions:**');
            expect(prompt).to.include('Make sure all tests in auth.test.ts pass.');
        });

        it('appends Outer-Loop Rule Crystallization section when crystallizeRule is enabled', () => {
            const comments: ReviewCommentItem[] = [
                {
                    id: 'c1',
                    filePath: 'src/executors.ts',
                    fileName: 'executors.ts',
                    startLine: 20,
                    endLine: 20,
                    commentText: 'Always pass arguments as discrete array to execFile instead of shell string interpolation.'
                }
            ];

            const prompt = formatReviewFeedback(comments, {
                agentName: 'claude',
                crystallizeRule: true,
                targetRuleFile: 'AGENTS.md'
            });

            expect(prompt).to.include('### 🔄 Outer-Loop Rule Crystallization (`AGENTS.md`)');
            expect(prompt).to.include('append a concise rule to `AGENTS.md` to prevent recurrence');
        });
    });

    describe('HerdrReviewController', () => {
        it('manages pending comments lifecycle and notifications', () => {
            const controller = new HerdrReviewController();
            expect(controller.commentCount).to.equal(0);
            expect(controller.getPendingComments()).to.deep.equal([]);

            const item1: ReviewCommentItem = {
                id: '1',
                filePath: 'src/app.ts',
                fileName: 'app.ts',
                startLine: 5,
                endLine: 5,
                commentText: 'Fix variable naming.'
            };

            controller.addComment(item1);
            expect(controller.commentCount).to.equal(1);
            expect(controller.getPendingComments()).to.deep.equal([item1]);

            const prompt = controller.formatPrompt();
            expect(prompt).to.include('src/app.ts');
            expect(prompt).to.include('Fix variable naming.');

            controller.removeComment('1');
            expect(controller.commentCount).to.equal(0);

            controller.addComment(item1);
            controller.clearAll();
            expect(controller.commentCount).to.equal(0);

            // Test addCommentFromEditor
            const mockUri = { fsPath: '/path/to/project/src/index.ts' } as any;
            const created = controller.addCommentFromEditor(mockUri, 10, 15, 'Check return type', 'return true;');
            expect(created.fileName).to.equal('index.ts');
            expect(created.startLine).to.equal(10);
            expect(created.endLine).to.equal(15);
            expect(created.commentText).to.equal('Check return type');
            expect(created.codeSnippet).to.equal('return true;');
            expect(controller.commentCount).to.equal(1);

            controller.dispose();
        });

        it('submitSafely preserves comments on cancelled or failed delivery and clears only on success (All-or-Nothing)', async () => {
            const controller = new HerdrReviewController();

            // 1. Empty queue returns false immediately
            let called = false;
            const emptyRes = await controller.submitSafely(async () => {
                called = true;
                return true;
            });
            expect(emptyRes).to.be.false;
            expect(called).to.be.false;

            controller.addComment({
                id: 'c1',
                filePath: 'src/auth.ts',
                fileName: 'auth.ts',
                startLine: 10,
                endLine: 12,
                commentText: 'Validate token expiration.'
            });
            expect(controller.commentCount).to.equal(1);

            // 2. Cancelled delivery (returns false) preserves all comments
            const cancelRes = await controller.submitSafely(async (prompt) => {
                expect(prompt).to.include('Validate token expiration.');
                return false;
            });
            expect(cancelRes).to.be.false;
            expect(controller.commentCount).to.equal(1);

            // 3. Thrown error during delivery preserves all comments
            const errorRes = await controller.submitSafely(async () => {
                throw new Error('Socket disconnected');
            });
            expect(errorRes).to.be.false;
            expect(controller.commentCount).to.equal(1);

            // 4. Successful delivery (returns true) clears all comments
            let deliveredPrompt = '';
            const successRes = await controller.submitSafely(
                async (prompt) => {
                    deliveredPrompt = prompt;
                    return true;
                },
                { branchName: 'feat/safe-review', crystallizeRule: true }
            );
            expect(successRes).to.be.true;
            expect(deliveredPrompt).to.include('feat/safe-review');
            expect(deliveredPrompt).to.include('Outer-Loop Rule Crystallization');
            expect(controller.commentCount).to.equal(0);

            controller.dispose();
        });
    });

    describe('parseGitStatusPorcelain', () => {
        it('parses porcelain status output into structured ChangedFileInfo objects', () => {
            const sampleStatus = [
                ' M src/auth.ts',
                'M  src/user.ts',
                'A  src/newModule.ts',
                '?? src/untracked.ts',
                ' D src/deleted.ts',
                'R  src/old.ts -> src/renamed.ts'
            ].join('\n');

            const result = parseGitStatusPorcelain(sampleStatus, '/repo');
            expect(result).to.have.length(6);

            expect(result[0]).to.deep.include({
                filePath: 'src/auth.ts',
                fileName: 'auth.ts',
                status: 'M',
                statusLabel: 'Modified'
            });

            expect(result[2]).to.deep.include({
                filePath: 'src/newModule.ts',
                fileName: 'newModule.ts',
                status: 'A',
                statusLabel: 'Added'
            });

            expect(result[3]).to.deep.include({
                filePath: 'src/untracked.ts',
                fileName: 'untracked.ts',
                status: '??',
                statusLabel: 'Untracked'
            });

            expect(result[4]).to.deep.include({
                filePath: 'src/deleted.ts',
                fileName: 'deleted.ts',
                status: 'D',
                statusLabel: 'Deleted'
            });

            expect(result[5]).to.deep.include({
                filePath: 'src/renamed.ts',
                fileName: 'renamed.ts',
                status: 'R',
                statusLabel: 'Renamed'
            });
        });

        it('prioritizes Deleted status for AD, MD, and DD composite porcelain entries', () => {
            const sample = [
                'AD src/staged-then-deleted.ts',
                'MD src/modified-then-deleted.ts',
                'DD src/both-deleted.ts'
            ].join('\n');
            const parsed = parseGitStatusPorcelain(sample, '/repo');
            expect(parsed.map(p => p.status)).to.deep.equal(['D', 'D', 'D']);
        });

        it('returns empty array on empty or whitespace status output', () => {
            expect(parseGitStatusPorcelain('', '/repo')).to.deep.equal([]);
            expect(parseGitStatusPorcelain('   \n  ', '/repo')).to.deep.equal([]);
        });

        it('unquotes Git C-style escaped and octal UTF-8 paths in porcelain output', () => {
            // "docs/テスト.txt" -> UTF-8 bytes in octal: \343\203\206\343\202\271\343\203\210
            const sample = [
                '?? "docs/\\343\\203\\206\\343\\202\\271\\343\\203\\210.txt"',
                'R  "src/old \\"name\\".ts" -> "src/new \\\\name.ts"'
            ].join('\n');

            const result = parseGitStatusPorcelain(sample, '/repo');
            expect(result).to.have.length(2);
            expect(result[0].filePath).to.equal('docs/テスト.txt');
            expect(result[1].originalFilePath).to.equal('src/old "name".ts');
            expect(result[1].filePath).to.equal('src/new \\name.ts');
        });
    });

    describe('validateCheckpointRef', () => {
        it('accepts valid git commit hashes and ref names', () => {
            expect(validateCheckpointRef('a1b2c3d4e5f6')).to.be.true;
            expect(validateCheckpointRef('refs/herdr/checkpoints/checkpoint_123_test')).to.be.true;
            expect(validateCheckpointRef('HEAD')).to.be.true;
            expect(validateCheckpointRef('main')).to.be.true;
        });

        it('rejects refs starting with a hyphen to prevent option injection', () => {
            expect(validateCheckpointRef('-f')).to.be.false;
            expect(validateCheckpointRef('--ours')).to.be.false;
            expect(validateCheckpointRef('--patch')).to.be.false;
        });

        it('rejects empty, null, or whitespace-only inputs', () => {
            expect(validateCheckpointRef('')).to.be.false;
            expect(validateCheckpointRef('   ')).to.be.false;
            expect(validateCheckpointRef(undefined as any)).to.be.false;
        });

        it('rejects path traversal or invalid characters', () => {
            expect(validateCheckpointRef('../../etc/passwd')).to.be.false;
            expect(validateCheckpointRef('refs/heads//main')).to.be.false;
            expect(validateCheckpointRef('commit; rm -rf /')).to.be.false;
        });
    });

    describe('cleanDiffCache', () => {
        it('cleans files older than maxAgeMs and preserves fresh files', () => {
            const cacheDir = getDiffCacheDir();
            if (!fs.existsSync(cacheDir)) {
                fs.mkdirSync(cacheDir, { recursive: true });
            }

            const oldFile = path.join(cacheDir, `test_old_${Date.now()}.tmp`);
            const newFile = path.join(cacheDir, `test_new_${Date.now()}.tmp`);

            fs.writeFileSync(oldFile, 'old content', 'utf8');
            fs.writeFileSync(newFile, 'new content', 'utf8');

            // Artificially change mtime of oldFile to 2 hours ago
            const twoHoursAgo = (Date.now() - 7200000) / 1000;
            fs.utimesSync(oldFile, twoHoursAgo, twoHoursAgo);

            // Run cleanup with 1 hour threshold (3600000ms)
            cleanDiffCache(3600000);

            expect(fs.existsSync(oldFile)).to.be.false;
            expect(fs.existsSync(newFile)).to.be.true;

            // Clean up newFile
            cleanDiffCache(0);
            expect(fs.existsSync(newFile)).to.be.false;
        });

        it('uses a private randomized 0700 diff cache dir and writes 0600 temp files on POSIX', async () => {
            const cacheDir = getDiffCacheDir();
            expect(path.basename(cacheDir)).to.match(/^herdr-collie-diff-.+/);
            if (process.platform !== 'win32') {
                const dirMode = fs.lstatSync(cacheDir).mode & 0o777;
                expect(dirMode).to.equal(0o700);
            }

            const origExecFile = cp.execFile;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(null, 'secret content\n', '');
                return {} as any;
            };
            try {
                const tempFile = await prepareOriginalFileForDiff('/tmp/fake-repo', 'src/secret.ts', 'HEAD');
                expect(tempFile).to.be.a('string');
                expect(path.dirname(tempFile!)).to.equal(cacheDir);
                if (process.platform !== 'win32') {
                    const fileMode = fs.lstatSync(tempFile!).mode & 0o777;
                    expect(fileMode).to.equal(0o600);
                }
                cleanDiffCache(0);
            } finally {
                (cp as any).execFile = origExecFile;
            }
        });
    });

    describe('formatReviewFeedback (Adversarial Breakout Prevention)', () => {
        it('safely wraps snippets containing triple backticks without breaking markdown fence', () => {
            const comments: ReviewCommentItem[] = [{
                id: 'c1',
                filePath: 'src/exploit.ts',
                fileName: 'exploit.ts',
                startLine: 10,
                endLine: 10,
                commentText: 'Needs refactoring',
                codeSnippet: 'const inject = "```";\nconsole.log(inject);',
                createdAt: Date.now()
            }];

            const feedback = formatReviewFeedback(comments);
            expect(feedback).to.include('````typescript');
            expect(feedback).to.include('const inject = "```";');
        });
    });

    describe('buildReviewChangeTree (Hierarchical & Compact Folders)', () => {
        it('returns empty array when changes list is empty', () => {
            expect(buildReviewChangeTree([], '/repo')).to.deep.equal([]);
        });

        it('compacts single-child folder chains without direct files into a single folder item', () => {
            const changes = parseGitStatusPorcelain([
                ' M src/test/unit/agentHUD.test.ts',
                'A  src/test/unit/l10n.test.ts',
                ' M package.json'
            ].join('\n'), '/repo');

            const tree = buildReviewChangeTree(changes, '/repo');
            // Top level should have 1 compacted folder ('src/test/unit') and 1 root file ('package.json')
            expect(tree).to.have.length(2);

            const folderNode = tree[0] as ReviewFolderTreeItem;
            expect(folderNode).to.be.instanceOf(ReviewFolderTreeItem);
            expect(folderNode.isFolder).to.be.true;
            expect(folderNode.folderLabel).to.equal('src/test/unit');
            expect(folderNode.folderPath).to.equal('src/test/unit');
            expect(folderNode.command).to.be.undefined;
            expect(folderNode.children).to.have.length(2);
            expect(folderNode.children[0].change.fileName).to.equal('agentHUD.test.ts');
            expect(folderNode.children[0].description).to.equal('[Modified]');
            expect(folderNode.children[1].change.fileName).to.equal('l10n.test.ts');
            expect(folderNode.children[1].description).to.equal('[Added]');

            const rootFileNode = tree[1];
            expect(rootFileNode.isFolder).to.be.false;
            expect(rootFileNode.change.fileName).to.equal('package.json');
            expect(rootFileNode.description).to.equal('[Modified]');
        });

        it('preserves parent folder split when folder contains both direct files and nested subfolders', () => {
            const changes = parseGitStatusPorcelain([
                ' M src/extension.ts',
                ' M src/test/unit/reviewManager.test.ts'
            ].join('\n'), '/repo');

            const tree = buildReviewChangeTree(changes, '/repo');
            expect(tree).to.have.length(1);

            const srcFolder = tree[0] as ReviewFolderTreeItem;
            expect(srcFolder.isFolder).to.be.true;
            expect(srcFolder.folderLabel).to.equal('src');
            expect(srcFolder.children).to.have.length(2);

            // Subfolder 'test/unit' should be compacted inside 'src', ordered before file 'extension.ts'
            const nestedFolder = srcFolder.children[0] as ReviewFolderTreeItem;
            expect(nestedFolder.isFolder).to.be.true;
            expect(nestedFolder.folderLabel).to.equal('test/unit');
            expect(nestedFolder.folderPath).to.equal('src/test/unit');
            expect(nestedFolder.children).to.have.length(1);
            expect(nestedFolder.children[0].change.fileName).to.equal('reviewManager.test.ts');

            const directFile = srcFolder.children[1];
            expect(directFile.isFolder).to.be.false;
            expect(directFile.change.fileName).to.equal('extension.ts');
        });
    });

    describe('Cross-Worktree Diff Parsing & Comment Root Pathing', () => {
        it('parseGitDiffNameStatus parses added, modified, deleted, and renamed entries', () => {
            const output = [
                'A\tsrc/newFile.ts',
                'M\tsrc/existing.ts',
                'D\tsrc/removed.ts',
                'R100\tsrc/oldName.ts\tsrc/newName.ts'
            ].join('\n');

            const parsed = parseGitDiffNameStatus(output, '/tmp/wt-feature');
            expect(parsed).to.have.lengthOf(4);
            expect(parsed[0]).to.include({ filePath: 'src/newFile.ts', status: 'A' });
            expect(parsed[1]).to.include({ filePath: 'src/existing.ts', status: 'M' });
            expect(parsed[2]).to.include({ filePath: 'src/removed.ts', status: 'D' });
            expect(parsed[3]).to.include({ filePath: 'src/newName.ts', originalFilePath: 'src/oldName.ts', status: 'R' });
        });

        it('addCommentFromEditor resolves relative path using explicit targetRootPath when reviewing a worktree', () => {
            const controller = new HerdrReviewController();
            const vscodeMock = require('vscode');
            const wtRoot = path.join('/tmp', 'project-feat-review');
            const uri = vscodeMock.Uri.file(path.join(wtRoot, 'src', 'auth.ts'));

            const added = controller.addCommentFromEditor(uri, 12, 15, 'Add rate limit', 'login()', wtRoot);
            expect(added.filePath).to.equal('src/auth.ts');
            controller.dispose();
        });

        it('addCommentFromEditor preserves ..-prefixed filenames and resolves symlinked targetRootPath', () => {
            const controller = new HerdrReviewController();
            const vscodeMock = require('vscode');
            const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-review-rel-'));
            const realWt = path.join(tempRoot, 'real-wt');
            const linkWt = path.join(tempRoot, 'link-wt');
            fs.mkdirSync(path.join(realWt, 'src'), { recursive: true });
            fs.writeFileSync(path.join(realWt, 'src', 'auth.ts'), 'export function auth() {}\n', 'utf8');
            fs.symlinkSync(realWt, linkWt, process.platform === 'win32' ? 'junction' : undefined);

            try {
                const dotDotUri = vscodeMock.Uri.file(path.join(realWt, '..env'));
                const addedDotDot = controller.addCommentFromEditor(dotDotUri, 1, 1, 'Check env', 'KEY=1', realWt);
                expect(addedDotDot.filePath).to.equal('..env');

                const symlinkFileUri = vscodeMock.Uri.file(path.join(realWt, 'src', 'auth.ts'));
                const addedSymlink = controller.addCommentFromEditor(symlinkFileUri, 5, 6, 'Check symlink', 'auth()', linkWt);
                expect(addedSymlink.filePath).to.equal('src/auth.ts');
            } finally {
                controller.dispose();
                fs.rmSync(tempRoot, { recursive: true, force: true });
            }
        });

        it('localizes statusLabel in parseGitDiffNameStatus and getWorktreeChangedFiles when l10n bundle is active', async () => {
            const origExecFile = cp.execFile;
            l10n.config({
                contents: {
                    Added: '追加',
                    Modified: '変更',
                    Deleted: '削除',
                    Renamed: '名前変更',
                    Untracked: '未追跡'
                }
            });
            try {
                const parsed = parseGitDiffNameStatus(
                    ['A\tsrc/a.ts', 'M\tsrc/m.ts', 'D\tsrc/d.ts', 'R100\tsrc/old.ts\tsrc/new.ts'].join('\n'),
                    '/tmp/wt-l10n'
                );
                expect(parsed.map(p => p.statusLabel)).to.deep.equal(['追加', '変更', '削除', '名前変更']);

                (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                    if (args[0] === 'diff') {
                        callback?.(null, 'M\tsrc/tracked.ts\n', '');
                    } else if (args[0] === 'ls-files') {
                        callback?.(null, 'src/untracked.ts\n', '');
                    } else {
                        callback?.(null, '', '');
                    }
                    return {} as any;
                };

                const changes = await getWorktreeChangedFiles('/tmp/wt-l10n', 'HEAD');
                expect(changes.map(c => ({ filePath: c.filePath, statusLabel: c.statusLabel }))).to.deep.equal([
                    { filePath: 'src/tracked.ts', statusLabel: '変更' },
                    { filePath: 'src/untracked.ts', statusLabel: '未追跡' }
                ]);
            } finally {
                (cp as any).execFile = origExecFile;
                l10n.config({ contents: {} });
            }
        });
    });

    describe('listReviewCheckpoints', () => {
        it('prefers embedded checkpoint ID timestamp over Git commit timestamp and falls back when ID has no timestamp', async () => {
            const origExecFile = cp.execFile;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                const stdout = [
                    'herdr/checkpoints/checkpoint_1700000000123_pre-review-submit|aaaaaaa1|1600000000 +0000',
                    'herdr/checkpoints/custom_named_ref|bbbbbbb2|1650000000 +0000'
                ].join('\n');
                callback?.(null, stdout, '');
                return {} as any;
            };

            try {
                const checkpoints = await listReviewCheckpoints('/tmp/fake-repo');
                expect(checkpoints).to.have.lengthOf(2);
                expect(checkpoints[0]).to.deep.equal({
                    id: 'checkpoint_1700000000123_pre-review-submit',
                    hash: 'aaaaaaa1',
                    timestamp: 1700000000123,
                    description: 'checkpoint_1700000000123_pre-review-submit'
                });
                expect(checkpoints[1]).to.deep.equal({
                    id: 'custom_named_ref',
                    hash: 'bbbbbbb2',
                    timestamp: 1650000000000,
                    description: 'custom_named_ref'
                });
            } finally {
                (cp as any).execFile = origExecFile;
            }
        });
    });

    describe('deleteReviewCheckpoint', () => {
        it('deletes both main checkpoint ref and companion untracked ref when checkpoint exists', async () => {
            const origExecFile = cp.execFile;
            const calls: string[][] = [];
            const repoRoot = '/tmp/fake-repo';
            const scopeId = computeWorktreeScopeId(repoRoot);
            const cpId = `checkpoint_1700000000123_wt_${scopeId}_pre-review`;

            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                calls.push(args);
                if (args[0] === 'rev-parse') {
                    callback?.(null, 'aaaaaaa1\n', '');
                } else {
                    callback?.(null, '', '');
                }
                return {} as any;
            };

            try {
                const ok = await deleteReviewCheckpoint(repoRoot, cpId);
                expect(ok).to.be.true;
                expect(calls).to.deep.equal([
                    ['rev-parse', '--verify', '--quiet', `refs/herdr/checkpoints/${cpId}`],
                    ['update-ref', '-d', `refs/herdr/checkpoints/${cpId}`],
                    ['update-ref', '-d', `refs/herdr/checkpoint-untracked/${cpId}`]
                ]);
            } finally {
                (cp as any).execFile = origExecFile;
            }
        });

        it('rejects invalid refs, nested paths, and checkpoints scoped to a different worktree', async () => {
            expect(await deleteReviewCheckpoint('/tmp/fake-repo', '--force')).to.be.false;
            expect(await deleteReviewCheckpoint('/tmp/fake-repo', '../heads/main')).to.be.false;
            expect(await deleteReviewCheckpoint('/tmp/fake-repo', 'heads/main')).to.be.false;
            expect(await deleteReviewCheckpoint('/tmp/fake-repo', 'checkpoint_1700000000123_wt_00000000_pre-review')).to.be.false;
        });

        it('returns false when checkpoint ref does not exist', async () => {
            const origExecFile = cp.execFile;
            (cp as any).execFile = (_file: string, _args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                callback?.(new Error('not found'), '', '');
                return {} as any;
            };

            try {
                const ok = await deleteReviewCheckpoint('/tmp/fake-repo', 'custom_missing_cp');
                expect(ok).to.be.false;
            } finally {
                (cp as any).execFile = origExecFile;
            }
        });
    });

    describe('parseGitStatusPorcelain arrow filename handling', () => {
        it('does not split non-rename filenames containing " -> " while still parsing renames and copies', () => {
            const output = [
                '?? notes -> draft.txt',
                ' M docs/a -> b.md',
                'R  old/file.ts -> new/file.ts',
                'C  src/orig.ts -> src/copy.ts'
            ].join('\n');

            const parsed = parseGitStatusPorcelain(output, '/repo');
            expect(parsed).to.have.lengthOf(4);

            expect(parsed[0].status).to.equal('??');
            expect(parsed[0].filePath).to.equal('notes -> draft.txt');
            expect(parsed[0].originalFilePath).to.be.undefined;

            expect(parsed[1].status).to.equal('M');
            expect(parsed[1].filePath).to.equal('docs/a -> b.md');
            expect(parsed[1].originalFilePath).to.be.undefined;

            expect(parsed[2].status).to.equal('R');
            expect(parsed[2].originalFilePath).to.equal('old/file.ts');
            expect(parsed[2].filePath).to.equal('new/file.ts');

            expect(parsed[3].originalFilePath).to.equal('src/orig.ts');
            expect(parsed[3].filePath).to.equal('src/copy.ts');
        });
    });

    describe('HerdrReviewChangesProvider async race protection', () => {
        it('drops stale getChildren results when switching review targets mid-flight', async () => {
            const origExecFile = cp.execFile;
            let resolveWorktreeAMergeBase!: () => void;
            const worktreeA: ReviewTarget = {
                kind: 'worktree',
                repoRoot: '/repos/main',
                worktreePath: '/repos/wt-a',
                branchName: 'feat/a',
                label: 'feat/a'
            };
            const worktreeB: ReviewTarget = {
                kind: 'worktree',
                repoRoot: '/repos/main',
                worktreePath: '/repos/wt-b',
                branchName: 'feat/b',
                label: 'feat/b'
            };

            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                const cwd = typeof optionsOrCb === 'object' ? optionsOrCb?.cwd : undefined;
                if (args[0] === 'rev-parse' && args[1] === '--verify') {
                    const ref = args[args.length - 1];
                    if (cwd === '/repos/wt-a' && ref === 'main') {
                        callback?.(null, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', '');
                    } else if (cwd === '/repos/wt-b' && ref === 'master') {
                        callback?.(null, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n', '');
                    } else {
                        callback?.(new Error('unknown ref'), '', '');
                    }
                    return {} as any;
                }
                if (args[0] === 'merge-base') {
                    if (cwd === '/repos/wt-a') {
                        resolveWorktreeAMergeBase = () => callback?.(null, '1111111111111111111111111111111111111111\n', '');
                        return {} as any;
                    }
                    callback?.(null, '2222222222222222222222222222222222222222\n', '');
                    return {} as any;
                }
                if (args[0] === 'diff' && args[1] === '--name-status') {
                    callback?.(null, cwd === '/repos/wt-b' ? 'M\tsrc/b.ts\n' : 'M\tsrc/a.ts\n', '');
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            };

            const provider = new HerdrReviewChangesProvider(async () => '/repos/main', 'flat');
            try {
                provider.setReviewTarget(worktreeA);
                const stalePromise = provider.getChildren();

                // Switch to worktreeB and complete its load while worktreeA's merge-base is still pending
                provider.setReviewTarget(worktreeB);
                const freshItems = await provider.getChildren();
                expect(freshItems.map(i => i.change.filePath)).to.deep.equal(['src/b.ts']);
                expect(provider.getEffectiveBaseRef()).to.equal('2222222222222222222222222222222222222222');
                expect(provider.getEffectiveBaseLabel()).to.equal('master');
                expect(worktreeB.baseBranch).to.equal('master');

                // Now resolve stale worktreeA merge-base -> must abort without corrupting worktreeB state
                resolveWorktreeAMergeBase();
                const staleItems = await stalePromise;
                expect(staleItems).to.deep.equal([]);
                expect(provider.getEffectiveBaseRef()).to.equal('2222222222222222222222222222222222222222');
                expect(provider.getEffectiveBaseLabel()).to.equal('master');
                expect(worktreeB.baseBranch).to.equal('master');
                expect(worktreeA.baseBranch).to.be.undefined;
            } finally {
                (cp as any).execFile = origExecFile;
                provider.dispose();
            }
        });

        it('handles clearing reviewTarget to null mid-flight without throwing TypeError', async () => {
            const origExecFile = cp.execFile;
            let resolveMergeBase!: () => void;
            let signalMergeBaseStarted!: () => void;
            const mergeBaseStarted = new Promise<void>(r => { signalMergeBaseStarted = r; });
            const worktreeA: ReviewTarget = {
                kind: 'worktree',
                repoRoot: '/repos/main',
                worktreePath: '/repos/wt-a',
                branchName: 'feat/a',
                label: 'feat/a'
            };

            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (args[0] === 'rev-parse' && args[1] === '--verify') {
                    callback?.(null, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', '');
                    return {} as any;
                }
                if (args[0] === 'merge-base') {
                    resolveMergeBase = () => callback?.(null, '1111111111111111111111111111111111111111\n', '');
                    signalMergeBaseStarted();
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            };

            const provider = new HerdrReviewChangesProvider(async () => '/repos/main', 'flat');
            try {
                provider.setReviewTarget(worktreeA);
                const inflight = provider.getChildren();
                await mergeBaseStarted;

                provider.setReviewTarget(null);
                resolveMergeBase();
                const items = await inflight;
                expect(items).to.deep.equal([]);
                expect(provider.getEffectiveBaseRef()).to.equal('HEAD');
                expect(provider.getEffectiveBaseLabel()).to.equal('HEAD');
            } finally {
                (cp as any).execFile = origExecFile;
                provider.dispose();
            }
        });

        it('preserves baseCheckpoint override when an earlier worktree merge-base resolves late', async () => {
            const origExecFile = cp.execFile;
            let resolveMergeBase!: () => void;
            let signalMergeBaseStarted!: () => void;
            const mergeBaseStarted = new Promise<void>(r => { signalMergeBaseStarted = r; });
            const worktreeA: ReviewTarget = {
                kind: 'worktree',
                repoRoot: '/repos/main',
                worktreePath: '/repos/wt-a',
                branchName: 'feat/a',
                label: 'feat/a'
            };

            (cp as any).execFile = (_file: string, args: string[], optionsOrCb?: any, cb?: any) => {
                const callback = typeof optionsOrCb === 'function' ? optionsOrCb : cb;
                if (args[0] === 'rev-parse' && args[1] === '--verify') {
                    callback?.(null, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', '');
                    return {} as any;
                }
                if (args[0] === 'merge-base') {
                    resolveMergeBase = () => callback?.(null, '1111111111111111111111111111111111111111\n', '');
                    signalMergeBaseStarted();
                    return {} as any;
                }
                callback?.(null, '', '');
                return {} as any;
            };

            const provider = new HerdrReviewChangesProvider(async () => '/repos/main', 'flat');
            try {
                provider.setReviewTarget(worktreeA);
                const inflight = provider.getChildren();
                await mergeBaseStarted;

                provider.setBaseCheckpoint({
                    id: 'cp1',
                    hash: 'deadbeef1234',
                    timestamp: 1,
                    description: 'cp1'
                });
                resolveMergeBase();
                const items = await inflight;
                expect(items).to.deep.equal([]);
                expect(provider.getEffectiveBaseRef()).to.equal('deadbeef1234');
                expect(provider.getEffectiveBaseLabel()).to.equal('cp1');
            } finally {
                (cp as any).execFile = origExecFile;
                provider.dispose();
            }
        });
    });
});
