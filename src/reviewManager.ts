/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import { runGitCmd, getErrorMessage, GIT_CMD_MAX_BUFFER_BYTES, GIT_CMD_TIMEOUT_MS } from './executors';
import { formatCodeFence, isRelativePathWithinRoot, safeRealPath } from './formatters';
import { isWorkspaceTrusted } from './workspaceTrust';

function runGitWithEnv(args: string[], cwd: string, extraEnv: Record<string, string>): Promise<string> {
    return new Promise((resolve, reject) => {
        cp.execFile(
            'git',
            args,
            {
                cwd,
                env: { ...process.env, ...extraEnv },
                maxBuffer: GIT_CMD_MAX_BUFFER_BYTES,
                timeout: GIT_CMD_TIMEOUT_MS
            },
            (error: any, stdout: any, stderr: any) => {
                if (error) {
                    const msg = (stderr && String(stderr).trim()) || (stdout && String(stdout).trim()) || error.message || 'Git command failed';
                    reject(new Error(msg));
                    return;
                }
                resolve(stdout || '');
            }
        );
    });
}

export interface ReviewCommentItem {
    id: string;
    filePath: string;
    fileName: string;
    startLine: number; // 1-based
    endLine: number;   // 1-based
    codeSnippet?: string;
    commentText: string;
    author?: string;
    createdAt?: number;
}

export interface ReviewFormatOptions {
    agentName?: string;
    branchName?: string;
    customInstruction?: string;
    crystallizeRule?: boolean;
    targetRuleFile?: string;
}

/**
 * Detect language identifier for markdown code blocks based on file extension
 */
export function detectLanguage(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
        case '.ts': return 'typescript';
        case '.tsx': return 'tsx';
        case '.js':
        case '.mjs':
        case '.cjs': return 'javascript';
        case '.jsx': return 'jsx';
        case '.py': return 'python';
        case '.rs': return 'rust';
        case '.go': return 'go';
        case '.json': return 'json';
        case '.md': return 'markdown';
        case '.yaml':
        case '.yml': return 'yaml';
        case '.toml': return 'toml';
        case '.html':
        case '.htm': return 'html';
        case '.css': return 'css';
        case '.scss':
        case '.sass': return 'scss';
        case '.sh':
        case '.bash':
        case '.zsh': return 'bash';
        case '.sql': return 'sql';
        case '.c':
        case '.h': return 'c';
        case '.cpp':
        case '.cc':
        case '.hpp': return 'cpp';
        case '.java': return 'java';
        case '.rb': return 'ruby';
        case '.php': return 'php';
        case '.swift': return 'swift';
        case '.kt': return 'kotlin';
        default: return 'text';
    }
}

/**
 * Extract code snippet from multi-line text by 1-based line bounds
 */
export function extractSnippet(content: string, startLine: number, endLine: number, maxLines: number = 30): string {
    if (!content) return '';
    const lines = content.split(/\r?\n/);
    const startIdx = Math.max(0, startLine - 1);
    const endIdx = Math.min(lines.length, endLine);
    if (startIdx >= lines.length || startIdx >= endIdx) return '';

    const selectedLines = lines.slice(startIdx, endIdx);
    if (selectedLines.length > maxLines) {
        const half = Math.floor(maxLines / 2);
        return [
            ...selectedLines.slice(0, half),
            `... (${selectedLines.length - maxLines} lines truncated) ...`,
            ...selectedLines.slice(selectedLines.length - half)
        ].join('\n');
    }
    return selectedLines.join('\n');
}

/**
 * Safely extracts snippet from disk if file exists
 */
export function extractSnippetFromFile(filePath: string, startLine: number, endLine: number): string | undefined {
    try {
        if (fs.existsSync(filePath)) {
            const content = fs.readFileSync(filePath, 'utf8');
            return extractSnippet(content, startLine, endLine);
        }
    } catch {
        // Silently ignore file read errors
    }
    return undefined;
}

/**
 * Formats a list of review comments into a structured markdown prompt for AI agents
 */
export function formatReviewFeedback(
    comments: ReviewCommentItem[],
    options: ReviewFormatOptions = {}
): string {
    if (!comments || comments.length === 0) {
        return '';
    }

    // Group comments by file
    const commentsByFile = new Map<string, ReviewCommentItem[]>();
    for (const c of comments) {
        const fileKey = c.filePath || c.fileName;
        if (!commentsByFile.has(fileKey)) {
            commentsByFile.set(fileKey, []);
        }
        commentsByFile.get(fileKey)!.push(c);
    }

    const lines: string[] = [];
    const agentHeader = options.agentName ? ` to ${options.agentName}` : '';
    lines.push(`## 🔍 Code Review Feedback${agentHeader}`);
    lines.push('');
    if (options.branchName) {
        lines.push(`**Branch / Worktree:** \`${options.branchName}\``);
        lines.push('');
    }
    lines.push('Please review and address the following inline review comments on your recent code changes:');
    lines.push('');

    for (const [filePath, fileComments] of commentsByFile.entries()) {
        lines.push(`### 📄 \`${filePath}\``);
        lines.push('');

        // Sort comments by startLine
        const sorted = [...fileComments].sort((a, b) => a.startLine - b.startLine);

        for (const comment of sorted) {
            const lineDesc = comment.startLine === comment.endLine
                ? `Line ${comment.startLine}`
                : `Lines ${comment.startLine}-${comment.endLine}`;

            lines.push(`#### 💬 ${lineDesc}`);

            if (comment.codeSnippet && comment.codeSnippet.trim()) {
                const lang = detectLanguage(filePath);
                lines.push(formatCodeFence(comment.codeSnippet, lang));
            }

            // Format user's feedback as blockquote
            const feedbackText = comment.commentText.trim();
            const quotedFeedback = feedbackText.split('\n').map(l => `> ${l}`).join('\n');
            lines.push(quotedFeedback);
            lines.push('');
        }
    }

    if (options.customInstruction && options.customInstruction.trim()) {
        lines.push(`**Additional Instructions:**`);
        lines.push(options.customInstruction.trim());
        lines.push('');
    }

    if (options.crystallizeRule) {
        const ruleFile = (options.targetRuleFile && options.targetRuleFile.trim()) ? options.targetRuleFile.trim() : 'AGENTS.md';
        lines.push(`### 🔄 Outer-Loop Rule Crystallization (\`${ruleFile}\`)`);
        lines.push(`In addition to fixing the code issues above, please distill any generalizable coding conventions, architectural constraints, or anti-patterns from this review feedback and append a concise rule to \`${ruleFile}\` to prevent recurrence.`);
        lines.push('');
    }

    lines.push('---');
    lines.push('Please apply the requested fixes, ensure consistency, and verify with tests.');

    return lines.join('\n');
}

