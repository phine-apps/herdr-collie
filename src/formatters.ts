/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as path from 'path';
import * as fs from 'fs';
import * as l10n from '@vscode/l10n';
import { isAgentBlocked, ParsedAgent, ParsedWorkspace, GitWorktreeInfo } from './parsers';

export interface ProblemItem {
    file: string;
    line: number;
    severity: 'Error' | 'Warning';
    message: string;
}

/**
 * Safely generates a markdown code block by calculating a fence that exceeds
 * any internal backtick sequence, preventing prompt injection or fence breakout.
 */
export function formatCodeFence(code: string, lang: string = ''): string {
    const text = code ?? '';
    const backtickMatches = text.match(/`+/g) || [];
    let maxBackticks = 2;
    for (const match of backtickMatches) {
        if (match.length > maxBackticks) {
            maxBackticks = match.length;
        }
    }
    const fence = '`'.repeat(Math.max(3, maxBackticks + 1));
    return `${fence}${lang}\n${text}\n${fence}`;
}

/**
 * Format active code selection context into Markdown
 */
export function formatSelectionContext(
    fileName: string, 
    startLine: number, 
    endLine: number, 
    languageId: string, 
    codeText: string
): string {
    const lineInfo = startLine === endLine ? `Line ${startLine}` : `Lines ${startLine}-${endLine}`;
    return `\`${fileName}\` (${lineInfo}):\n${formatCodeFence(codeText, languageId)}`;
}

/**
 * Format diagnostics for a single active document
 */
export function formatFileDiagnostics(
    fileName: string, 
    diagnostics: { line: number; message: string }[]
): string {
    if (diagnostics.length === 0) {
        return '';
    }
    const errorLines = diagnostics.map(d => `Line ${d.line}: ${d.message}`).join('\n');
    return `The following errors are present in \`${fileName}\`:\n${formatCodeFence(errorLines)}\nPlease fix them.`;
}

/**
 * Format workspace-wide problems into Markdown
 */
export function formatWorkspaceProblems(
    problemsByFile: { [file: string]: { line: number; severity: 'Error' | 'Warning'; message: string }[] }
): string {
    const errorLines: string[] = [];
    
    for (const [file, issues] of Object.entries(problemsByFile)) {
        if (!issues || issues.length === 0) continue;
        errorLines.push(`### \`${file}\``);
        for (const issue of issues) {
            errorLines.push(`- **Line ${issue.line}** [${issue.severity}]: ${issue.message}`);
        }
        errorLines.push('');
    }

    if (errorLines.length === 0) {
        return '';
    }

    return `Here are the current problems (errors/warnings) across the workspace:\n\n${errorLines.join('\n')}\n\nPlease help me fix these issues.`;
}

/**
 * Format staged/working tree git diff output into Markdown
 */
export function formatGitDiff(diffText: string, targetFile?: string, isStaged = false): string {
    const truncatedDiff = diffText.length > 50000 ? diffText.substring(0, 50000) + '\n... (truncated)' : diffText;
    const diffType = isStaged ? 'staged git diff' : 'working tree (unstaged) git diff';
    const fileSpecifier = targetFile ? ` for \`${targetFile}\`` : '';
    const action = isStaged ? 'Please review these staged changes.' : 'Please review these changes.';
    return `Here is the ${diffType}${fileSpecifier}:\n${formatCodeFence(truncatedDiff, 'diff')}\n${action}`;
}

/**
 * Format branch context information
 */
export function formatBranchContext(branchName: string, recentCommits: string): string {
    return `Here is the context for the current Git branch:\n\n**Current Branch:** \`${branchName}\`\n\n**Recent Commits:**\n${formatCodeFence(recentCommits.trim())}\n\nPlease keep this context in mind.`;
}

/**
 * Format symbol hover information
 */
export function formatHoverInfo(symbolName: string, hoverContents: string[]): string {
    const joined = hoverContents.filter(c => c.trim().length > 0).join('\n\n');
    return `Here is the type and documentation info for \`${symbolName}\`:\n\n${joined.trim()}\n\nPlease keep this API/type definition in mind.`;
}

/**
 * Format terminal output or error logs into Markdown
 */
export function formatTerminalOutput(
    terminalName: string, 
    outputText: string, 
    command?: string, 
    exitCode?: number
): string {
    const trimmed = outputText.trim();
    if (!trimmed) {
        return '';
    }

    const truncated = trimmed.length > 50000 ? trimmed.substring(0, 50000) + '\n... (truncated)' : trimmed;
    
    let header = `Here is the terminal output from \`${terminalName}\`:\n`;
    if (command) {
        header = `Here is the terminal output for command \`${command}\` (Terminal: \`${terminalName}\`):\n`;
    }

    let statusLine = '';
    let instruction = 'Please review this terminal output.';
    if (exitCode !== undefined) {
        if (exitCode !== 0) {
            statusLine = `\n**Exit Code:** \`${exitCode}\` (Execution failed)\n`;
            instruction = 'Please analyze this terminal failure/error and help me fix the issue.';
        } else {
            statusLine = `\n**Exit Code:** \`0\` (Success)\n`;
        }
    }

    return `${header}${statusLine}\n${formatCodeFence(truncated)}\n\n${instruction}`;
}

export interface StatusThemeIcon {
    id: string;
    color?: string;
}

export type AgentAttentionIconMeta = Pick<ParsedAgent, 'statusType' | 'unacknowledgedReason' | 'errorAcknowledged'>;
export type EffectiveAgentBadgeIcon = '🔴' | '❌' | '✅' | '🟡' | '🟢' | '⚪';

const BADGE_PRIORITY_ORDER: readonly EffectiveAgentBadgeIcon[] = ['🔴', '❌', '✅', '🟡', '🟢', '⚪'];

function isUrgentErrorState(statusIcon?: string, agentMeta?: AgentAttentionIconMeta): boolean {
    return agentMeta?.unacknowledgedReason === 'error'
        || (agentMeta?.statusType === 'error' && !agentMeta?.errorAcknowledged)
        || (statusIcon === '❌' && !agentMeta?.errorAcknowledged);
}

/**
 * Resolves the effective badge icon for an agent, taking attention tracker metadata
 * (unread done, unread/unacked error, acknowledged error) into account.
 */
export function getEffectiveAgentBadgeIcon(agent: ParsedAgent): EffectiveAgentBadgeIcon {
    if (agent.isBlocked || agent.statusType === 'blocked' || agent.statusIcon === '🔴') {
        return '🔴';
    }
    if (agent.unacknowledgedReason === 'error' || (agent.statusType === 'error' && !agent.errorAcknowledged)) {
        return '❌';
    }
    if (agent.errorAcknowledged) {
        return '⚪';
    }
    if (agent.unacknowledgedReason === 'done') {
        return '✅';
    }
    switch (agent.statusIcon) {
        case '❌':
        case '🟡':
        case '🟢':
        case '⚪':
            return agent.statusIcon;
        default:
            if (agent.statusType === 'working' || agent.isWorking) return '🟢';
            if (agent.statusType === 'idle') return '🟡';
            if (agent.statusType === 'error') return '❌';
            return '⚪';
    }
}

/**
 * Maps rolled-up agent status to VS Code ThemeIcon id and color for workspaces:
 * - 🔴 Blocked / ❌ Error: circle-filled with charts.red
 * - ✅ Unread Done: circle-filled with charts.blue
 * - 🟡 Idle/Waiting: circle-filled with charts.yellow
 * - 🟢 Working: circle-filled with charts.green
 * - ⚪ Done/Other: circle-filled with charts.gray
 * - None: circle-outline with disabledForeground (consistent alignment for inactive workspaces)
 */
export function getWorkspaceStatusThemeIcon(statusIcon?: string): StatusThemeIcon {
    switch (statusIcon) {
        case '🔴':
        case '❌':
            return { id: 'circle-filled', color: 'charts.red' };
        case '✅':
            return { id: 'circle-filled', color: 'charts.blue' };
        case '🟡':
            return { id: 'circle-filled', color: 'charts.yellow' };
        case '🟢':
            return { id: 'circle-filled', color: 'charts.green' };
        case '⚪':
            return { id: 'circle-filled', color: 'charts.gray' };
        default:
            return { id: 'circle-outline', color: 'disabledForeground' };
    }
}

/**
 * Maps agent status to VS Code ThemeIcon id and color:
 * - Blocked / 🔴 / Unread or Unacked Error / ❌: circle-filled with charts.red
 * - Acknowledged Error: circle-filled with charts.gray
 * - Unread Done / ✅: circle-filled with charts.blue
 * - 🟡 Idle: circle-filled with charts.yellow
 * - 🟢 Working: circle-filled with charts.green
 * - ⚪ Done/Other: circle-filled with charts.gray
 */
export function getAgentStatusThemeIcon(
    statusIcon?: string,
    isBlocked?: boolean,
    agentMeta?: AgentAttentionIconMeta
): StatusThemeIcon {
    if (isBlocked || statusIcon === '🔴' || isUrgentErrorState(statusIcon, agentMeta)) {
        return { id: 'circle-filled', color: 'charts.red' };
    }
    if (agentMeta?.errorAcknowledged) {
        return { id: 'circle-filled', color: 'charts.gray' };
    }
    if (agentMeta?.unacknowledgedReason === 'done' || statusIcon === '✅') {
        return { id: 'circle-filled', color: 'charts.blue' };
    }
    switch (statusIcon) {
        case '🟡':
            return { id: 'circle-filled', color: 'charts.yellow' };
        case '🟢':
            return { id: 'circle-filled', color: 'charts.green' };
        case '⚪':
            return { id: 'circle-filled', color: 'charts.gray' };
        default:
            return { id: 'circle-outline', color: 'disabledForeground' };
    }
}

/**
 * Maps rolled-up agent status to SVG icon filename in media/icons/:
 * - 🔴 Blocked / ❌ Error: status-red.svg (or status-star-red.svg when favorited)
 * - ✅ Unread Done: status-blue.svg (or status-star-blue.svg)
 * - 🟡 Idle/Waiting: status-yellow.svg (or status-star-yellow.svg)
 * - 🟢 Working: status-green.svg (or status-star-green.svg)
 * - ⚪ Done/Other: status-gray.svg (or status-star-gray.svg)
 * - None: status-none.svg (or status-star-none.svg)
 */
export function getWorkspaceStatusIconFile(statusIcon?: string, isFavorite: boolean = false): string {
    const prefix = isFavorite ? 'status-star-' : 'status-';
    switch (statusIcon) {
        case '🔴':
        case '❌':
            return `${prefix}red.svg`;
        case '✅':
            return `${prefix}blue.svg`;
        case '🟡':
            return `${prefix}yellow.svg`;
        case '🟢':
            return `${prefix}green.svg`;
        case '⚪':
            return `${prefix}gray.svg`;
        default:
            return `${prefix}none.svg`;
    }
}

/**
 * Maps agent status to SVG icon filename in media/icons/:
 * - Blocked / 🔴 / Unread or Unacked Error / ❌: status-red.svg
 * - Acknowledged Error: status-gray.svg
 * - Unread Done / ✅: status-blue.svg
 * - 🟡 Idle: status-yellow.svg
 * - 🟢 Working: status-green.svg
 * - ⚪ Done/Other: status-gray.svg
 * - None: status-none.svg
 */
export function getAgentStatusIconFile(
    statusIcon?: string,
    isBlocked?: boolean,
    agentMeta?: AgentAttentionIconMeta
): string {
    if (isBlocked || statusIcon === '🔴' || isUrgentErrorState(statusIcon, agentMeta)) {
        return 'status-red.svg';
    }
    if (agentMeta?.errorAcknowledged) {
        return 'status-gray.svg';
    }
    if (agentMeta?.unacknowledgedReason === 'done' || statusIcon === '✅') {
        return 'status-blue.svg';
    }
    switch (statusIcon) {
        case '🟡':
            return 'status-yellow.svg';
        case '🟢':
            return 'status-green.svg';
        case '⚪':
            return 'status-gray.svg';
        default:
            return 'status-none.svg';
    }
}

export interface WorkspaceDisplayInfo {
    label: string;
    displayLabel: string;
    statusIcon?: string;
    statusThemeIcon: StatusThemeIcon;
    statusIconFile: string;
    description: string;
    tooltip: string;
    iconId: string;
    isFocused: boolean;
    isCurrentWindow: boolean;
    isWorktree: boolean;
    isFavorite: boolean;
    branchName?: string;
    agentBadges?: string;
    matchedAgents: ParsedAgent[];
}

/**
 * Returns the highest priority status icon for a group of agents, matching Herdr's attention priority:
 * 1. 🔴 Blocked (attention needed immediately)
 * 2. ❌ Active unacked or unread Error
 * 3. ✅ Unread Done
 * 4. 🟡 Idle / Waiting (ready for prompt / finished task)
 * 5. 🟢 Working (actively running)
 * 6. ⚪ Done (acknowledged) / Acknowledged Error
 */
export function getAggregateStatusIcon(agents: ParsedAgent[]): string | undefined {
    if (!agents || agents.length === 0) {
        return undefined;
    }
    const effectiveIcons = agents.map(a => getEffectiveAgentBadgeIcon(a));
    for (const icon of BADGE_PRIORITY_ORDER) {
        if (effectiveIcons.includes(icon)) {
            return icon;
        }
    }
    return effectiveIcons[0] || '⚪';
}

export function normalizePathForComparison(p?: string): string {
    if (!p) return '';
    let normalized = path.normalize(p).replace(/[\/\\]+$/, '');
    if (!normalized && p.trim()) {
        normalized = path.sep;
    }
    if (process.platform === 'win32' || process.platform === 'darwin') {
        normalized = normalized.toLowerCase();
    }
    return normalized;
}

/**
 * Checks whether candidatePath equals basePath or is strictly inside basePath directory.
 */
export function isSameOrSubPath(candidatePath?: string, basePath?: string): boolean {
    const candidateNorm = normalizePathForComparison(candidatePath);
    const baseNorm = normalizePathForComparison(basePath);
    if (!candidateNorm || !baseNorm) {
        return false;
    }
    if (candidateNorm === baseNorm) {
        return true;
    }
    const prefix = baseNorm.endsWith(path.sep) ? baseNorm : `${baseNorm}${path.sep}`;
    return candidateNorm.startsWith(prefix);
}

/**
 * Checks whether a `path.relative()` result represents a strict path inside the root directory
 * (non-empty, not `..`, not escaping via `../` or `..\\`, and not absolute).
 * Unlike `!rel.startsWith('..')`, this safely accepts valid filenames starting with `..` (e.g. `..env`).
 */
export function isRelativePathWithinRoot(relPath: string): boolean {
    return Boolean(relPath)
        && relPath !== '..'
        && !relPath.startsWith('../')
        && !relPath.startsWith('..\\')
        && !path.isAbsolute(relPath);
}

export function safeRealPath(targetPath: string): string {
    try {
        return typeof fs.realpathSync.native === 'function'
            ? fs.realpathSync.native(targetPath)
            : fs.realpathSync(targetPath);
    } catch {
        return path.resolve(targetPath);
    }
}

export function isSameResolvedPath(a?: string, b?: string): boolean {
    if (!a || !b) {
        return false;
    }
    return normalizePathForComparison(safeRealPath(a)) === normalizePathForComparison(safeRealPath(b));
}

/**
 * Resolves the agent matching `worktreePath` using deepest (longest-prefix) worktree matching
 * so agents running in nested `.worktrees/<slug>` directories are not attributed to the parent main repo.
 */
export function findAgentForWorktree<T extends { cwd?: string }>(
    worktreePath: string,
    allWorktreePaths: string[],
    agents: readonly T[]
): T | undefined {
    const targetNorm = normalizePathForComparison(safeRealPath(worktreePath));
    if (!targetNorm) {
        return undefined;
    }

    const resolvedRoots = Array.from(
        new Set(allWorktreePaths.filter(Boolean).map(p => safeRealPath(p)))
    );
    if (!resolvedRoots.some(r => normalizePathForComparison(r) === targetNorm)) {
        resolvedRoots.push(safeRealPath(worktreePath));
    }

    return agents.find(agent => {
        if (!agent.cwd) return false;
        const agentRealCwd = safeRealPath(agent.cwd);
        let bestRootNorm = '';
        let bestLen = -1;
        for (const root of resolvedRoots) {
            if (!isSameOrSubPath(agentRealCwd, root)) continue;
            const rootNorm = normalizePathForComparison(root);
            if (rootNorm.length > bestLen) {
                bestLen = rootNorm.length;
                bestRootNorm = rootNorm;
            }
        }
        return bestLen >= 0 && bestRootNorm === targetNorm;
    });
}

/**
 * Finds an existing Herdr workspace matching the current VS Code project directory.
 * Prefers normalized cwd equality (preserving matches across workspace renames while
 * avoiding collisions on identical basenames in different directories), falling back
 * to id match or label match when cwd is unavailable.
 */
export function findMatchingWorkspaceForCwd(
    workspaces: ParsedWorkspace[],
    currentCwd?: string,
    wsName?: string
): ParsedWorkspace | undefined {
    const normCurrent = currentCwd ? normalizePathForComparison(safeRealPath(currentCwd)) : '';
    if (normCurrent) {
        const byCwd = workspaces.find(w => {
            const wsCwd = w.cwd ? normalizePathForComparison(safeRealPath(w.cwd)) : '';
            return Boolean(wsCwd) && wsCwd === normCurrent;
        });
        if (byCwd) {
            return byCwd;
        }
    }

    return workspaces.find(w =>
        (Boolean(currentCwd) && w.id === currentCwd) ||
        (!w.cwd && Boolean(wsName) && w.label === wsName)
    );
}

/**
 * Format workspace display information for TreeView, QuickPick, HUD, and tooltips
 */
export function formatWorkspaceDisplay(
    ws: ParsedWorkspace,
    worktrees: GitWorktreeInfo[] = [],
    agents: ParsedAgent[] = [],
    currentWorkspaceFolder?: string,
    isFavorite: boolean = false
): WorkspaceDisplayInfo {
    const wsCwdReal = ws.cwd ? safeRealPath(ws.cwd) : '';
    const wsCwdNorm = normalizePathForComparison(wsCwdReal);
    const matchedWt = wsCwdNorm
        ? worktrees.find(w => Boolean(w.worktree) && normalizePathForComparison(safeRealPath(w.worktree)) === wsCwdNorm)
        : undefined;
    const isWorktree = Boolean(matchedWt && !matchedWt.isMain);
    const branchName = matchedWt?.branch;

    const currentFolderReal = currentWorkspaceFolder ? safeRealPath(currentWorkspaceFolder) : '';
    const isCurrentWindow = Boolean(wsCwdReal && currentFolderReal) && isSameOrSubPath(wsCwdReal, currentFolderReal);
    const isFocused = Boolean(ws.focused);

    // Filter agents associated with this workspace
    const wsAgents = agents.filter(a =>
        a.workspaceId
            ? a.workspaceId === ws.id
            : Boolean(
                (a.workspaceLabel && a.workspaceLabel === ws.label) ||
                (wsCwdNorm && a.workspaceCwd && normalizePathForComparison(safeRealPath(a.workspaceCwd)) === wsCwdNorm)
            )
    );

    // Roll-up agent status to workspace
    const statusIcon = getAggregateStatusIcon(wsAgents);
    const statusThemeIcon = getWorkspaceStatusThemeIcon(statusIcon);
    const label = ws.label;

    // Build agent badges:
    // - If 1 or 2 agents: show names and icons: "claude 🟢, cursor 🟡"
    // - If 3 or more agents: aggregate by status count prioritizing urgency: "🔴 1, ❌ 1, ✅ 1, 🟢 2, 🟡 1"
    let agentBadges = '';
    if (wsAgents.length > 0 && wsAgents.length <= 2) {
        agentBadges = wsAgents.map(a => `${a.name || 'Agent'} ${getEffectiveAgentBadgeIcon(a)}`).join(', ');
    } else if (wsAgents.length > 2) {
        const iconCounts = new Map<EffectiveAgentBadgeIcon, number>();
        for (const a of wsAgents) {
            const icon = getEffectiveAgentBadgeIcon(a);
            iconCounts.set(icon, (iconCounts.get(icon) || 0) + 1);
        }
        const sortedIcons = Array.from(iconCounts.keys()).sort((a, b) => {
            const idxA = BADGE_PRIORITY_ORDER.indexOf(a);
            const idxB = BADGE_PRIORITY_ORDER.indexOf(b);
            const orderA = idxA === -1 ? 999 : idxA;
            const orderB = idxB === -1 ? 999 : idxB;
            return orderA - orderB;
        });
        agentBadges = sortedIcons.map(icon => `${icon} ${iconCounts.get(icon)}`).join(', ');
    }

    // Build concise description: only show branch (if worktree) and agentBadges
    const descParts: string[] = [];
    if (isWorktree && branchName) {
        descParts.push(`(${branchName})`);
    }
    if (agentBadges) {
        descParts.push(`[${agentBadges}]`);
    } else if (!isWorktree && ws.cwd) {
        descParts.push(ws.cwd);
    } else if (!isWorktree) {
        descParts.push(`ID: ${ws.id}`);
    }

    const description = descParts.join(' • ');

    // Build rich tooltip
    const tooltipLines: string[] = [
        l10n.t('Workspace: {0}', `${ws.label}${isFocused ? l10n.t(' (Active in Herdr)') : ''}`)
    ];
    if (isFavorite) {
        tooltipLines.push(l10n.t('★ Favorite workspace'));
    }
    if (ws.cwd) {
        tooltipLines.push(l10n.t('Path: {0}', ws.cwd));
    }
    if (branchName) {
        tooltipLines.push(l10n.t('Branch: {0}', `${branchName}${isWorktree ? l10n.t(' (Git Worktree)') : ''}`));
    }
    if (isCurrentWindow) {
        tooltipLines.push(l10n.t('VS Code Window: Matches current open folder'));
    }
    tooltipLines.push(l10n.t('Workspace ID: {0}', ws.id));

    if (wsAgents.length > 0) {
        tooltipLines.push(`\n${l10n.t('Active Agents ({0}):', wsAgents.length)}`);
        for (const a of wsAgents) {
            tooltipLines.push(`- ${getEffectiveAgentBadgeIcon(a)} ${a.name} (${a.status})`);
        }
    } else {
        tooltipLines.push(`\n${l10n.t('Active Agents: (None)')}`);
    }

    const tooltip = tooltipLines.join('\n');

    // Determine icon
    let iconId = 'window';
    if (isWorktree) {
        iconId = 'git-branch';
    } else if (isCurrentWindow) {
        iconId = 'folder-active';
    }

    const statusIconFile = getWorkspaceStatusIconFile(statusIcon, isFavorite);

    return {
        label,
        displayLabel: ws.label,
        statusIcon,
        statusThemeIcon,
        statusIconFile,
        description,
        tooltip,
        iconId,
        isFocused,
        isCurrentWindow,
        isWorktree,
        isFavorite,
        branchName,
        agentBadges: agentBadges || undefined,
        matchedAgents: wsAgents
    };
}

export interface AgentDisplayInfo {
    label: string;
    agentName: string;
    statusThemeIcon: StatusThemeIcon;
    statusIconFile: string;
    description: string;
    tooltip: string;
    displayLabel: string;
    wsBadge: string;
    branchName?: string;
    durationText?: string;
}

/**
 * Formats an elapsed millisecond duration into a compact human-readable string (e.g. "45s", "2m 5s", "1h 15m")
 */
export function formatDurationCompact(elapsedMs: number): string {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 1000) {
        return '0s';
    }
    const totalSeconds = Math.floor(elapsedMs / 1000);
    if (totalSeconds < 60) {
        return `${totalSeconds}s`;
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (totalMinutes < 60) {
        return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
    }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function getAgentStateLabel(agent: ParsedAgent): string | undefined {
    if (isAgentBlocked(agent)) {
        switch (agent.blockedKind) {
            case 'question':
                return l10n.t('Question');
            case 'auth':
                return l10n.t('Auth Required');
            case 'permission':
                return l10n.t('Permission Needed');
            default:
                return l10n.t('Input Needed');
        }
    }
    if (agent.unacknowledgedReason === 'error') {
        return l10n.t('Error (unread)');
    }
    if (agent.errorAcknowledged) {
        return l10n.t('Error (ack)');
    }
    if (agent.statusType === 'error') {
        return l10n.t('Error');
    }
    if (agent.unacknowledgedReason === 'done') {
        return l10n.t('Done (unread)');
    }
    if ((agent.isWorking || agent.statusType === 'working') && typeof agent.progress === 'number' && Number.isFinite(agent.progress)) {
        return l10n.t('Working {0}%', agent.progress);
    }
    return undefined;
}

/**
 * Format agent display information for TreeView, QuickPick, and tooltips (matching Herdr TUI convention)
 */
export function formatAgentDisplay(
    agent: ParsedAgent,
    worktrees: GitWorktreeInfo[] = [],
    nowMs: number = Date.now()
): AgentDisplayInfo {
    const agentCwdNorm = agent.workspaceCwd ? normalizePathForComparison(safeRealPath(agent.workspaceCwd)) : '';
    const matchedWt = agentCwdNorm
        ? worktrees.find(w => Boolean(w.worktree) && normalizePathForComparison(safeRealPath(w.worktree)) === agentCwdNorm)
        : undefined;
    const branchName = matchedWt?.branch;
    const wsName = agent.workspaceLabel || (agent.workspaceId ? `Workspace ${agent.workspaceId}` : '');

    const branchPart = branchName ? `(${branchName})` : '';
    const wsBadge = wsName && branchPart ? `${wsName} ${branchPart}` : (wsName || branchPart);

    const agentName = agent.name && agent.name !== agent.id ? agent.name : 'Agent';
    const effectiveBadgeIcon = getEffectiveAgentBadgeIcon(agent);
    const label = `${effectiveBadgeIcon} ${agentName}`;
    const statusThemeIcon = getAgentStatusThemeIcon(agent.statusIcon, agent.isBlocked, agent);
    const statusIconFile = getAgentStatusIconFile(agent.statusIcon, agent.isBlocked, agent);

    const durationText = (typeof agent.statusChangedAt === 'number' && nowMs >= agent.statusChangedAt)
        ? formatDurationCompact(nowMs - agent.statusChangedAt)
        : undefined;

    const stateLabel = getAgentStateLabel(agent);
    let description = '';
    if (stateLabel) {
        const stateWithDuration = durationText ? `${stateLabel} (${durationText})` : stateLabel;
        description = wsBadge ? `${stateWithDuration} • ${wsBadge}` : `${stateWithDuration} (${agent.id})`;
    } else {
        const baseDesc = wsBadge || `(${agent.id})`;
        description = durationText ? `${baseDesc} • ${durationText}` : baseDesc;
    }

    const detailSnippet = agent.statusMessage || agent.latestOutput;
    if (detailSnippet) {
        description = `${description} • ${detailSnippet}`;
    }

    const tooltipLines: string[] = [
        l10n.t('Agent: {0}', agentName),
        l10n.t('Workspace: {0}', agent.workspaceLabel || (agent.workspaceId ? l10n.t('Workspace {0}', agent.workspaceId) : l10n.t('Unknown')))
    ];
    if (branchName) {
        tooltipLines.push(l10n.t('Branch: {0}', branchName));
    }
    if (agent.workspaceCwd) {
        tooltipLines.push(l10n.t('Path: {0}', agent.workspaceCwd));
    }
    tooltipLines.push(l10n.t('Pane ID: {0}', agent.id));
    const statusWithDuration = durationText ? `${agent.status} (${durationText})` : agent.status;
    tooltipLines.push(`${l10n.t('Status: {0}', statusWithDuration)}${isAgentBlocked(agent) ? `\n${l10n.t('⚠️ Waiting for user confirmation')}` : ''}`);
    if (agent.statusMessage) {
        tooltipLines.push(l10n.t('Status Message: {0}', agent.statusMessage));
    }
    if (agent.latestOutput) {
        tooltipLines.push(l10n.t('Latest Output: {0}', agent.latestOutput));
    }

    const tooltip = tooltipLines.join('\n');
    const displayLabel = `${agentName} [${wsBadge || agent.id}]`;

    const result: AgentDisplayInfo = {
        label,
        agentName,
        statusThemeIcon,
        statusIconFile,
        description,
        tooltip,
        displayLabel,
        wsBadge,
        branchName
    };
    if (durationText !== undefined) {
        result.durationText = durationText;
    }
    return result;
}

export type AgentSortOrder = 'grouped' | 'priority';

/**
 * Sorts agents by workspace group (grouped) or attention queue urgency (priority).
 * When `favoriteWorkspaceIds` is provided:
 * - In 'grouped' mode, agents belonging to favorite workspaces appear first.
 * - In 'priority' mode, urgency stays primary and favorite workspaces break ties.
 */
export function sortAgents(
    agents: ParsedAgent[], 
    sortOrder: AgentSortOrder = 'grouped',
    favoriteWorkspaceIds?: ReadonlySet<string>
): ParsedAgent[] {
    const list = [...agents];
    const isFavWs = (agent: ParsedAgent): boolean =>
        Boolean(favoriteWorkspaceIds && agent.workspaceId && favoriteWorkspaceIds.has(agent.workspaceId));

    if (sortOrder === 'priority') {
        const priorityScore = (agent: ParsedAgent): number => {
            if (agent.isBlocked || agent.statusType === 'blocked') return 0;
            if (agent.unacknowledgedReason === 'error' || (agent.statusType === 'error' && !agent.errorAcknowledged)) return 1;
            if (agent.unacknowledgedReason === 'done') return 2;
            if (agent.isWorking || agent.statusType === 'working') return 3;
            if (agent.statusType === 'idle') return 4;
            if (agent.statusType === 'done' || agent.errorAcknowledged) return 5;
            return 6;
        };

        return list.sort((a, b) => {
            const scoreA = priorityScore(a);
            const scoreB = priorityScore(b);
            if (scoreA !== scoreB) {
                return scoreA - scoreB;
            }
            const favA = isFavWs(a);
            const favB = isFavWs(b);
            if (favA !== favB) {
                return favA ? -1 : 1;
            }
            const wsA = a.workspaceLabel || a.workspaceId || '';
            const wsB = b.workspaceLabel || b.workspaceId || '';
            if (wsA !== wsB) {
                return wsA.localeCompare(wsB);
            }
            return a.id.localeCompare(b.id);
        });
    }

    // 'grouped' sort: Favorite workspaces first, then group by workspace, then pane ID / agent name
    return list.sort((a, b) => {
        const favA = isFavWs(a);
        const favB = isFavWs(b);
        if (favA !== favB) {
            return favA ? -1 : 1;
        }
        const wsA = a.workspaceLabel || (a.workspaceId ? `Workspace ${a.workspaceId}` : '');
        const wsB = b.workspaceLabel || (b.workspaceId ? `Workspace ${b.workspaceId}` : '');
        if (wsA !== wsB) {
            return wsA.localeCompare(wsB);
        }
        return a.id.localeCompare(b.id);
    });
}

export interface GitHubIssueSummary {
    number: number;
    title: string;
    body?: string;
    url?: string;
    labels?: string[];
}

export interface FailingPrCheckSummary {
    name: string;
    state: string;
    link?: string;
    description?: string;
}

const MAX_ISSUE_BODY_CHARS = 4000;
const MAX_CI_LOG_CHARS = 6000;

/**
 * Strips ANSI CSI, OSC (including VS Code 633 shell integration markers), and control characters
 * from raw terminal or CI log streams while preserving readable line breaks and indentation.
 */
export function stripTerminalControlSequences(raw: string): string {
    if (!raw) return '';

    const normalized = raw
        // OSC sequences: ESC ] ... BEL or ESC \
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        // DCS / SOS / PM / APC sequences (linear-time negated class prevents O(N^2) backtracking)
        .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, '')
        // CSI sequences: ESC [ ... final byte
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        // Remaining 2-byte ESC sequences (e.g. charset switches)
        .replace(/\x1b[@-Z\\-_]|\x1b[()][A-Za-z0-9]/g, '')
        // Normalize CRLF -> LF
        .replace(/\r\n/g, '\n')
        // Collapse standalone CR progress updates onto newlines cleanly, then remove remaining C0 controls (except \t and \n)
        .replace(/\r/g, '\n')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

    return normalized.trim();
}

/**
 * Sanitizes untrusted inline text (titles, labels, branch/check names, URLs) for single-line Markdown rendering.
 */
function sanitizeInlineMarkdown(value: string): string {
    return (value || '')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/`+/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Formats a GitHub Issue into a structured, code-fence-escaped task prompt for a worktree agent.
 */
export function formatGitHubIssueTaskPrompt(
    issue: GitHubIssueSummary,
    additionalInstruction?: string
): string {
    const cleanTitle = sanitizeInlineMarkdown(issue.title || '');
    const lines: string[] = [
        `## 🎯 GitHub Issue #${issue.number}: ${cleanTitle || 'Untitled Issue'}`
    ];

    const cleanUrl = issue.url ? sanitizeInlineMarkdown(issue.url) : '';
    if (cleanUrl) {
        lines.push(`- URL: ${cleanUrl}`);
    }
    if (issue.labels && issue.labels.length > 0) {
        const cleanLabels = issue.labels.map(sanitizeInlineMarkdown).filter(Boolean);
        if (cleanLabels.length > 0) {
            lines.push(`- Labels: ${cleanLabels.join(', ')}`);
        }
    }

    const rawBodyInput = issue.body || '';
    const maxRawBodyScan = MAX_ISSUE_BODY_CHARS * 4;
    const boundedBodyInput = rawBodyInput.length > maxRawBodyScan
        ? rawBodyInput.slice(0, maxRawBodyScan)
        : rawBodyInput;
    const rawBody = stripTerminalControlSequences(boundedBodyInput);
    if (rawBody) {
        const wasTruncated = rawBodyInput.length > maxRawBodyScan || rawBody.length > MAX_ISSUE_BODY_CHARS;
        const bodySnippet = wasTruncated
            ? `${rawBody.slice(0, MAX_ISSUE_BODY_CHARS)}\n... [truncated]`
            : rawBody;
        lines.push('');
        lines.push('### Issue Description');
        lines.push(formatCodeFence(bodySnippet, 'markdown'));
    }

    const cleanAdditional = stripTerminalControlSequences(additionalInstruction || '');
    if (cleanAdditional) {
        lines.push('');
        lines.push('### Additional Instructions');
        lines.push(cleanAdditional);
    }

    lines.push('');
    lines.push('### Workflow');
    lines.push('1. Investigate the root cause or requirements described in the issue.');
    lines.push('2. Implement the changes cleanly and add or update unit/integration tests.');
    lines.push('3. Run the relevant build and test suite to verify everything passes.');

    return lines.join('\n');
}

/**
 * Formats failing Pull Request CI checks and optional failed run logs into a fix prompt for an agent.
 */
export function formatFailingPrChecksPrompt(
    branchName: string,
    checks: FailingPrCheckSummary[],
    logSnippet?: string
): string {
    const cleanBranch = sanitizeInlineMarkdown(branchName) || 'branch';
    const lines: string[] = [
        `## 🔴 Failing PR Checks (\`${cleanBranch}\`)`,
        '',
        `The following CI check(s) failed on branch \`${cleanBranch}\`:`
    ];

    for (const check of checks) {
        const name = sanitizeInlineMarkdown(check.name);
        const state = sanitizeInlineMarkdown(check.state || 'FAIL');
        const descText = check.description ? sanitizeInlineMarkdown(check.description) : '';
        const desc = descText ? ` — ${descText}` : '';
        const linkText = check.link ? sanitizeInlineMarkdown(check.link) : '';
        const link = linkText ? ` (${linkText})` : '';
        lines.push(`- **${name}** [${state}]${desc}${link}`);
    }

    const rawLogInput = logSnippet || '';
    const maxRawLogScan = MAX_CI_LOG_CHARS * 4;
    const boundedLogInput = rawLogInput.length > maxRawLogScan
        ? rawLogInput.slice(rawLogInput.length - maxRawLogScan)
        : rawLogInput;
    const rawLog = stripTerminalControlSequences(boundedLogInput);
    if (rawLog) {
        const wasTruncated = rawLogInput.length > maxRawLogScan || rawLog.length > MAX_CI_LOG_CHARS;
        const trimmedLog = wasTruncated
            ? `... [earlier logs truncated]\n${rawLog.slice(Math.max(0, rawLog.length - MAX_CI_LOG_CHARS))}`
            : rawLog;
        lines.push('');
        lines.push('### Failed CI Log Tail');
        lines.push(formatCodeFence(trimmedLog, 'text'));
    }

    lines.push('');
    lines.push('### Required Action');
    lines.push('1. Diagnose the CI failure(s) above and reproduce them locally.');
    lines.push('2. Fix the issue cleanly and verify the build/tests pass locally.');
    lines.push(`3. Commit and push the fix to \`${cleanBranch}\`.`);

    return lines.join('\n');
}