/**
 * Review Controller managing VS Code Comments API integration and review sessions
 */
export class HerdrReviewController implements vscode.Disposable {
    private commentController?: vscode.CommentController;
    private threads: Map<string, vscode.CommentThread> = new Map();
    private pendingComments: Map<string, ReviewCommentItem> = new Map();
    private _onDidUpdateComments?: vscode.EventEmitter<ReviewCommentItem[]>;
    public readonly onDidUpdateComments?: vscode.Event<ReviewCommentItem[]>;

    constructor() {
        if (vscode && vscode.comments) {
            this._onDidUpdateComments = new vscode.EventEmitter<ReviewCommentItem[]>();
            this.onDidUpdateComments = this._onDidUpdateComments.event;
            this.initCommentController();
        }
    }

    private initCommentController(): void {
        if (!vscode || !vscode.comments) return;

        this.commentController = vscode.comments.createCommentController(
            'herdr-collie.review',
            'Herdr Agent Review'
        );

        this.commentController.commentingRangeProvider = {
            provideCommentingRanges: (document: vscode.TextDocument) => {
                const lineCount = document.lineCount;
                return [new vscode.Range(0, 0, Math.max(0, lineCount - 1), 0)];
            }
        };
    }

    /**
     * Add or register a comment item into the review session
     */
    public addComment(comment: ReviewCommentItem): void {
        this.pendingComments.set(comment.id, comment);
        this._onDidUpdateComments?.fire(this.getPendingComments());
    }

    /**
     * Creates a comment item from editor selection/range and creates a visual comment thread if supported
     */
    public addCommentFromEditor(
        uri: vscode.Uri,
        startLine: number,
        endLine: number,
        commentText: string,
        codeSnippet?: string,
        targetRootPath?: string
    ): ReviewCommentItem {
        const id = `comment_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        let relPath = uri.fsPath;
        if (targetRootPath && uri.fsPath) {
            const candidate = path.relative(targetRootPath, uri.fsPath).replace(/\\/g, '/');
            if (isRelativePathWithinRoot(candidate)) {
                relPath = candidate;
            } else {
                const realCandidate = path.relative(safeRealPath(targetRootPath), safeRealPath(uri.fsPath)).replace(/\\/g, '/');
                if (isRelativePathWithinRoot(realCandidate)) {
                    relPath = realCandidate;
                }
            }
        }
        if (relPath === uri.fsPath && vscode && vscode.workspace && typeof vscode.workspace.asRelativePath === 'function') {
            relPath = vscode.workspace.asRelativePath(uri);
        }

        const commentItem: ReviewCommentItem = {
            id,
            filePath: relPath,
            fileName: path.basename(uri.fsPath),
            startLine,
            endLine,
            codeSnippet,
            commentText,
            createdAt: Date.now()
        };

        this.addComment(commentItem);

        // Also create native VS Code comment thread if API is available
        if (this.commentController && vscode && vscode.Range) {
            try {
                const range = new vscode.Range(Math.max(0, startLine - 1), 0, Math.max(0, endLine - 1), 0);
                const thread = this.commentController.createCommentThread(uri, range, [{
                    author: { name: 'Herdr Reviewer' },
                    body: vscode.MarkdownString ? new vscode.MarkdownString(commentText) : (commentText as any),
                    mode: vscode.CommentMode ? vscode.CommentMode.Preview : 1
                }]);
                this.threads.set(id, thread);
            } catch (err) {
                console.error('[herdr-collie] Error creating comment thread:', err);
            }
        }

        return commentItem;
    }

    /**
     * Remove comment by ID and dispose associated thread
     */
    public removeComment(commentId: string): void {
        const thread = this.threads.get(commentId);
        if (thread) {
            thread.dispose();
            this.threads.delete(commentId);
        }
        if (this.pendingComments.delete(commentId)) {
            this._onDidUpdateComments?.fire(this.getPendingComments());
        }
    }

    /**
     * Get all pending review comments
     */
    public getPendingComments(): ReviewCommentItem[] {
        return Array.from(this.pendingComments.values());
    }

    /**
     * Number of pending comments
     */
    public get commentCount(): number {
        return this.pendingComments.size;
    }

    /**
     * Clear all comments and dispose threads
     */
    public clearAll(): void {
        for (const thread of this.threads.values()) {
            thread.dispose();
        }
        this.threads.clear();
        this.pendingComments.clear();
        this._onDidUpdateComments?.fire([]);
    }

    /**
     * Format current pending comments into prompt
     */
    public formatPrompt(options?: ReviewFormatOptions): string {
        return formatReviewFeedback(this.getPendingComments(), options);
    }

    /**
     * All-or-Nothing safe delivery of pending review comments.
     * Clears the pending comment queue ONLY if `deliverFn` resolves to `true`.
     * If `deliverFn` returns `false` (e.g. user cancelled target selection) or throws an error,
     * all pending comments and inline threads are preserved for retry.
     */
    public async submitSafely(
        deliverFn: (prompt: string) => Promise<boolean>,
        options?: ReviewFormatOptions
    ): Promise<boolean> {
        if (this.commentCount === 0) {
            return false;
        }

        const prompt = this.formatPrompt(options);
        if (!prompt) {
            return false;
        }

        try {
            const delivered = await deliverFn(prompt);
            if (delivered) {
                this.clearAll();
                return true;
            }
            return false;
        } catch {
            return false;
        }
    }

    public dispose(): void {
        this.clearAll();
        this.commentController?.dispose();
        this._onDidUpdateComments?.dispose();
    }
}

export interface ChangedFileInfo {
    filePath: string;
    originalFilePath?: string;
    fileName: string;
    status: 'M' | 'A' | 'D' | 'R' | '??';
    statusLabel: string;
    fullPath: string;
}

function unquoteGitPath(raw: string): string {
    const trimmed = raw.trim();
    if (!(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) {
        return trimmed;
    }

    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch === '\\' && i + 1 < inner.length) {
            const next = inner[i + 1];
            if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
                bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
                i += 3;
                continue;
            }
            const escapeMap: Record<string, number> = {
                'a': 0x07,
                'b': 0x08,
                't': 0x09,
                'n': 0x0a,
                'v': 0x0b,
                'f': 0x0c,
                'r': 0x0d,
                '"': 0x22,
                '\\': 0x5c
            };
            if (next in escapeMap) {
                bytes.push(escapeMap[next]);
                i += 1;
                continue;
            }
        }
        const utf8 = Buffer.from(ch, 'utf8');
        for (const b of utf8) {
            bytes.push(b);
        }
    }
    return Buffer.from(bytes).toString('utf8');
}

/**
 * Parses git status --porcelain output into structured ChangedFileInfo list
 */
export function parseGitStatusPorcelain(output: string, repoRoot: string): ChangedFileInfo[] {
    if (!output || !output.trim()) return [];

    const lines = output.split(/\r?\n/).filter(Boolean);
    const results: ChangedFileInfo[] = [];

    for (const line of lines) {
        if (line.length < 3) continue;
        const statusCode = line.substring(0, 2);
        let rawPath = line.substring(3).trim();
        let originalFilePath: string | undefined;

        const x = statusCode[0];
        const y = statusCode[1];
        const isRenameOrCopy = x === 'R' || x === 'C' || y === 'R' || y === 'C';

        // Handle renames/copies (e.g. "R  orig.ts -> dest.ts")
        if (isRenameOrCopy && rawPath.includes(' -> ')) {
            const arrowIdx = rawPath.indexOf(' -> ');
            originalFilePath = unquoteGitPath(rawPath.slice(0, arrowIdx));
            rawPath = unquoteGitPath(rawPath.slice(arrowIdx + 4));
        } else {
            rawPath = unquoteGitPath(rawPath);
        }

        let status: 'M' | 'A' | 'D' | 'R' | '??' = 'M';
        let statusLabel = 'Modified';

        if (statusCode.includes('?')) {
            status = '??';
            statusLabel = l10n.t('Untracked');
        } else if (x === 'D' || y === 'D') {
            status = 'D';
            statusLabel = l10n.t('Deleted');
        } else if (x === 'R' || y === 'R') {
            status = 'R';
            statusLabel = l10n.t('Renamed');
        } else if (x === 'A' || y === 'A') {
            status = 'A';
            statusLabel = l10n.t('Added');
        } else {
            status = 'M';
            statusLabel = l10n.t('Modified');
        }

        results.push({
            filePath: rawPath,
            ...(originalFilePath ? { originalFilePath } : {}),
            fileName: path.basename(rawPath),
            status,
            statusLabel,
            fullPath: path.resolve(repoRoot, rawPath)
        });
    }

    return results;
}

/**
 * Gets list of changed files for a git repository
 */
export async function getRepoChangedFiles(repoRoot: string): Promise<ChangedFileInfo[]> {
    try {
        const stdout = await runGitCmd(['status', '--porcelain', '-uall'], repoRoot);
        return parseGitStatusPorcelain(stdout, repoRoot);
    } catch {
        return [];
    }
}

export interface ReviewTarget {
    kind: 'current' | 'worktree';
    repoRoot: string;
    worktreePath: string;
    branchName?: string;
    baseBranch?: string;
    label: string;
    agentId?: string;
    agentName?: string;
}

/**
 * Parses `git diff --name-status` output into structured ChangedFileInfo list.
 */
export function parseGitDiffNameStatus(output: string, repoRoot: string): ChangedFileInfo[] {
    if (!output || !output.trim()) return [];

    const lines = output.split(/\r?\n/).filter(Boolean);
    const results: ChangedFileInfo[] = [];

    for (const line of lines) {
        const parts = line.split('\t');
        if (parts.length < 2) continue;

        const code = parts[0].trim();
        const kind = code[0];

        if ((kind === 'R' || kind === 'C') && parts.length >= 3) {
            const origPath = unquoteGitPath(parts[1]);
            const newPath = unquoteGitPath(parts[2]);
            results.push({
                filePath: newPath,
                originalFilePath: origPath,
                fileName: path.basename(newPath),
                status: kind === 'R' ? 'R' : 'A',
                statusLabel: kind === 'R' ? l10n.t('Renamed') : l10n.t('Added'),
                fullPath: path.resolve(repoRoot, newPath)
            });
            continue;
        }

        const filePath = unquoteGitPath(parts[1]);
        let status: ChangedFileInfo['status'] = 'M';
        let statusLabel = l10n.t('Modified');
        if (kind === 'A') {
            status = 'A';
            statusLabel = l10n.t('Added');
        } else if (kind === 'D') {
            status = 'D';
            statusLabel = l10n.t('Deleted');
        } else if (kind === 'R') {
            status = 'R';
            statusLabel = l10n.t('Renamed');
        }

        results.push({
            filePath,
            fileName: path.basename(filePath),
            status,
            statusLabel,
            fullPath: path.resolve(repoRoot, filePath)
        });
    }

    return results;
}

/**
 * Resolves the merge-base commit hash and display label for cross-worktree review diffing.
 */
export async function resolveWorktreeMergeBase(
    worktreePath: string,
    preferredBaseBranch?: string,
    currentBranchHint?: string
): Promise<{ baseRef: string; baseLabel: string; baseBranch?: string }> {
    let activeBranch = currentBranchHint;
    if (!activeBranch) {
        try {
            activeBranch = (await runGitCmd(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)).trim();
        } catch {
            activeBranch = undefined;
        }
    }

    const candidates: string[] = [];
    if (preferredBaseBranch && validateCheckpointRef(preferredBaseBranch)) {
        candidates.push(preferredBaseBranch.trim());
    }
    for (const fallback of ['main', 'master', 'origin/main', 'origin/master', 'develop']) {
        if (!candidates.includes(fallback) && fallback !== activeBranch) {
            candidates.push(fallback);
        }
    }

    for (const candidate of candidates) {
        if (candidate === activeBranch) continue;
        try {
            const exists = (await runGitCmd(['rev-parse', '--verify', '--quiet', candidate], worktreePath)).trim();
            if (!exists) continue;
            const mergeBase = (await runGitCmd(['merge-base', candidate, 'HEAD'], worktreePath)).trim();
            if (mergeBase && validateCheckpointRef(mergeBase)) {
                return {
                    baseRef: mergeBase,
                    baseLabel: candidate,
                    baseBranch: candidate
                };
            }
        } catch {
            // Try next candidate
        }
    }

    return {
        baseRef: 'HEAD',
        baseLabel: 'HEAD'
    };
}

/**
 * Lists all changed files in a target worktree relative to `baseRef` (committed + staged + unstaged + untracked).
 */
export async function getWorktreeChangedFiles(
    worktreePath: string,
    baseRef: string = 'HEAD'
): Promise<ChangedFileInfo[]> {
    const safeRef = validateCheckpointRef(baseRef) ? baseRef.trim() : 'HEAD';
    const changes: ChangedFileInfo[] = [];
    const seenPaths = new Set<string>();

    try {
        const diffOut = await runGitCmd(['diff', '--name-status', safeRef], worktreePath);
        for (const item of parseGitDiffNameStatus(diffOut, worktreePath)) {
            if (!seenPaths.has(item.filePath)) {
                seenPaths.add(item.filePath);
                changes.push(item);
            }
        }
    } catch {
        // Fallback to working tree status if diff fails (e.g. unborn HEAD)
        const fallback = await getRepoChangedFiles(worktreePath);
        for (const item of fallback) {
            if (!seenPaths.has(item.filePath)) {
                seenPaths.add(item.filePath);
                changes.push(item);
            }
        }
    }

    try {
        const untrackedOut = await runGitCmd(['ls-files', '--others', '--exclude-standard'], worktreePath);
        const lines = untrackedOut.split(/\r?\n/).filter(Boolean);
        for (const raw of lines) {
            const filePath = unquoteGitPath(raw);
            if (!seenPaths.has(filePath)) {
                seenPaths.add(filePath);
                changes.push({
                    filePath,
                    fileName: path.basename(filePath),
                    status: '??',
                    statusLabel: l10n.t('Untracked'),
                    fullPath: path.resolve(worktreePath, filePath)
                });
            }
        }
    } catch {
        // Ignore untracked listing errors
    }

    return changes;
}

let privateDiffCacheDir: string | null = null;

function createPrivateTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    if (process.platform !== 'win32') {
        try {
            fs.chmodSync(dir, 0o700);
        } catch {}
    }
    return dir;
}

/**
 * Resolves a per-process private temporary directory (mode 0700) used for caching original HEAD files
 */
export function getDiffCacheDir(): string {
    if (privateDiffCacheDir) {
        try {
            const st = fs.lstatSync(privateDiffCacheDir);
            if (st.isDirectory() && !st.isSymbolicLink()) {
                return privateDiffCacheDir;
            }
        } catch {
            // Directory was removed externally; recreate a fresh private directory below
        }
    }
    privateDiffCacheDir = createPrivateTempDir('herdr-collie-diff-');
    return privateDiffCacheDir;
}

let lastDiffCacheCleanMs = 0;
const DIFF_CACHE_CLEAN_INTERVAL_MS = 60_000;

/**
 * Cleans up temporary diff cache files older than maxAgeMs (default: 1 hour)
 */
export function cleanDiffCache(maxAgeMs = 3600000): void {
    try {
        const now = Date.now();
        if (maxAgeMs > 0 && now - lastDiffCacheCleanMs < DIFF_CACHE_CLEAN_INTERVAL_MS) {
            return;
        }
        lastDiffCacheCleanMs = now;
        if (!privateDiffCacheDir || !fs.existsSync(privateDiffCacheDir)) return;
        const cacheDir = privateDiffCacheDir;
        const entries = fs.readdirSync(cacheDir);
        for (const entry of entries) {
            const fullPath = path.join(cacheDir, entry);
            try {
                const stats = fs.lstatSync(fullPath);
                if (stats.isDirectory()) continue;
                if (maxAgeMs === 0 || now - stats.mtimeMs > maxAgeMs) {
                    fs.unlinkSync(fullPath);
                }
            } catch {}
        }
    } catch {}
}

/**
 * Prepares the base version (HEAD or specified checkpoint ref) of a file in a temporary location for VS Code diffing
 */
let diffTempFileSeq = 0;

export async function prepareOriginalFileForDiff(
    repoRoot: string,
    filePath: string,
    baseRef: string = 'HEAD'
): Promise<string> {
    cleanDiffCache(); // Purge stale temp files periodically

    const cacheDir = getDiffCacheDir();
    const safeFileName = `${Date.now()}_${++diffTempFileSeq}_${Math.random().toString(36).slice(2, 8)}_${path.basename(filePath)}`;
    const tempFilePath = path.join(cacheDir, safeFileName);

    // Normalize Windows backslashes to POSIX slashes for Git CLI compatibility
    const posixPath = filePath.replace(/\\/g, '/');
    const safeRef = validateCheckpointRef(baseRef) ? baseRef.trim() : 'HEAD';

    try {
        const headContent = await runGitCmd(['show', `${safeRef}:${posixPath}`], repoRoot);
        fs.writeFileSync(tempFilePath, headContent, { encoding: 'utf8', mode: 0o600 });
    } catch {
        // If file is newly added or not in baseRef, write empty file
        fs.writeFileSync(tempFilePath, '', { encoding: 'utf8', mode: 0o600 });
    }

    return tempFilePath;
}

/**
 * Prepares an empty temporary file for deleted working-tree files in VS Code diff view.
 */
export function prepareEmptyFileForDiff(filePath: string): string {
    cleanDiffCache();
    const cacheDir = getDiffCacheDir();
    const safeFileName = `${Date.now()}_${++diffTempFileSeq}_${Math.random().toString(36).slice(2, 8)}_deleted_${path.basename(filePath)}`;
    const tempFilePath = path.join(cacheDir, safeFileName);
    fs.writeFileSync(tempFilePath, '', { encoding: 'utf8', mode: 0o600 });
    return tempFilePath;
}

/**
 * Resolves left/right file paths and title for vscode.diff, handling renamed and deleted files.
 */
export async function resolveDiffTargets(
    change: ChangedFileInfo,
    repoRoot: string,
    baseRef: string = 'HEAD',
    baseLabel: string = 'HEAD'
): Promise<{ originalPath: string; workingPath: string; title: string }> {
    const originalGitPath = change.originalFilePath || change.filePath;
    const originalPath = await prepareOriginalFileForDiff(repoRoot, originalGitPath, baseRef);

    const isDeleted = change.status === 'D' || !fs.existsSync(change.fullPath);
    const workingPath = isDeleted ? prepareEmptyFileForDiff(change.filePath) : change.fullPath;
    const workingLabel = isDeleted ? l10n.t('Deleted') : l10n.t('Working Tree');
    const title = change.originalFilePath
        ? `${path.basename(change.originalFilePath)} → ${change.fileName} (${baseLabel} ↔ ${workingLabel})`
        : `${change.fileName} (${baseLabel} ↔ ${workingLabel})`;

    return { originalPath, workingPath, title };
}

export type ReviewViewMode = 'tree' | 'flat';

export class ReviewChangeTreeItem extends vscode.TreeItem {
    public readonly isFolder: boolean = false;

    constructor(
        public readonly change: ChangedFileInfo,
        public readonly repoRoot: string,
        viewMode: ReviewViewMode = 'flat',
        collapsibleState: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.None
    ) {
        super(change.fileName, collapsibleState);
        this.contextValue = 'changedFile';
        const dir = path.dirname(change.filePath);
        this.description = (viewMode === 'flat' && dir !== '.')
            ? `${dir} [${change.statusLabel}]`
            : `[${change.statusLabel}]`;
        this.tooltip = `${change.filePath} (${change.statusLabel})`;
        (this as any).accessibilityInformation = {
            label: l10n.t('Changed file {0}, status {1}', change.filePath, change.statusLabel)
        };

        let iconName = 'diff-modified';
        if (change.status === 'A' || change.status === '??') {
            iconName = 'diff-added';
        } else if (change.status === 'D') {
            iconName = 'diff-removed';
        } else if (change.status === 'R') {
            iconName = 'diff-renamed';
        }

        this.iconPath = new vscode.ThemeIcon(iconName);

        this.command = {
            command: 'herdr-collie.openDiff',
            title: l10n.t('Open Diff'),
            arguments: [this]
        };
    }
}

export class ReviewFolderTreeItem extends ReviewChangeTreeItem {
    public override readonly isFolder: boolean = true;

    constructor(
        public readonly folderLabel: string,
        public readonly folderPath: string,
        repoRoot: string,
        public readonly children: ReviewChangeTreeItem[]
    ) {
        super(
            {
                filePath: folderPath,
                fileName: folderLabel,
                status: 'M',
                statusLabel: l10n.t('Folder'),
                fullPath: path.resolve(repoRoot, folderPath)
            },
            repoRoot,
            'tree',
            vscode.TreeItemCollapsibleState.Expanded
        );
        this.label = folderLabel;
        this.contextValue = 'changedFolder';
        this.description = '';
        this.tooltip = folderPath;
        this.iconPath = new vscode.ThemeIcon('folder');
        this.command = undefined;
    }
}

interface InternalFolderTrieNode {
    segment: string;
    fullRelPath: string;
    subfolders: Map<string, InternalFolderTrieNode>;
    files: ChangedFileInfo[];
}

/**
 * Builds a hierarchical tree of ReviewFolderTreeItem and ReviewChangeTreeItem with VS Code-style compact folders
 */
export function buildReviewChangeTree(changes: ChangedFileInfo[], repoRoot: string): ReviewChangeTreeItem[] {
    if (!changes || changes.length === 0) return [];

    const root: InternalFolderTrieNode = {
        segment: '',
        fullRelPath: '',
        subfolders: new Map(),
        files: []
    };

    for (const change of changes) {
        const normalizedPath = change.filePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const parts = normalizedPath.split('/').filter(Boolean);

        if (parts.length <= 1) {
            root.files.push(change);
            continue;
        }

        const dirParts = parts.slice(0, -1);
        let current = root;
        let accumulatedPath = '';

        for (const seg of dirParts) {
            accumulatedPath = accumulatedPath ? `${accumulatedPath}/${seg}` : seg;
            let next = current.subfolders.get(seg);
            if (!next) {
                next = {
                    segment: seg,
                    fullRelPath: accumulatedPath,
                    subfolders: new Map(),
                    files: []
                };
                current.subfolders.set(seg, next);
            }
            current = next;
        }

        current.files.push(change);
    }

    const convertFolderNode = (node: InternalFolderTrieNode): ReviewFolderTreeItem => {
        let label = node.segment;
        let current = node;

        // Compact single-child intermediate folders that contain no direct files
        while (current.files.length === 0 && current.subfolders.size === 1) {
            const onlyChild = Array.from(current.subfolders.values())[0];
            label = `${label}/${onlyChild.segment}`;
            current = onlyChild;
        }

        const childFolders = Array.from(current.subfolders.values())
            .map(convertFolderNode)
            .sort((a, b) => a.folderLabel.localeCompare(b.folderLabel));

        const childFiles = [...current.files]
            .sort((a, b) => a.fileName.localeCompare(b.fileName))
            .map(f => new ReviewChangeTreeItem(f, repoRoot, 'tree'));

        return new ReviewFolderTreeItem(label, current.fullRelPath, repoRoot, [...childFolders, ...childFiles]);
    };

    const topFolders = Array.from(root.subfolders.values())
        .map(convertFolderNode)
        .sort((a, b) => a.folderLabel.localeCompare(b.folderLabel));

    const topFiles = [...root.files]
        .sort((a, b) => a.fileName.localeCompare(b.fileName))
        .map(f => new ReviewChangeTreeItem(f, repoRoot, 'tree'));

    return [...topFolders, ...topFiles];
}

export class HerdrReviewChangesProvider implements vscode.TreeDataProvider<ReviewChangeTreeItem>, vscode.Disposable {
    private _onDidChangeTreeData: vscode.EventEmitter<ReviewChangeTreeItem | undefined | null | void>;
    public readonly onDidChangeTreeData: vscode.Event<ReviewChangeTreeItem | undefined | null | void>;
    private viewMode: ReviewViewMode;
    private baseCheckpoint: ReviewCheckpoint | null = null;
    private reviewTarget: ReviewTarget | null = null;
    private resolvedTargetBaseRef: string = 'HEAD';
    private resolvedTargetBaseLabel: string = 'HEAD';
    private refreshSequence = 0;

    constructor(
        private readonly getRepoRoot: () => Promise<string | null>,
        initialViewMode?: ReviewViewMode
    ) {
        this._onDidChangeTreeData = new vscode.EventEmitter<ReviewChangeTreeItem | undefined | null | void>();
        this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        if (initialViewMode) {
            this.viewMode = initialViewMode;
        } else {
            const config = vscode.workspace?.getConfiguration ? vscode.workspace.getConfiguration('herdr-collie') : undefined;
            const configured = config?.get<ReviewViewMode>('reviewChanges.viewMode', 'tree');
            this.viewMode = (configured === 'flat' || configured === 'tree') ? configured : 'tree';
        }
    }

    public getViewMode(): ReviewViewMode {
        return this.viewMode;
    }

    public setViewMode(mode: ReviewViewMode): void {
        this.viewMode = mode;
        this.refresh();
    }

    public toggleViewMode(): ReviewViewMode {
        this.viewMode = this.viewMode === 'tree' ? 'flat' : 'tree';
        this.refresh();
        return this.viewMode;
    }

    public getReviewTarget(): ReviewTarget | null {
        return this.reviewTarget;
    }

    public setReviewTarget(target: ReviewTarget | null): void {
        this.reviewTarget = (target && target.kind === 'worktree') ? target : null;
        this.baseCheckpoint = null;
        this.resolvedTargetBaseRef = 'HEAD';
        this.resolvedTargetBaseLabel = this.reviewTarget?.baseBranch || 'HEAD';
        this.refresh();
    }

    public async getEffectiveRepoRoot(): Promise<string | null> {
        if (!isWorkspaceTrusted(vscode)) {
            return null;
        }
        if (this.reviewTarget && this.reviewTarget.worktreePath) {
            return this.reviewTarget.worktreePath;
        }
        return await this.getRepoRoot();
    }

    public getBaseCheckpoint(): ReviewCheckpoint | null {
        return this.baseCheckpoint;
    }

    public setBaseCheckpoint(checkpoint: ReviewCheckpoint | null): void {
        this.baseCheckpoint = checkpoint;
        this.refresh();
    }

    public getEffectiveBaseRef(): string {
        if (this.baseCheckpoint && validateCheckpointRef(this.baseCheckpoint.hash)) {
            return this.baseCheckpoint.hash;
        }
        if (this.reviewTarget && this.reviewTarget.kind === 'worktree' && validateCheckpointRef(this.resolvedTargetBaseRef)) {
            return this.resolvedTargetBaseRef;
        }
        return 'HEAD';
    }

    public getEffectiveBaseLabel(): string {
        if (this.baseCheckpoint) {
            return this.baseCheckpoint.id;
        }
        if (this.reviewTarget && this.reviewTarget.kind === 'worktree') {
            return this.resolvedTargetBaseLabel || this.reviewTarget.baseBranch || 'HEAD';
        }
        return 'HEAD';
    }

    public refresh(): void {
        this.refreshSequence++;
        this._onDidChangeTreeData.fire();
    }

    public getTreeItem(element: ReviewChangeTreeItem): vscode.TreeItem {
        return element;
    }

    public async getChildren(element?: ReviewChangeTreeItem): Promise<ReviewChangeTreeItem[]> {
        if (element) {
            if (element instanceof ReviewFolderTreeItem) {
                return element.children;
            }
            return [];
        }

        if (!isWorkspaceTrusted(vscode)) {
            const restrictedItem = new vscode.TreeItem(
                l10n.t('(Restricted Mode — trust workspace to inspect repository changes)'),
                vscode.TreeItemCollapsibleState.None
            );
            restrictedItem.iconPath = new vscode.ThemeIcon('shield');
            return [restrictedItem as ReviewChangeTreeItem];
        }

        const seq = ++this.refreshSequence;
        const target = this.reviewTarget;
        const checkpoint = this.baseCheckpoint;
        const viewMode = this.viewMode;

        if (target && target.kind === 'worktree') {
            const wtPath = target.worktreePath;
            if (!wtPath) return [];

            let effectiveBaseRef: string;
            if (checkpoint && validateCheckpointRef(checkpoint.hash)) {
                effectiveBaseRef = checkpoint.hash;
                this.resolvedTargetBaseRef = checkpoint.hash;
                this.resolvedTargetBaseLabel = checkpoint.id;
            } else {
                const resolved = await resolveWorktreeMergeBase(
                    wtPath,
                    target.baseBranch,
                    target.branchName
                );
                if (seq !== this.refreshSequence || this.reviewTarget !== target || this.baseCheckpoint !== checkpoint) {
                    return [];
                }
                effectiveBaseRef = resolved.baseRef;
                this.resolvedTargetBaseRef = resolved.baseRef;
                this.resolvedTargetBaseLabel = resolved.baseLabel;
                if (resolved.baseBranch && !target.baseBranch) {
                    target.baseBranch = resolved.baseBranch;
                }
            }

            const changes = await getWorktreeChangedFiles(wtPath, effectiveBaseRef);
            if (seq !== this.refreshSequence || this.reviewTarget !== target) {
                return [];
            }
            if (viewMode === 'flat') {
                return changes.map(c => new ReviewChangeTreeItem(c, wtPath, 'flat'));
            }
            return buildReviewChangeTree(changes, wtPath);
        }

        const repoRoot = await this.getRepoRoot();
        if (!repoRoot || seq !== this.refreshSequence || this.reviewTarget !== target) return [];

        const changes = (checkpoint && validateCheckpointRef(checkpoint.hash))
            ? await getWorktreeChangedFiles(repoRoot, checkpoint.hash)
            : await getRepoChangedFiles(repoRoot);
        if (seq !== this.refreshSequence || this.reviewTarget !== target) {
            return [];
        }
        if (viewMode === 'flat') {
            return changes.map(c => new ReviewChangeTreeItem(c, repoRoot, 'flat'));
        }
        return buildReviewChangeTree(changes, repoRoot);
    }

    public dispose(): void {
        this.refreshSequence++;
        this._onDidChangeTreeData.dispose();
    }
}

export interface ReviewCheckpoint {
    id: string;
    hash: string;
    timestamp: number;
    description: string;
    worktreeScopeId?: string;
}

/**
 * Computes a deterministic short identifier for the worktree root so checkpoints stored
 * under shared Git `refs/herdr/checkpoints/` remain scoped to their originating worktree.
 */
export function computeWorktreeScopeId(repoRoot: string): string {
    const resolved = safeRealPath(repoRoot);
    return crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 8);
}

/**
 * Validates checkpoint ref or commit hash to prevent flag/option injection and path traversal
 */
export function validateCheckpointRef(ref: string): boolean {
    if (!ref || typeof ref !== 'string') return false;
    const trimmed = ref.trim();
    if (!trimmed || trimmed.startsWith('-')) return false;
    return /^[a-zA-Z0-9_.\-\/]+$/.test(trimmed) && !trimmed.includes('..') && !trimmed.includes('//');
}

export interface RollbackOptions {
    cleanUntracked?: boolean;
    excludePatterns?: string[];
}

/**
 * Extracts the 8-hex-char worktree scope ID from a checkpoint ref or ID, if present.
 */
function extractCheckpointScopeId(refOrId: string): string | null {
    const match = refOrId.match(/(?:^|\/)checkpoint_\d+_wt_([a-f0-9]{8})_/);
    return match ? match[1] : null;
}

/**
 * Verifies whether a checkpoint ref points to a real `git stash create` commit rather than
 * a regular or merge commit on HEAD (which also has a `^2` parent).
 */
async function isStashCheckpoint(repoRoot: string, ref: string): Promise<boolean> {
    try {
        const [p1, p2, p2p1, subject, p2Subject] = await Promise.all([
            runGitCmd(['rev-parse', '--verify', `${ref}^1`], repoRoot).then(s => s.trim()),
            runGitCmd(['rev-parse', '--verify', `${ref}^2`], repoRoot).then(s => s.trim()),
            runGitCmd(['rev-parse', '--verify', `${ref}^2^1`], repoRoot).then(s => s.trim()),
            runGitCmd(['log', '-1', '--format=%s', ref], repoRoot).then(s => s.trim()),
            runGitCmd(['log', '-1', '--format=%s', `${ref}^2`], repoRoot).then(s => s.trim())
        ]);
        if (!p1 || !p2 || p1 !== p2p1) {
            return false;
        }
        return (
            subject.includes('Herdr Checkpoint:') ||
            /^(?:On |WIP on )/.test(subject) ||
            p2Subject.startsWith('index on ')
        );
    } catch {
        return false;
    }
}

/**
 * Creates a git checkpoint before applying review feedback or running agent tasks.
 * Snapshots tracked changes plus pre-existing untracked files (excluding .env* and .vscode/*)
 * so rollback preserves untracked user files created prior to the checkpoint.
 */
export async function createReviewCheckpointWithDetails(
    repoRoot: string,
    label: string = 'pre-review'
): Promise<{ checkpoint: ReviewCheckpoint | null; error?: string }> {
    try {
        const timestamp = Date.now();
        const safeLabel = (label || 'pre-review').replace(/[^a-zA-Z0-9_-]/g, '_');
        const scopeId = computeWorktreeScopeId(repoRoot);
        const checkpointId = `checkpoint_${timestamp}_wt_${scopeId}_${safeLabel}`;
        
        // Try creating a stash commit if dirty; fail cleanly rather than falling back to HEAD on dirty-repo errors
        let commitHash = '';
        try {
            const stashOut = await runGitCmd(['stash', 'create', `Herdr Checkpoint: ${checkpointId}`], repoRoot);
            commitHash = stashOut.trim();
        } catch (stashErr) {
            return { checkpoint: null, error: getErrorMessage(stashErr) };
        }

        // If working directory is clean or stash create returned empty, verify no dirty tracked/staged changes were missed
        if (!commitHash) {
            const dirtyTracked = await runGitCmd(['status', '--porcelain', '--untracked-files=no'], repoRoot).catch(() => '');
            if (dirtyTracked.trim()) {
                return { checkpoint: null, error: l10n.t('Failed to snapshot uncommitted changes') };
            }
            commitHash = (await runGitCmd(['rev-parse', 'HEAD'], repoRoot)).trim();
        }

        if (!commitHash) {
            return { checkpoint: null, error: l10n.t('Repository has no commits yet') };
        }

        // Store as a ref under refs/herdr/checkpoints/
        await runGitCmd(['update-ref', `refs/herdr/checkpoints/${checkpointId}`, commitHash], repoRoot);

        // Snapshot pre-existing untracked files (excluding protected .env*, .vscode/*, and directories/nested repos) into a companion tree ref
        const untrackedOut = await runGitCmd(['ls-files', '--others', '--exclude-standard', '-z'], repoRoot);
        const untrackedFiles = untrackedOut
            .split('\0')
            .filter(Boolean)
            .filter(f => {
                if (f.endsWith('/')) return false;
                if (path.basename(f).startsWith('.env') || f.startsWith('.vscode/') || f === '.vscode') return false;
                try {
                    const st = fs.lstatSync(path.join(repoRoot, f));
                    return st.isFile() || st.isSymbolicLink();
                } catch {
                    return false;
                }
            });

        if (untrackedFiles.length > 0) {
            const tempIndexDir = createPrivateTempDir('herdr-cp-idx-');
            const tempIndexPath = path.join(tempIndexDir, 'index');
            try {
                const chunkSize = 50;
                for (let i = 0; i < untrackedFiles.length; i += chunkSize) {
                    const chunk = untrackedFiles.slice(i, i + chunkSize);
                    await runGitWithEnv(['-c', 'core.autocrlf=false', 'update-index', '--add', '--', ...chunk], repoRoot, { GIT_INDEX_FILE: tempIndexPath });
                }
                const treeHash = (await runGitWithEnv(['write-tree'], repoRoot, { GIT_INDEX_FILE: tempIndexPath })).trim();
                if (!treeHash) {
                    throw new Error('Failed to write untracked snapshot tree');
                }
                const untrackedCommitHash = (await runGitCmd(
                    ['commit-tree', treeHash, '-m', `Untracked snapshot for ${checkpointId}`],
                    repoRoot
                )).trim();
                if (!untrackedCommitHash) {
                    throw new Error('Failed to commit untracked snapshot tree');
                }
                await runGitCmd(['update-ref', `refs/herdr/checkpoint-untracked/${checkpointId}`, untrackedCommitHash], repoRoot);
            } catch (untrackedErr) {
                await runGitCmd(['update-ref', '-d', `refs/herdr/checkpoints/${checkpointId}`], repoRoot).catch(() => {});
                return { checkpoint: null, error: getErrorMessage(untrackedErr) };
            } finally {
                try {
                    fs.rmSync(tempIndexDir, { recursive: true, force: true });
                } catch {}
            }
        }

        return {
            checkpoint: {
                id: checkpointId,
                hash: commitHash,
                timestamp,
                description: safeLabel,
                worktreeScopeId: scopeId
            }
        };
    } catch (err) {
        return { checkpoint: null, error: getErrorMessage(err) };
    }
}

export async function createReviewCheckpoint(repoRoot: string, label: string = 'pre-review'): Promise<ReviewCheckpoint | null> {
    const result = await createReviewCheckpointWithDetails(repoRoot, label);
    return result.checkpoint;
}

function extractCheckpointTimestamp(cpId: string): number {
    const match = cpId.match(/^checkpoint_(\d+)_/);
    return match ? parseInt(match[1], 10) : 0;
}

async function resolveCheckpointUntrackedRef(repoRoot: string, checkpointHashOrRef: string): Promise<string | null> {
    try {
        const trimmedInput = checkpointHashOrRef.trim();
        const currentScopeId = computeWorktreeScopeId(repoRoot);
        const refsOut = await runGitCmd(['for-each-ref', '--format=%(refname)|%(objectname)', 'refs/herdr/checkpoints/'], repoRoot).catch(() => '');
        const entries = refsOut
            .split(/\r?\n/)
            .filter(Boolean)
            .map(line => {
                const [refName, objHash] = line.split('|');
                const cpId = refName.replace(/^refs\/herdr\/checkpoints\//, '');
                return { refName, objHash, cpId };
            });

        const isEntryInScope = (cpId: string): boolean => {
            const scope = extractCheckpointScopeId(cpId);
            return scope === null || scope === currentScopeId;
        };

        // 1. Exact ref/id match takes strict precedence and never falls back to another checkpoint sharing HEAD
        const exactMatch = entries.find(e => e.refName === trimmedInput || e.cpId === trimmedInput);
        if (exactMatch) {
            if (!isEntryInScope(exactMatch.cpId)) {
                return null;
            }
            const untrackedRef = `refs/herdr/checkpoint-untracked/${exactMatch.cpId}`;
            const verified = await runGitCmd(['rev-parse', '--verify', untrackedRef], repoRoot).catch(() => '');
            return verified.trim() ? untrackedRef : null;
        }

        // 2. Hash match: pick the newest in-scope checkpoint sharing this commit hash so older or cross-worktree checkpoints cannot leak files
        const resolvedHash = (await runGitCmd(['rev-parse', '--verify', trimmedInput], repoRoot)).trim();
        const hashMatches = entries
            .filter(e => e.objHash === resolvedHash && isEntryInScope(e.cpId))
            .sort((a, b) => {
                const tsDiff = extractCheckpointTimestamp(b.cpId) - extractCheckpointTimestamp(a.cpId);
                return tsDiff !== 0 ? tsDiff : b.cpId.localeCompare(a.cpId);
            });

        if (hashMatches.length > 0) {
            const untrackedRef = `refs/herdr/checkpoint-untracked/${hashMatches[0].cpId}`;
            const verified = await runGitCmd(['rev-parse', '--verify', untrackedRef], repoRoot).catch(() => '');
            if (verified.trim()) {
                return untrackedRef;
            }
        }
    } catch {
        // Ignore resolution errors
    }
    return null;
}

/**
 * Rolls back the repository state to a previously saved checkpoint
 */
export async function rollbackReviewCheckpoint(
    repoRoot: string, 
    checkpointHashOrRef: string,
    options: RollbackOptions = {}
): Promise<boolean> {
    if (!validateCheckpointRef(checkpointHashOrRef)) {
        return false;
    }

    const trimmedRef = checkpointHashOrRef.trim();
    const scopedId = extractCheckpointScopeId(trimmedRef);
    if (scopedId && scopedId !== computeWorktreeScopeId(repoRoot)) {
        return false;
    }

    try {
        const untrackedRef = await resolveCheckpointUntrackedRef(repoRoot, trimmedRef);
        const hasStashIndexParent = await isStashCheckpoint(repoRoot, trimmedRef);

        const addedInIndexOut = await runGitCmd(
            ['diff', '--cached', '--name-only', '--diff-filter=A', trimmedRef, '-z'],
            repoRoot
        ).catch(() => '');
        const addedInIndex = addedInIndexOut
            .split('\0')
            .filter(Boolean)
            .filter(f => !path.basename(f).startsWith('.env') && !f.startsWith('.vscode/') && f !== '.vscode');
        if (addedInIndex.length > 0) {
            const rmArgs = options.cleanUntracked === false
                ? ['rm', '-f', '--']
                : ['rm', '-f', '--cached', '--'];
            const chunkSize = 50;
            for (let i = 0; i < addedInIndex.length; i += chunkSize) {
                const chunk = addedInIndex.slice(i, i + chunkSize);
                await runGitCmd([...rmArgs, ...chunk], repoRoot).catch(() => {});
            }
        }

        await runGitCmd(['checkout', trimmedRef, '--', '.'], repoRoot);
        if (options.cleanUntracked !== false) {
            const cleanArgs = ['clean', '-fd', '-e', '.env*', '-e', '.vscode/*'];
            if (options.excludePatterns && options.excludePatterns.length > 0) {
                for (const pat of options.excludePatterns) {
                    cleanArgs.push('-e', pat);
                }
            }
            await runGitCmd(cleanArgs, repoRoot);
        }
        if (hasStashIndexParent) {
            // Preserve unstaged vs staged index boundaries captured in stash^2 when rolling back a dirty checkpoint
            await runGitCmd(['read-tree', `${trimmedRef}^2`], repoRoot).catch(() => {});
        }

        if (untrackedRef) {
            const tempIndexDir = createPrivateTempDir('herdr-restore-idx-');
            const tempIndexPath = path.join(tempIndexDir, 'index');
            try {
                await runGitWithEnv(['read-tree', untrackedRef], repoRoot, { GIT_INDEX_FILE: tempIndexPath });
                await runGitWithEnv(['-c', 'core.autocrlf=false', 'checkout-index', '-a', '-f'], repoRoot, { GIT_INDEX_FILE: tempIndexPath });
            } finally {
                try {
                    fs.rmSync(tempIndexDir, { recursive: true, force: true });
                } catch {}
            }
        }

        return true;
    } catch {
        return false;
    }
}

/**
 * Lists available review checkpoints for the repository
 */
export async function listReviewCheckpoints(repoRoot: string): Promise<ReviewCheckpoint[]> {
    try {
        const out = await runGitCmd([
            'for-each-ref',
            '--format=%(refname:short)|%(objectname)|%(committerdate:raw)',
            'refs/herdr/checkpoints/'
        ], repoRoot);

        if (!out || !out.trim()) return [];

        const currentScopeId = computeWorktreeScopeId(repoRoot);
        const lines = out.trim().split('\n');
        const checkpoints: ReviewCheckpoint[] = [];
        for (const line of lines) {
            const parts = line.split('|');
            if (parts.length >= 3) {
                const refName = parts[0];
                const id = refName.replace(/^refs\/herdr\/checkpoints\//, '').replace(/^herdr\/checkpoints\//, '');
                const scopedMatch = id.match(/^checkpoint_\d+_wt_([a-f0-9]{8})_(.+)$/);
                if (scopedMatch && scopedMatch[1] !== currentScopeId) {
                    continue;
                }
                const hash = parts[1];
                const idTimestamp = extractCheckpointTimestamp(id);
                const rawDate = parts[2].split(' ')[0];
                const gitTimestamp = parseInt(rawDate, 10) * 1000;
                const timestamp = idTimestamp > 0
                    ? idTimestamp
                    : (Number.isFinite(gitTimestamp) ? gitTimestamp : 0);
                checkpoints.push({
                    id,
                    hash,
                    timestamp,
                    description: scopedMatch ? scopedMatch[2] : id,
                    ...(scopedMatch ? { worktreeScopeId: scopedMatch[1] } : {})
                });
            }
        }
        return checkpoints.sort((a, b) => b.timestamp - a.timestamp);
    } catch {
        return [];
    }
}

/**
 * Deletes a saved review checkpoint (and its companion untracked snapshot ref, if any).
 */
export async function deleteReviewCheckpoint(
    repoRoot: string,
    checkpointIdOrRef: string
): Promise<boolean> {
    if (!validateCheckpointRef(checkpointIdOrRef)) {
        return false;
    }

    const trimmed = checkpointIdOrRef.trim();
    const checkpointId = trimmed
        .replace(/^refs\/herdr\/checkpoints\//, '')
        .replace(/^herdr\/checkpoints\//, '');
    if (!checkpointId || checkpointId.includes('/')) {
        return false;
    }

    const scopedId = extractCheckpointScopeId(checkpointId);
    if (scopedId && scopedId !== computeWorktreeScopeId(repoRoot)) {
        return false;
    }

    const mainRef = `refs/herdr/checkpoints/${checkpointId}`;
    const untrackedRef = `refs/herdr/checkpoint-untracked/${checkpointId}`;

    try {
        const exists = (await runGitCmd(['rev-parse', '--verify', '--quiet', mainRef], repoRoot)).trim();
        if (!exists) {
            return false;
        }
        await runGitCmd(['update-ref', '-d', mainRef], repoRoot);
        await runGitCmd(['update-ref', '-d', untrackedRef], repoRoot).catch(() => {});
        return true;
    } catch {
        return false;
    }
}
