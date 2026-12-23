/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import * as l10n from '@vscode/l10n';
import {
    formatSelectionContext,
    formatFileDiagnostics,
    formatWorkspaceProblems,
    formatGitDiff,
    formatBranchContext,
    formatHoverInfo,
    formatTerminalOutput,
    formatAgentDisplay,
    formatWorkspaceDisplay,
    getAggregateStatusIcon,
    getWorkspaceStatusThemeIcon,
    getAgentStatusThemeIcon,
    getWorkspaceStatusIconFile,
    getAgentStatusIconFile,
    sortAgents,
    formatCodeFence,
    formatDurationCompact,
    findMatchingWorkspaceForCwd,
    isSameOrSubPath,
    isRelativePathWithinRoot,
    stripTerminalControlSequences,
    formatGitHubIssueTaskPrompt,
    formatFailingPrChecksPrompt
} from '../../formatters';
import { ParsedAgent, ParsedWorkspace, GitWorktreeInfo } from '../../parsers';

describe('formatters Unit Tests', () => {
    describe('formatSelectionContext', () => {
        it('formats single line selection', () => {
            const result = formatSelectionContext('src/app.ts', 10, 10, 'typescript', 'const x = 1;');
            expect(result).to.equal('`src/app.ts` (Line 10):\n```typescript\nconst x = 1;\n```');
        });

        it('formats multi line selection', () => {
            const result = formatSelectionContext('src/app.ts', 10, 15, 'typescript', 'function foo() {\n  return 42;\n}');
            expect(result).to.equal('`src/app.ts` (Lines 10-15):\n```typescript\nfunction foo() {\n  return 42;\n}\n```');
        });
    });

    describe('formatFileDiagnostics', () => {
        it('returns empty string if diagnostics array is empty', () => {
            expect(formatFileDiagnostics('src/app.ts', [])).to.equal('');
        });

        it('formats multiple diagnostic items', () => {
            const result = formatFileDiagnostics('src/app.ts', [
                { line: 5, message: 'Variable not used' },
                { line: 12, message: 'Type mismatch' }
            ]);
            expect(result).to.include('The following errors are present in `src/app.ts`:');
            expect(result).to.include('Line 5: Variable not used');
            expect(result).to.include('Line 12: Type mismatch');
            expect(result).to.include('Please fix them.');
        });
    });

    describe('formatWorkspaceProblems', () => {
        it('returns empty string when no problems exist', () => {
            expect(formatWorkspaceProblems({})).to.equal('');
            expect(formatWorkspaceProblems({ 'file.ts': [] })).to.equal('');
        });

        it('formats workspace errors and warnings grouped by file', () => {
            const result = formatWorkspaceProblems({
                'src/a.ts': [
                    { line: 1, severity: 'Error', message: 'Syntax error' },
                    { line: 5, severity: 'Warning', message: 'Unused var' }
                ],
                'src/b.ts': [
                    { line: 20, severity: 'Error', message: 'Cannot find name' }
                ]
            });
            expect(result).to.include('### `src/a.ts`');
            expect(result).to.include('- **Line 1** [Error]: Syntax error');
            expect(result).to.include('- **Line 5** [Warning]: Unused var');
            expect(result).to.include('### `src/b.ts`');
            expect(result).to.include('- **Line 20** [Error]: Cannot find name');
        });
    });

    describe('formatGitDiff', () => {
        it('formats staged diff for whole repo', () => {
            const result = formatGitDiff('diff --git a/test.ts b/test.ts', undefined, true);
            expect(result).to.include('Here is the staged git diff:');
            expect(result).to.include('Please review these staged changes.');
        });

        it('formats working tree diff for single file', () => {
            const result = formatGitDiff('diff --git a/test.ts b/test.ts', 'src/test.ts', false);
            expect(result).to.include('Here is the working tree (unstaged) git diff for `src/test.ts`:');
            expect(result).to.include('Please review these changes.');
        });

        it('truncates very large diffs beyond 50,000 characters', () => {
            const hugeDiff = 'x'.repeat(60000);
            const result = formatGitDiff(hugeDiff, 'huge.ts', false);
            expect(result).to.include('... (truncated)');
            expect(result.length).to.be.lessThan(55000);
        });
    });

    describe('formatBranchContext', () => {
        it('formats branch name and recent commits', () => {
            const result = formatBranchContext('feature/login', 'a1b2c3d Add login UI\ne4f5g6h Fix auth');
            expect(result).to.include('**Current Branch:** `feature/login`');
            expect(result).to.include('a1b2c3d Add login UI');
        });
    });

    describe('formatHoverInfo', () => {
        it('formats hover text and symbol name', () => {
            const result = formatHoverInfo('calculateSum', ['(function) calculateSum(a: number, b: number): number', 'Computes sum of numbers']);
            expect(result).to.include('Here is the type and documentation info for `calculateSum`:');
            expect(result).to.include('(function) calculateSum(a: number, b: number): number');
            expect(result).to.include('Computes sum of numbers');
        });
    });

    describe('formatTerminalOutput', () => {
        it('returns empty string if output text is whitespace or empty', () => {
            expect(formatTerminalOutput('bash', '')).to.equal('');
            expect(formatTerminalOutput('bash', '   \n  ')).to.equal('');
        });

        it('formats general terminal output without command or exit code', () => {
            const result = formatTerminalOutput('zsh', 'Hello World\nBuild passed');
            expect(result).to.include('Here is the terminal output from `zsh`:');
            expect(result).to.include('Hello World\nBuild passed');
            expect(result).to.include('Please review this terminal output.');
        });

        it('formats failed command execution with non-zero exit code', () => {
            const result = formatTerminalOutput('zsh', 'Error: Cannot find module foo', 'npm test', 1);
            expect(result).to.include('Here is the terminal output for command `npm test` (Terminal: `zsh`):');
            expect(result).to.include('**Exit Code:** `1` (Execution failed)');
            expect(result).to.include('Error: Cannot find module foo');
            expect(result).to.include('Please analyze this terminal failure/error and help me fix the issue.');
        });

        it('formats successful command execution with exit code 0', () => {
            const result = formatTerminalOutput('zsh', 'All 10 tests passed', 'pytest', 0);
            expect(result).to.include('Here is the terminal output for command `pytest` (Terminal: `zsh`):');
            expect(result).to.include('**Exit Code:** `0` (Success)');
            expect(result).to.include('All 10 tests passed');
            expect(result).to.include('Please review this terminal output.');
        });

        it('truncates very long terminal output (>50000 chars)', () => {
            const longText = 'log line\n'.repeat(7000);
            const result = formatTerminalOutput('zsh', longText);
            expect(result).to.include('... (truncated)');
            expect(result.length).to.be.lessThan(55000);
        });
    });

    describe('formatAgentDisplay', () => {
        it('formats agent with standard workspace label and idle status (omitting redundant State text)', () => {
            const agent: ParsedAgent = {
                id: 'w1:p1',
                name: 'cursor',
                status: 'idle',
                statusType: 'idle',
                statusIcon: '🟡',
                isWorking: false,
                isBlocked: false,
                workspaceId: 'w1',
                workspaceLabel: 'herdr-collie',
                workspaceCwd: '/path/to/herdr-collie'
            };

            const result = formatAgentDisplay(agent);
            expect(result.label).to.equal('🟡 cursor');
            expect(result.agentName).to.equal('cursor');
            expect(result.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.yellow' });
            expect(result.statusIconFile).to.equal('status-yellow.svg');
            expect(result.description).to.equal('herdr-collie');
            expect(result.displayLabel).to.equal('cursor [herdr-collie]');
            expect(result.tooltip).to.include('Agent: cursor');
            expect(result.tooltip).to.include('Workspace: herdr-collie');
            expect(result.tooltip).to.include('Path: /path/to/herdr-collie');
            expect(result.tooltip).to.include('Pane ID: w1:p1');
            expect(result.tooltip).to.include('Status: idle');
            expect(result.tooltip).to.not.include('Waiting for user confirmation');
        });

        it('formats agent with Git worktree and branch badge', () => {
            const agent: ParsedAgent = {
                id: 'wD:p1',
                name: 'agy',
                status: 'done',
                statusType: 'done',
                statusIcon: '⚪',
                isWorking: false,
                isBlocked: false,
                workspaceId: 'wD',
                workspaceLabel: 'electric-prophet',
                workspaceCwd: '/path/to/electric-prophet'
            };

            const worktrees: GitWorktreeInfo[] = [
                {
                    worktree: '/path/to/electric-prophet',
                    head: 'abc1234',
                    branch: 'main'
                }
            ];

            const result = formatAgentDisplay(agent, worktrees);
            expect(result.label).to.equal('⚪ agy');
            expect(result.description).to.equal('electric-prophet (main)');
            expect(result.displayLabel).to.equal('agy [electric-prophet (main)]');
            expect(result.tooltip).to.include('Branch: main');
            expect(result.tooltip).to.include('Status: done');
        });

        it('formats blocked agent with warning description and tooltip', () => {
            const agent: ParsedAgent = {
                id: 'w1:p2',
                name: 'claude',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                workspaceId: 'w1',
                workspaceLabel: 'herdr-collie'
            };

            const result = formatAgentDisplay(agent);
            expect(result.label).to.equal('🔴 claude');
            expect(result.statusIconFile).to.equal('status-red.svg');
            expect(result.description).to.equal('Input Needed • herdr-collie');
            expect(result.tooltip).to.include('Status: blocked');
            expect(result.tooltip).to.include('⚠️ Waiting for user confirmation');
        });

        it('localizes description when agent is blocked in non-English locale', () => {
            const agent: ParsedAgent = {
                id: 'w1:p1',
                name: 'claude',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                workspaceId: 'w1',
                workspaceLabel: 'herdr-collie'
            };

            l10n.config({
                contents: {
                    'Input Needed': '入力待ち'
                }
            });

            try {
                const result = formatAgentDisplay(agent);
                expect(result.description).to.equal('入力待ち • herdr-collie');
            } finally {
                l10n.config({ contents: {} });
            }
        });

        it('handles agent without resolved workspaceLabel gracefully using workspaceId', () => {
            const agent: ParsedAgent = {
                id: 'w9:p1',
                name: 'w9:p1',
                status: 'working',
                statusType: 'working',
                statusIcon: '🟢',
                isWorking: true,
                isBlocked: false,
                workspaceId: 'w9'
            };

            const result = formatAgentDisplay(agent);
            expect(result.label).to.equal('🟢 Agent');
            expect(result.statusIconFile).to.equal('status-green.svg');
            expect(result.description).to.equal('Workspace w9');
            expect(result.tooltip).to.include('Workspace: Workspace w9');
            expect(result.tooltip).to.include('Status: working');
        });

        it('handles agent without workspaceId or label', () => {
            const agent: ParsedAgent = {
                id: 'orphan-1',
                name: 'orphan-1',
                status: 'idle',
                statusType: 'idle',
                statusIcon: '🟡',
                isWorking: false,
                isBlocked: false
            };

            const result = formatAgentDisplay(agent);
            expect(result.label).to.equal('🟡 Agent');
            expect(result.statusIconFile).to.equal('status-yellow.svg');
            expect(result.description).to.equal('(orphan-1)');
            expect(result.tooltip).to.include('Workspace: Unknown');
        });

        it('formats blockedKind variants and prefers statusMessage over latestOutput', () => {
            const questionAgent: ParsedAgent = {
                id: 'w1:p1',
                name: 'claude',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                blockedKind: 'question',
                statusMessage: 'Which DB adapter should I use?',
                latestOutput: 'fallback output',
                workspaceId: 'w1',
                workspaceLabel: 'app'
            };
            const qRes = formatAgentDisplay(questionAgent);
            expect(qRes.description).to.equal('Question • app • Which DB adapter should I use?');

            const authAgent: ParsedAgent = {
                ...questionAgent,
                id: 'w1:p2',
                blockedKind: 'auth',
                statusMessage: undefined,
                latestOutput: undefined
            };
            expect(formatAgentDisplay(authAgent).description).to.equal('Auth Required • app');

            const permAgent: ParsedAgent = {
                ...questionAgent,
                id: 'w1:p3',
                blockedKind: 'permission',
                statusMessage: undefined,
                latestOutput: undefined
            };
            expect(formatAgentDisplay(permAgent).description).to.equal('Permission Needed • app');
        });

        it('formats working progress including 0% and 65%', () => {
            const workingAgent: ParsedAgent = {
                id: 'w1:p1',
                name: 'claude',
                status: 'working',
                statusType: 'working',
                statusIcon: '🟢',
                isWorking: true,
                isBlocked: false,
                progress: 65,
                statusMessage: 'Running unit tests',
                workspaceId: 'w1',
                workspaceLabel: 'app'
            };
            const res65 = formatAgentDisplay(workingAgent);
            expect(res65.description).to.equal('Working 65% • app • Running unit tests');

            const res0 = formatAgentDisplay({ ...workingAgent, progress: 0, statusMessage: undefined });
            expect(res0.description).to.equal('Working 0% • app');

            const resNaN = formatAgentDisplay({ ...workingAgent, progress: Number.NaN, statusMessage: undefined });
            expect(resNaN.description).to.equal('app');

            const resInf = formatAgentDisplay({ ...workingAgent, progress: Number.POSITIVE_INFINITY, statusMessage: undefined });
            expect(resInf.description).to.equal('app');
        });

        it('formats unread done, unread error, active error, and acknowledged error states', () => {
            const unreadDone: ParsedAgent = {
                id: 'w1:p1',
                name: 'claude',
                status: 'done',
                statusType: 'done',
                statusIcon: '⚪',
                isWorking: false,
                isBlocked: false,
                unacknowledged: true,
                unacknowledgedReason: 'done',
                workspaceId: 'w1',
                workspaceLabel: 'app'
            };
            const doneRes = formatAgentDisplay(unreadDone);
            expect(doneRes.statusIconFile).to.equal('status-blue.svg');
            expect(doneRes.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.blue' });
            expect(doneRes.description).to.equal('Done (unread) • app');

            const unreadErrorOnIdle: ParsedAgent = {
                id: 'w1:p2',
                name: 'codex',
                status: 'idle',
                statusType: 'idle',
                statusIcon: '🟡',
                isWorking: false,
                isBlocked: false,
                unacknowledged: true,
                unacknowledgedReason: 'error',
                workspaceId: 'w1',
                workspaceLabel: 'app'
            };
            const unreadErrRes = formatAgentDisplay(unreadErrorOnIdle);
            expect(unreadErrRes.statusIconFile).to.equal('status-red.svg');
            expect(unreadErrRes.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
            expect(unreadErrRes.description).to.equal('Error (unread) • app');

            const rawError: ParsedAgent = {
                id: 'w1:p3',
                name: 'codex',
                status: 'error',
                statusType: 'error',
                statusIcon: '❌',
                isWorking: false,
                isBlocked: false,
                isError: true,
                workspaceId: 'w1',
                workspaceLabel: 'app'
            };
            const rawErrRes = formatAgentDisplay(rawError);
            expect(rawErrRes.statusIconFile).to.equal('status-red.svg');
            expect(rawErrRes.description).to.equal('Error • app');

            const ackedError: ParsedAgent = {
                ...rawError,
                id: 'w1:p4',
                unacknowledged: false,
                errorAcknowledged: true
            };
            const ackErrRes = formatAgentDisplay(ackedError);
            expect(ackErrRes.statusIconFile).to.equal('status-gray.svg');
            expect(ackErrRes.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.gray' });
            expect(ackErrRes.description).to.equal('Error (ack) • app');
        });
    });

    describe('formatWorkspaceDisplay', () => {
        it('formats standard workspace with path and idle status', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-1',
                label: 'main-app',
                cwd: '/path/to/main-app',
                focused: false
            };

            const result = formatWorkspaceDisplay(ws);
            expect(result.label).to.equal('main-app');
            expect(result.isFocused).to.be.false;
            expect(result.isWorktree).to.be.false;
            expect(result.iconId).to.equal('window');
            expect(result.statusIconFile).to.equal('status-none.svg');
            expect(result.description).to.equal('/path/to/main-app');
            expect(result.tooltip).to.include('Workspace: main-app');
            expect(result.tooltip).to.include('Path: /path/to/main-app');
            expect(result.tooltip).to.include('Workspace ID: ws-1');
            expect(result.tooltip).to.include('Active Agents: (None)');
        });

        it('formats focused workspace with clean window icon and concise description', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-2',
                label: 'api-service',
                cwd: '/path/to/api',
                focused: true
            };

            const result = formatWorkspaceDisplay(ws);
            expect(result.label).to.equal('api-service');
            expect(result.isFocused).to.be.true;
            expect(result.iconId).to.equal('window');
            expect(result.description).to.not.include('[Active in Herdr]');
            expect(result.tooltip).to.include('(Active in Herdr)');
        });

        it('formats Git worktree workspace with git-branch icon and (branch) description', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-wt',
                label: 'feat-auth',
                cwd: '/path/to/feat-auth',
                focused: true
            };

            const worktrees: GitWorktreeInfo[] = [
                {
                    worktree: '/path/to/feat-auth',
                    head: 'c1d2e3f',
                    branch: 'feat/auth'
                }
            ];

            const result = formatWorkspaceDisplay(ws, worktrees);
            expect(result.label).to.equal('feat-auth');
            expect(result.isWorktree).to.be.true;
            expect(result.branchName).to.equal('feat/auth');
            expect(result.iconId).to.equal('git-branch');
            expect(result.description).to.equal('(feat/auth)');
            expect(result.tooltip).to.include('Branch: feat/auth (Git Worktree)');
            expect(result.tooltip).to.include('(Active in Herdr)');
        });

        it('does not classify main repository root as worktree workspace', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-main',
                label: 'rich-markdown-diff',
                cwd: '/path/to/main-repo',
                focused: false
            };

            const worktrees: GitWorktreeInfo[] = [
                {
                    worktree: '/path/to/main-repo',
                    head: '580a5af',
                    branch: 'release/v1.6.0',
                    isMain: true
                },
                {
                    worktree: '/path/to/main-repo.worktrees/feature',
                    head: 'e1367f3',
                    branch: 'feature',
                    isMain: false
                }
            ];

            const result = formatWorkspaceDisplay(ws, worktrees);
            expect(result.label).to.equal('rich-markdown-diff');
            expect(result.isWorktree).to.be.false;
            expect(result.branchName).to.equal('release/v1.6.0');
            expect(result.iconId).to.equal('window');
            expect(result.tooltip).to.include('Branch: release/v1.6.0');
            expect(result.tooltip).to.not.include('(Git Worktree)');
        });

        it('matches current VS Code window folder and assigns folder-active icon', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-local',
                label: 'my-project',
                cwd: '/path/to/current-project',
                focused: false
            };

            const result = formatWorkspaceDisplay(ws, [], [], '/path/to/current-project');
            expect(result.isCurrentWindow).to.be.true;
            expect(result.iconId).to.equal('folder-active');
            expect(result.description).to.not.include('[Current Window]');
            expect(result.tooltip).to.include('VS Code Window: Matches current open folder');
        });

        it('does not falsely match sibling worktree directories with shared prefix as current VS Code window', () => {
            const siblingWs: ParsedWorkspace = {
                id: 'ws-sibling',
                label: 'current-project-feat-auth',
                cwd: '/path/to/current-project-feat-auth',
                focused: false
            };

            const worktrees: GitWorktreeInfo[] = [
                {
                    worktree: '/path/to/current-project',
                    head: '1111111',
                    branch: 'main',
                    isMain: true
                },
                {
                    worktree: '/path/to/current-project-feat-auth',
                    head: '2222222',
                    branch: 'feat/auth',
                    isMain: false
                }
            ];

            const result = formatWorkspaceDisplay(siblingWs, worktrees, [], '/path/to/current-project');
            expect(result.isWorktree).to.be.true;
            expect(result.isCurrentWindow).to.be.false;
            expect(result.iconId).to.equal('git-branch');
            expect(result.tooltip).to.not.include('VS Code Window: Matches current open folder');
            expect(isSameOrSubPath('/path/to/current-project/.worktrees/feat-auth', '/path/to/current-project')).to.be.true;
            expect(isSameOrSubPath('/path/to/current-project-feat-auth', '/path/to/current-project')).to.be.false;
        });

        it('matches worktree branch in formatAgentDisplay even with trailing slash path differences', () => {
            const agent: ParsedAgent = {
                id: 'w2:p1',
                name: 'claude',
                status: 'idle',
                statusType: 'idle',
                statusIcon: '🟡',
                isWorking: false,
                isBlocked: false,
                workspaceId: 'w2',
                workspaceLabel: 'feat-auth',
                workspaceCwd: '/path/to/repo-feat-auth/'
            };
            const worktrees: GitWorktreeInfo[] = [
                { worktree: '/path/to/repo-feat-auth', head: 'abc', branch: 'feat/auth', isMain: false }
            ];

            const result = formatAgentDisplay(agent, worktrees);
            expect(result.branchName).to.equal('feat/auth');
            expect(result.description).to.equal('feat-auth (feat/auth)');
        });

        it('includes associated active agents in description and tooltip without text truncation', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-agents',
                label: 'swarm-hub',
                cwd: '/path/to/hub',
                focused: true
            };

            const agents: ParsedAgent[] = [
                {
                    id: 'pane-1',
                    name: 'claude',
                    status: 'running',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'ws-agents'
                },
                {
                    id: 'pane-2',
                    name: 'helper',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    workspaceId: 'ws-agents'
                }
            ];

            const result = formatWorkspaceDisplay(ws, [], agents);
            expect(result.matchedAgents).to.have.lengthOf(2);
            expect(result.label).to.equal('swarm-hub');
            expect(result.displayLabel).to.equal('swarm-hub');
            expect(result.statusIcon).to.equal('🔴');
            expect(result.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
            expect(result.statusIconFile).to.equal('status-red.svg');
            expect(result.agentBadges).to.equal('claude 🟢, helper 🔴');
            expect(result.description).to.equal('[claude 🟢, helper 🔴]');
            expect(result.tooltip).to.include('Active Agents (2):');
            expect(result.tooltip).to.include('- 🟢 claude (running)');
            expect(result.tooltip).to.include('- 🔴 helper (blocked)');
        });

        it('aggregates agent badges by status count prioritizing urgency when 3 or more agents exist', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-swarm',
                label: 'swarm-hub',
                cwd: '/path/to/hub',
                focused: false
            };

            const agents: ParsedAgent[] = [
                {
                    id: 'pane-1',
                    name: 'claude',
                    status: 'running',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'ws-swarm'
                },
                {
                    id: 'pane-2',
                    name: 'cursor',
                    status: 'running',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'ws-swarm'
                },
                {
                    id: 'pane-3',
                    name: 'helper',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    workspaceId: 'ws-swarm'
                },
                {
                    id: 'pane-4',
                    name: 'monitor',
                    status: 'idle',
                    statusType: 'idle',
                    statusIcon: '🟡',
                    isWorking: false,
                    isBlocked: false,
                    workspaceId: 'ws-swarm'
                }
            ];

            const result = formatWorkspaceDisplay(ws, [], agents);
            expect(result.matchedAgents).to.have.lengthOf(4);
            expect(result.label).to.equal('swarm-hub');
            expect(result.displayLabel).to.equal('swarm-hub');
            expect(result.statusIcon).to.equal('🔴');
            expect(result.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
            expect(result.statusIconFile).to.equal('status-red.svg');
            expect(result.agentBadges).to.equal('🔴 1, 🟡 1, 🟢 2');
            expect(result.description).to.equal('[🔴 1, 🟡 1, 🟢 2]');
            expect(result.tooltip).to.include('Active Agents (4):');
        });

        it('sets yellow statusThemeIcon when idle/waiting agent is present and no agent is blocked', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-idle',
                label: 'idle-project',
                cwd: '/path/to/idle',
                focused: false
            };

            const agents: ParsedAgent[] = [
                {
                    id: 'pane-1',
                    name: 'claude',
                    status: 'running',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'ws-idle'
                },
                {
                    id: 'pane-2',
                    name: 'cursor',
                    status: 'idle',
                    statusType: 'idle',
                    statusIcon: '🟡',
                    isWorking: false,
                    isBlocked: false,
                    workspaceId: 'ws-idle'
                }
            ];

            const result = formatWorkspaceDisplay(ws, [], agents);
            expect(result.label).to.equal('idle-project');
            expect(result.displayLabel).to.equal('idle-project');
            expect(result.statusIcon).to.equal('🟡');
            expect(result.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.yellow' });
            expect(result.statusIconFile).to.equal('status-yellow.svg');
        });

        it('sets green statusThemeIcon when only working agents are present', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-working',
                label: 'working-project',
                cwd: '/path/to/working',
                focused: false
            };

            const agents: ParsedAgent[] = [
                {
                    id: 'pane-1',
                    name: 'claude',
                    status: 'running',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'ws-working'
                }
            ];

            const result = formatWorkspaceDisplay(ws, [], agents);
            expect(result.label).to.equal('working-project');
            expect(result.displayLabel).to.equal('working-project');
            expect(result.statusIcon).to.equal('🟢');
            expect(result.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.green' });
            expect(result.statusIconFile).to.equal('status-green.svg');
        });

        it('sets circle-outline statusThemeIcon when no agents exist', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-empty',
                label: 'empty-project',
                cwd: '/path/to/empty',
                focused: false
            };

            const result = formatWorkspaceDisplay(ws);
            expect(result.label).to.equal('empty-project');
            expect(result.statusIcon).to.be.undefined;
            expect(result.statusThemeIcon).to.deep.equal({ id: 'circle-outline', color: 'disabledForeground' });
            expect(result.statusIconFile).to.equal('status-none.svg');
        });

        it('uses effective badge icons for error, unread done, and acknowledged error in workspace rollup and badges', () => {
            const ws: ParsedWorkspace = {
                id: 'ws-attn',
                label: 'attn-project',
                cwd: '/path/to/attn',
                focused: false
            };

            const agents: ParsedAgent[] = [
                {
                    id: 'p1',
                    name: 'a1',
                    status: 'done',
                    statusType: 'done',
                    statusIcon: '⚪',
                    isWorking: false,
                    isBlocked: false,
                    unacknowledged: true,
                    unacknowledgedReason: 'done',
                    workspaceId: 'ws-attn'
                },
                {
                    id: 'p2',
                    name: 'a2',
                    status: 'error',
                    statusType: 'error',
                    statusIcon: '❌',
                    isWorking: false,
                    isBlocked: false,
                    errorAcknowledged: true,
                    workspaceId: 'ws-attn'
                },
                {
                    id: 'p3',
                    name: 'a3',
                    status: 'idle',
                    statusType: 'idle',
                    statusIcon: '🟡',
                    isWorking: false,
                    isBlocked: false,
                    unacknowledged: true,
                    unacknowledgedReason: 'error',
                    workspaceId: 'ws-attn'
                }
            ];

            const result = formatWorkspaceDisplay(ws, [], agents);
            expect(result.statusIcon).to.equal('❌');
            expect(result.statusIconFile).to.equal('status-red.svg');
            expect(result.agentBadges).to.equal('❌ 1, ✅ 1, ⚪ 1');

            const unreadDoneOnly = formatWorkspaceDisplay(ws, [], [agents[0]]);
            expect(unreadDoneOnly.statusIcon).to.equal('✅');
            expect(unreadDoneOnly.statusIconFile).to.equal('status-blue.svg');
            expect(unreadDoneOnly.statusThemeIcon).to.deep.equal({ id: 'circle-filled', color: 'charts.blue' });
            expect(unreadDoneOnly.agentBadges).to.equal('a1 ✅');
        });
    });

    describe('getAggregateStatusIcon', () => {
        it('returns undefined for empty agent list', () => {
            expect(getAggregateStatusIcon([])).to.be.undefined;
        });

        it('prioritizes 🔴 Blocked over all other states', () => {
            const agents = [
                { statusIcon: '🟢' },
                { statusIcon: '🔴' },
                { statusIcon: '❌', statusType: 'error' },
                { statusIcon: '⚪', statusType: 'done', unacknowledgedReason: 'done' },
                { statusIcon: '🟡' },
                { statusIcon: '⚪' }
            ] as ParsedAgent[];
            expect(getAggregateStatusIcon(agents)).to.equal('🔴');
        });

        it('prioritizes ❌ Error over ✅ Unread Done, 🟡 Idle, 🟢 Working, and ⚪ Done', () => {
            const agents = [
                { statusIcon: '⚪', statusType: 'done', unacknowledgedReason: 'done' },
                { statusIcon: '🟡', statusType: 'idle', unacknowledgedReason: 'error' },
                { statusIcon: '🟢' }
            ] as ParsedAgent[];
            expect(getAggregateStatusIcon(agents)).to.equal('❌');
        });

        it('prioritizes ✅ Unread Done over 🟡 Idle, 🟢 Working, and ⚪ Done', () => {
            const agents = [
                { statusIcon: '🟡' },
                { statusIcon: '⚪', statusType: 'done', unacknowledgedReason: 'done' },
                { statusIcon: '🟢' }
            ] as ParsedAgent[];
            expect(getAggregateStatusIcon(agents)).to.equal('✅');
        });

        it('treats errorAcknowledged as ⚪ rather than ❌', () => {
            const agents = [
                { statusIcon: '❌', statusType: 'error', errorAcknowledged: true }
            ] as ParsedAgent[];
            expect(getAggregateStatusIcon(agents)).to.equal('⚪');
        });

        it('prioritizes 🟡 Idle/Waiting over 🟢 Working and ⚪ Done', () => {
            const agents = [
                { statusIcon: '🟢' },
                { statusIcon: '🟡' },
                { statusIcon: '⚪' }
            ] as ParsedAgent[];
            expect(getAggregateStatusIcon(agents)).to.equal('🟡');
        });

        it('prioritizes 🟢 Working over ⚪ Done', () => {
            const agents = [
                { statusIcon: '⚪' },
                { statusIcon: '🟢' }
            ] as ParsedAgent[];
            expect(getAggregateStatusIcon(agents)).to.equal('🟢');
        });

        it('returns ⚪ when only done/other agents exist', () => {
            const agents = [
                { statusIcon: '⚪' }
            ] as ParsedAgent[];
            expect(getAggregateStatusIcon(agents)).to.equal('⚪');
        });
    });

    describe('getWorkspaceStatusThemeIcon', () => {
        it('maps 🔴 to charts.red circle-filled', () => {
            expect(getWorkspaceStatusThemeIcon('🔴')).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
        });

        it('maps ❌ to charts.red circle-filled', () => {
            expect(getWorkspaceStatusThemeIcon('❌')).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
        });

        it('maps ✅ to charts.blue circle-filled', () => {
            expect(getWorkspaceStatusThemeIcon('✅')).to.deep.equal({ id: 'circle-filled', color: 'charts.blue' });
        });

        it('maps 🟡 to charts.yellow circle-filled', () => {
            expect(getWorkspaceStatusThemeIcon('🟡')).to.deep.equal({ id: 'circle-filled', color: 'charts.yellow' });
        });

        it('maps 🟢 to charts.green circle-filled', () => {
            expect(getWorkspaceStatusThemeIcon('🟢')).to.deep.equal({ id: 'circle-filled', color: 'charts.green' });
        });

        it('maps ⚪ to charts.gray circle-filled', () => {
            expect(getWorkspaceStatusThemeIcon('⚪')).to.deep.equal({ id: 'circle-filled', color: 'charts.gray' });
        });

        it('maps undefined (no agents) to disabledForeground circle-outline', () => {
            expect(getWorkspaceStatusThemeIcon(undefined)).to.deep.equal({ id: 'circle-outline', color: 'disabledForeground' });
        });
    });

    describe('getAgentStatusThemeIcon', () => {
        it('prioritizes blocked flag to charts.red circle-filled', () => {
            expect(getAgentStatusThemeIcon('🟢', true)).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
        });

        it('maps 🔴 to charts.red circle-filled', () => {
            expect(getAgentStatusThemeIcon('🔴', false)).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
        });

        it('maps 🟡 to charts.yellow circle-filled', () => {
            expect(getAgentStatusThemeIcon('🟡', false)).to.deep.equal({ id: 'circle-filled', color: 'charts.yellow' });
        });

        it('maps 🟢 to charts.green circle-filled', () => {
            expect(getAgentStatusThemeIcon('🟢', false)).to.deep.equal({ id: 'circle-filled', color: 'charts.green' });
        });

        it('maps ⚪ to charts.gray circle-filled', () => {
            expect(getAgentStatusThemeIcon('⚪', false)).to.deep.equal({ id: 'circle-filled', color: 'charts.gray' });
        });

        it('maps undefined to disabledForeground circle-outline', () => {
            expect(getAgentStatusThemeIcon(undefined, false)).to.deep.equal({ id: 'circle-outline', color: 'disabledForeground' });
        });

        it('handles optional agentMeta for unread done, unread error, and acknowledged error', () => {
            expect(getAgentStatusThemeIcon('⚪', false, { statusType: 'done', unacknowledgedReason: 'done' })).to.deep.equal({ id: 'circle-filled', color: 'charts.blue' });
            expect(getAgentStatusThemeIcon('🟡', false, { statusType: 'idle', unacknowledgedReason: 'error' })).to.deep.equal({ id: 'circle-filled', color: 'charts.red' });
            expect(getAgentStatusThemeIcon('❌', false, { statusType: 'error', errorAcknowledged: true })).to.deep.equal({ id: 'circle-filled', color: 'charts.gray' });
        });
    });

    describe('getWorkspaceStatusIconFile', () => {
        it('maps 🔴 to status-red.svg', () => {
            expect(getWorkspaceStatusIconFile('🔴')).to.equal('status-red.svg');
        });

        it('maps ❌ to status-red.svg', () => {
            expect(getWorkspaceStatusIconFile('❌')).to.equal('status-red.svg');
        });

        it('maps ✅ to status-blue.svg', () => {
            expect(getWorkspaceStatusIconFile('✅')).to.equal('status-blue.svg');
        });

        it('maps 🟡 to status-yellow.svg', () => {
            expect(getWorkspaceStatusIconFile('🟡')).to.equal('status-yellow.svg');
        });

        it('maps 🟢 to status-green.svg', () => {
            expect(getWorkspaceStatusIconFile('🟢')).to.equal('status-green.svg');
        });

        it('maps ⚪ to status-gray.svg', () => {
            expect(getWorkspaceStatusIconFile('⚪')).to.equal('status-gray.svg');
        });

        it('maps undefined (no agents) to status-none.svg', () => {
            expect(getWorkspaceStatusIconFile(undefined)).to.equal('status-none.svg');
        });
    });

    describe('getAgentStatusIconFile', () => {
        it('prioritizes blocked flag to status-red.svg', () => {
            expect(getAgentStatusIconFile('🟢', true)).to.equal('status-red.svg');
        });

        it('maps 🔴 to status-red.svg', () => {
            expect(getAgentStatusIconFile('🔴', false)).to.equal('status-red.svg');
        });

        it('maps 🟡 to status-yellow.svg', () => {
            expect(getAgentStatusIconFile('🟡', false)).to.equal('status-yellow.svg');
        });

        it('maps 🟢 to status-green.svg', () => {
            expect(getAgentStatusIconFile('🟢', false)).to.equal('status-green.svg');
        });

        it('maps ⚪ to status-gray.svg', () => {
            expect(getAgentStatusIconFile('⚪', false)).to.equal('status-gray.svg');
        });

        it('maps undefined to status-none.svg', () => {
            expect(getAgentStatusIconFile(undefined, false)).to.equal('status-none.svg');
        });

        it('handles optional agentMeta for unread done, unread error, and acknowledged error', () => {
            expect(getAgentStatusIconFile('⚪', false, { statusType: 'done', unacknowledgedReason: 'done' })).to.equal('status-blue.svg');
            expect(getAgentStatusIconFile('🟡', false, { statusType: 'idle', unacknowledgedReason: 'error' })).to.equal('status-red.svg');
            expect(getAgentStatusIconFile('❌', false, { statusType: 'error', errorAcknowledged: true })).to.equal('status-gray.svg');
        });
    });

    describe('sortAgents', () => {
        const sampleAgents: ParsedAgent[] = [
            {
                id: 'w2:p1',
                name: 'done-agent',
                status: 'done',
                statusType: 'done',
                statusIcon: '⚪',
                isWorking: false,
                isBlocked: false,
                workspaceId: 'w2',
                workspaceLabel: 'repo-b'
            },
            {
                id: 'w1:p1',
                name: 'idle-agent',
                status: 'idle',
                statusType: 'idle',
                statusIcon: '🟡',
                isWorking: false,
                isBlocked: false,
                workspaceId: 'w1',
                workspaceLabel: 'repo-a'
            },
            {
                id: 'w3:p1',
                name: 'blocked-agent',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                workspaceId: 'w3',
                workspaceLabel: 'repo-c'
            },
            {
                id: 'w1:p2',
                name: 'working-agent',
                status: 'working',
                statusType: 'working',
                statusIcon: '🟢',
                isWorking: true,
                isBlocked: false,
                workspaceId: 'w1',
                workspaceLabel: 'repo-a'
            }
        ];

        it('sorts agents in "grouped" mode by workspace label then pane id', () => {
            const result = sortAgents(sampleAgents, 'grouped');
            // repo-a (w1:p1, w1:p2) -> repo-b (w2:p1) -> repo-c (w3:p1)
            expect(result.map(a => a.id)).to.deep.equal(['w1:p1', 'w1:p2', 'w2:p1', 'w3:p1']);
        });

        it('sorts agents in "priority" mode by urgency (blocked -> working -> idle -> done)', () => {
            const result = sortAgents(sampleAgents, 'priority');
            // blocked (w3:p1) -> working (w1:p2) -> idle (w1:p1) -> done (w2:p1)
            expect(result.map(a => a.id)).to.deep.equal(['w3:p1', 'w1:p2', 'w1:p1', 'w2:p1']);
        });

        it('sorts agents in "priority" mode across all 7 attention buckets', () => {
            const allBuckets: ParsedAgent[] = [
                {
                    id: 'b6-unknown',
                    name: 'unknown',
                    status: 'unknown',
                    statusType: 'unknown',
                    statusIcon: '⚪',
                    isWorking: false,
                    isBlocked: false,
                    workspaceLabel: 'a'
                },
                {
                    id: 'b5-acked-error',
                    name: 'acked-err',
                    status: 'error',
                    statusType: 'error',
                    statusIcon: '❌',
                    isWorking: false,
                    isBlocked: false,
                    errorAcknowledged: true,
                    workspaceLabel: 'a'
                },
                {
                    id: 'b5-acked-done',
                    name: 'acked-done',
                    status: 'done',
                    statusType: 'done',
                    statusIcon: '⚪',
                    isWorking: false,
                    isBlocked: false,
                    workspaceLabel: 'b'
                },
                {
                    id: 'b4-idle',
                    name: 'idle',
                    status: 'idle',
                    statusType: 'idle',
                    statusIcon: '🟡',
                    isWorking: false,
                    isBlocked: false,
                    workspaceLabel: 'a'
                },
                {
                    id: 'b3-working',
                    name: 'working',
                    status: 'working',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceLabel: 'a'
                },
                {
                    id: 'b2-unread-done',
                    name: 'unread-done',
                    status: 'done',
                    statusType: 'done',
                    statusIcon: '⚪',
                    isWorking: false,
                    isBlocked: false,
                    unacknowledged: true,
                    unacknowledgedReason: 'done',
                    workspaceLabel: 'a'
                },
                {
                    id: 'b1-unread-error-idle',
                    name: 'unread-err',
                    status: 'idle',
                    statusType: 'idle',
                    statusIcon: '🟡',
                    isWorking: false,
                    isBlocked: false,
                    unacknowledged: true,
                    unacknowledgedReason: 'error',
                    workspaceLabel: 'b'
                },
                {
                    id: 'b1-active-error',
                    name: 'active-err',
                    status: 'error',
                    statusType: 'error',
                    statusIcon: '❌',
                    isWorking: false,
                    isBlocked: false,
                    workspaceLabel: 'a'
                },
                {
                    id: 'b0-blocked',
                    name: 'blocked',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    workspaceLabel: 'a'
                }
            ];

            const result = sortAgents(allBuckets, 'priority');
            expect(result.map(a => a.id)).to.deep.equal([
                'b0-blocked',
                'b1-active-error',
                'b1-unread-error-idle',
                'b2-unread-done',
                'b3-working',
                'b4-idle',
                'b5-acked-error',
                'b5-acked-done',
                'b6-unknown'
            ]);
        });

        it('preserves non-mutating copy of input array', () => {
            const copy = [...sampleAgents];
            sortAgents(sampleAgents, 'priority');
            expect(sampleAgents.map(a => a.id)).to.deep.equal(copy.map(a => a.id));
        });
    });

    describe('formatCodeFence (Prompt Injection & Breakout Prevention)', () => {
        it('uses standard 3 backticks when content does not contain backticks', () => {
            const result = formatCodeFence('const a = 1;', 'ts');
            expect(result).to.equal('```ts\nconst a = 1;\n```');
        });

        it('expands to 4 backticks when content contains 3 backticks', () => {
            const maliciousCode = '```\nconsole.log("breakout");\n```';
            const result = formatCodeFence(maliciousCode, 'javascript');
            expect(result.startsWith('````javascript\n')).to.be.true;
            expect(result.endsWith('\n````')).to.be.true;
            expect(result).to.equal('````javascript\n```\nconsole.log("breakout");\n```\n````');
        });

        it('expands to 6 backticks when content contains 5 consecutive backticks', () => {
            const nestedFences = '`````markdown\ninner code\n`````';
            const result = formatCodeFence(nestedFences);
            expect(result.startsWith('``````\n')).to.be.true;
            expect(result.endsWith('\n``````')).to.be.true;
        });

        it('handles formatSelectionContext with backtick breakout attempts', () => {
            const breakoutSnippet = 'const x = "```";\nconsole.log(x);';
            const result = formatSelectionContext('src/inject.ts', 1, 2, 'typescript', breakoutSnippet);
            expect(result.startsWith('`src/inject.ts` (Lines 1-2):\n````typescript\n')).to.be.true;
            expect(result.endsWith('\n````')).to.be.true;
        });
    });

    describe('formatDurationCompact & Time-in-State / Latest Output in formatAgentDisplay', () => {
        it('formats elapsed durations into compact strings', () => {
            expect(formatDurationCompact(0)).to.equal('0s');
            expect(formatDurationCompact(45000)).to.equal('45s');
            expect(formatDurationCompact(120000)).to.equal('2m');
            expect(formatDurationCompact(125000)).to.equal('2m 5s');
            expect(formatDurationCompact(3600000)).to.equal('1h');
            expect(formatDurationCompact(4500000)).to.equal('1h 15m');
        });

        it('includes time-in-state and latestOutput in formatAgentDisplay when present', () => {
            const nowMs = 1_700_000_000_000;
            const blockedAgent: ParsedAgent = {
                id: 'w1:p1',
                name: 'claude',
                status: 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                workspaceId: 'w1',
                workspaceLabel: 'auth-wt',
                statusChangedAt: nowMs - 45_000,
                latestOutput: 'Run migration script? (y/n)'
            };

            const display = formatAgentDisplay(blockedAgent, [], nowMs);
            expect(display.durationText).to.equal('45s');
            expect(display.description).to.include('Input Needed (45s)');
            expect(display.description).to.include('Run migration script? (y/n)');
            expect(display.tooltip).to.include('Status: blocked (45s)');
            expect(display.tooltip).to.include('Latest Output: Run migration script? (y/n)');
        });
    });

    describe('findMatchingWorkspaceForCwd', () => {
        it('matches a renamed workspace by normalized cwd instead of duplicating on restart', () => {
            const workspaces: ParsedWorkspace[] = [
                {
                    id: 'ws-1',
                    label: 'Backend API (Renamed)',
                    cwd: '/tmp/repos/my-project/',
                    focused: false
                }
            ];

            const matched = findMatchingWorkspaceForCwd(workspaces, '/tmp/repos/my-project', 'my-project');
            expect(matched?.id).to.equal('ws-1');
        });

        it('does not collide with another directory that shares the same folder basename', () => {
            const workspaces: ParsedWorkspace[] = [
                {
                    id: 'ws-a',
                    label: 'app',
                    cwd: '/tmp/org-a/app',
                    focused: true
                }
            ];

            const matched = findMatchingWorkspaceForCwd(workspaces, '/tmp/org-b/app', 'app');
            expect(matched).to.be.undefined;
        });

        it('falls back to id or label match when existing workspace cwd is empty', () => {
            const workspaces: ParsedWorkspace[] = [
                {
                    id: 'ws-empty',
                    label: 'my-project',
                    cwd: '',
                    focused: false
                }
            ];

            const matched = findMatchingWorkspaceForCwd(workspaces, '/tmp/repos/my-project', 'my-project');
            expect(matched?.id).to.equal('ws-empty');
        });
    });

    describe('GitHub Issue & Failing PR Checks Prompt Formatters', () => {
        it('formatGitHubIssueTaskPrompt formats issue metadata, escapes embedded code fences, and includes additional instructions', () => {
            const prompt = formatGitHubIssueTaskPrompt(
                {
                    number: 42,
                    title: 'Fix OAuth token refresh',
                    url: 'https://github.com/org/repo/issues/42',
                    labels: ['bug', 'auth'],
                    body: 'Repro:\n```ts\nrefreshToken()\n```\nFails on 401.'
                },
                'Keep backward compatibility'
            );

            expect(prompt).to.include('## 🎯 GitHub Issue #42: Fix OAuth token refresh');
            expect(prompt).to.include('https://github.com/org/repo/issues/42');
            expect(prompt).to.include('bug, auth');
            expect(prompt).to.include('````markdown');
            expect(prompt).to.include('Keep backward compatibility');
        });

        it('formatFailingPrChecksPrompt escapes code fences and preserves tail of long CI logs', () => {
            const longPrefix = 'ok line\n'.repeat(1000);
            const tailError = 'FAIL src/auth.test.ts\n```text\nExpected 200 got 401\n```';
            const prompt = formatFailingPrChecksPrompt(
                'fix/oauth',
                [
                    {
                        name: 'unit-tests',
                        state: 'FAILURE',
                        description: 'Vitest suite failed',
                        link: 'https://github.com/org/repo/actions/runs/987654/job/1'
                    }
                ],
                longPrefix + tailError
            );

            expect(prompt).to.include('## 🔴 Failing PR Checks (`fix/oauth`)');
            expect(prompt).to.include('**unit-tests** [FAILURE]');
            expect(prompt).to.include('[earlier logs truncated]');
            expect(prompt).to.include('Expected 200 got 401');
            expect(prompt).to.include('````text');
        });

        it('sanitizes inline markdown fields and strips ANSI sequences from CI logs', () => {
            const issuePrompt = formatGitHubIssueTaskPrompt({
                number: 77,
                title: 'Fix\n### Injected Header `cmd`',
                url: 'https://github.com/org/repo/issues/77\n## Evil',
                labels: ['bug\n`evil`', 'security'],
                body: 'Line 1\x03\n\x1b[31mRed Alert\x1b[0m\x1b]0;title\x07'
            }, 'Extra \x03\x1b[32mgreen\x1b[0m note');
            expect(issuePrompt).to.include("## 🎯 GitHub Issue #77: Fix ### Injected Header 'cmd'");
            expect(issuePrompt).to.include('- URL: https://github.com/org/repo/issues/77 ## Evil');
            expect(issuePrompt).to.include("- Labels: bug 'evil', security");
            expect(issuePrompt).to.include('Line 1\nRed Alert');
            expect(issuePrompt).to.include('Extra green note');
            expect(issuePrompt).to.not.include('\x03');
            expect(issuePrompt).to.not.include('\x1b');

            const prPrompt = formatFailingPrChecksPrompt(
                'fix/`inject`\nbranch',
                [{ name: 'test\n### bad `x`', state: 'FAILURE\n', link: 'https://ci.example/1\n##' }],
                '\x1b[31mError:\x1b[0m test failed\x1b]0;title\x07'
            );
            expect(prPrompt).to.include("## 🔴 Failing PR Checks (`fix/'inject' branch`)");
            expect(prPrompt).to.include("- **test ### bad 'x'** [FAILURE] (https://ci.example/1 ##)");
            expect(prPrompt).to.include('Error: test failed');
            expect(prPrompt).to.not.include('\x1b');
        });

        it('findAgentForWorktree uses longest-prefix matching so nested .worktrees agents are not stolen by main repo', () => {
            const { findAgentForWorktree } = require('../../formatters');
            const repoRoot = '/repo';
            const wtSub = '/repo/.worktrees/feat-nested';
            const agents = [
                { id: 'w2:p1', name: 'nested-agent', cwd: '/repo/.worktrees/feat-nested/packages/app' }
            ];

            expect(findAgentForWorktree(repoRoot, [repoRoot, wtSub], agents)).to.be.undefined;
            expect(findAgentForWorktree(wtSub, [repoRoot, wtSub], agents)?.id).to.equal('w2:p1');
        });
    });

    describe('stripTerminalControlSequences (ReDoS & Control Sequence Safety)', () => {
        it('strips DCS, SOS, PM, APC, OSC, CSI, and C0 control sequences while preserving readable text', () => {
            const input = 'A\x1bP1$rpayload\x1b\\B\x1bXsos\x1b\\C\x1b^pm\x1b\\D\x1b_apc\x1b\\E\x1b[31mRed\x1b[0m\x1b]0;title\x07F\x03';
            expect(stripTerminalControlSequences(input)).to.equal('ABCDE' + 'RedF');
        });

        it('handles repeated unclosed DCS sequences in linear time without ReDoS', () => {
            const adversarial = '\x1bP'.repeat(50000) + 'safe-tail';
            const start = Date.now();
            const result = stripTerminalControlSequences(adversarial);
            const elapsedMs = Date.now() - start;
            expect(elapsedMs).to.be.lessThan(500);
            expect(result).to.include('safe-tail');
            expect(result).to.not.include('\x1b');
        });

        it('bounds oversized GitHub issue bodies and CI logs before stripping control sequences', () => {
            const hugeAdversarialBody = 'start ' + '\x1bP'.repeat(100000) + ' end';
            const start = Date.now();
            const issuePrompt = formatGitHubIssueTaskPrompt({
                number: 99,
                title: 'ReDoS test',
                body: hugeAdversarialBody
            });
            const prPrompt = formatFailingPrChecksPrompt(
                'fix/redos',
                [{ name: 'ci', state: 'FAILURE' }],
                hugeAdversarialBody
            );
            const elapsedMs = Date.now() - start;
            expect(elapsedMs).to.be.lessThan(500);
            expect(issuePrompt).to.include('[truncated]');
            expect(prPrompt).to.include('[earlier logs truncated]');
            expect(issuePrompt).to.not.include('\x1b');
            expect(prPrompt).to.not.include('\x1b');
        });
    });

    describe('formatWorkspaceDisplay cross-workspace isolation', () => {
        it('does not attribute an agent with a mismatched workspaceId to another workspace sharing label or cwd', () => {
            const wsA = { id: 'ws-a', label: 'app', cwd: '/repos/shared/app', focused: false };
            const wsB = { id: 'ws-b', label: 'app', cwd: '/repos/shared/app', focused: true };
            const agentInB = {
                id: 'ws-b:p1',
                name: 'claude',
                status: 'working',
                statusType: 'working' as const,
                statusIcon: '🟢' as const,
                isWorking: true,
                isBlocked: false,
                workspaceId: 'ws-b',
                workspaceLabel: 'app',
                workspaceCwd: '/repos/shared/app'
            };
            const legacyAgentWithoutId = {
                id: 'legacy-p1',
                name: 'codex',
                status: 'idle',
                statusType: 'idle' as const,
                statusIcon: '🟡' as const,
                isWorking: false,
                isBlocked: false,
                workspaceId: '',
                workspaceLabel: 'app',
                workspaceCwd: '/repos/shared/app'
            };

            const displayA = formatWorkspaceDisplay(wsA, [], [agentInB]);
            expect(displayA.matchedAgents).to.have.lengthOf(0);
            expect(displayA.agentBadges).to.be.undefined;

            const displayB = formatWorkspaceDisplay(wsB, [], [agentInB]);
            expect(displayB.matchedAgents.map(a => a.id)).to.deep.equal(['ws-b:p1']);

            const displayAFallback = formatWorkspaceDisplay(wsA, [], [legacyAgentWithoutId]);
            expect(displayAFallback.matchedAgents.map(a => a.id)).to.deep.equal(['legacy-p1']);
        });

        it('matches worktrees, current window, agents, and CWD across symlink aliases', () => {
            const fs = require('fs');
            const os = require('os');
            const path = require('path');
            const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-symlink-fmt-'));
            const realWt = path.join(tempRoot, 'real-wt');
            const linkWt = path.join(tempRoot, 'link-wt');
            fs.mkdirSync(realWt, { recursive: true });
            fs.symlinkSync(realWt, linkWt, process.platform === 'win32' ? 'junction' : undefined);
            const canonicalWt = typeof fs.realpathSync.native === 'function'
                ? fs.realpathSync.native(realWt)
                : fs.realpathSync(realWt);

            try {
                const ws: ParsedWorkspace = {
                    id: 'ws-sym',
                    label: 'feat-sym',
                    cwd: linkWt,
                    focused: false
                };
                const worktrees: GitWorktreeInfo[] = [
                    { worktree: canonicalWt, head: 'abc1234', branch: 'feat/symlink', isMain: false }
                ];
                const legacyAgent: ParsedAgent = {
                    id: 'legacy:p1',
                    name: 'claude',
                    status: 'working',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: '',
                    workspaceCwd: canonicalWt
                };

                const wsDisplay = formatWorkspaceDisplay(ws, worktrees, [legacyAgent], canonicalWt);
                expect(wsDisplay.isWorktree).to.be.true;
                expect(wsDisplay.branchName).to.equal('feat/symlink');
                expect(wsDisplay.isCurrentWindow).to.be.true;
                expect(wsDisplay.matchedAgents.map(a => a.id)).to.deep.equal(['legacy:p1']);

                const agentDisplay = formatAgentDisplay({ ...legacyAgent, workspaceCwd: linkWt }, worktrees);
                expect(agentDisplay.branchName).to.equal('feat/symlink');

                const matchedWs = findMatchingWorkspaceForCwd([ws], canonicalWt, 'different-name');
                expect(matchedWs?.id).to.equal('ws-sym');
            } finally {
                fs.rmSync(tempRoot, { recursive: true, force: true });
            }
        });
    });

    describe('isRelativePathWithinRoot', () => {
        it('accepts normal relative paths and ..-prefixed filenames inside root', () => {
            expect(isRelativePathWithinRoot('src/app.ts')).to.be.true;
            expect(isRelativePathWithinRoot('..env')).to.be.true;
            expect(isRelativePathWithinRoot('..config.json')).to.be.true;
            expect(isRelativePathWithinRoot('..dir/nested.ts')).to.be.true;
            expect(isRelativePathWithinRoot('sub/..env')).to.be.true;
        });

        it('rejects empty paths, parent traversal, and absolute paths', () => {
            expect(isRelativePathWithinRoot('')).to.be.false;
            expect(isRelativePathWithinRoot('..')).to.be.false;
            expect(isRelativePathWithinRoot('../outside.ts')).to.be.false;
            expect(isRelativePathWithinRoot('..\\outside.ts')).to.be.false;
            expect(isRelativePathWithinRoot('/abs/outside.ts')).to.be.false;
        });
    });

    describe('Favorite workspace icons, display & agent sorting', () => {
        it('maps all rolled-up statuses to star SVGs when isFavorite is true while keeping circle SVGs when false', () => {
            expect(getWorkspaceStatusIconFile('🔴', true)).to.equal('status-star-red.svg');
            expect(getWorkspaceStatusIconFile('❌', true)).to.equal('status-star-red.svg');
            expect(getWorkspaceStatusIconFile('✅', true)).to.equal('status-star-blue.svg');
            expect(getWorkspaceStatusIconFile('🟡', true)).to.equal('status-star-yellow.svg');
            expect(getWorkspaceStatusIconFile('🟢', true)).to.equal('status-star-green.svg');
            expect(getWorkspaceStatusIconFile('⚪', true)).to.equal('status-star-gray.svg');
            expect(getWorkspaceStatusIconFile(undefined, true)).to.equal('status-star-none.svg');
            expect(getWorkspaceStatusIconFile('🟢', false)).to.equal('status-green.svg');
            expect(getWorkspaceStatusIconFile(undefined, false)).to.equal('status-none.svg');
        });

        it('keeps label unchanged and adds favorite tooltip/icon metadata when isFavorite is true', () => {
            const ws: ParsedWorkspace = { id: 'w1', label: 'backend', cwd: '/tmp/backend', focused: false };
            const agent: ParsedAgent = {
                id: 'w1:p1',
                name: 'claude',
                status: 'working',
                statusType: 'working',
                statusIcon: '🟢',
                isWorking: true,
                isBlocked: false,
                workspaceId: 'w1',
                workspaceLabel: 'backend'
            };

            const favDisplay = formatWorkspaceDisplay(ws, [], [agent], undefined, true);
            expect(favDisplay.isFavorite).to.be.true;
            expect(favDisplay.label).to.equal('backend');
            expect(favDisplay.statusIconFile).to.equal('status-star-green.svg');
            expect(favDisplay.tooltip).to.include('★ Favorite workspace');

            const normalDisplay = formatWorkspaceDisplay(ws, [], [agent], undefined, false);
            expect(normalDisplay.isFavorite).to.be.false;
            expect(normalDisplay.statusIconFile).to.equal('status-green.svg');
            expect(normalDisplay.tooltip).to.not.include('★ Favorite workspace');
        });

        it('prioritizes favorite-workspace agents in grouped mode while preserving urgency priority in priority mode', () => {
            const agents: ParsedAgent[] = [
                {
                    id: 'a-alpha',
                    name: 'claude',
                    status: 'working',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'w-alpha',
                    workspaceLabel: 'alpha'
                },
                {
                    id: 'a-zeta',
                    name: 'codex',
                    status: 'working',
                    statusType: 'working',
                    statusIcon: '🟢',
                    isWorking: true,
                    isBlocked: false,
                    workspaceId: 'w-zeta',
                    workspaceLabel: 'zeta'
                },
                {
                    id: 'a-beta-blocked',
                    name: 'cursor',
                    status: 'blocked',
                    statusType: 'blocked',
                    statusIcon: '🔴',
                    isWorking: false,
                    isBlocked: true,
                    workspaceId: 'w-beta',
                    workspaceLabel: 'beta'
                }
            ];

            const favs = new Set(['w-zeta']);

            // Grouped mode: favorite workspace 'zeta' comes before 'alpha' and 'beta'
            const grouped = sortAgents(agents, 'grouped', favs);
            expect(grouped.map(a => a.id)).to.deep.equal(['a-zeta', 'a-alpha', 'a-beta-blocked']);

            // Priority mode: blocked agent stays #1; among same-urgency working agents, favorite 'zeta' beats 'alpha'
            const priority = sortAgents(agents, 'priority', favs);
            expect(priority.map(a => a.id)).to.deep.equal(['a-beta-blocked', 'a-zeta', 'a-alpha']);
        });
    });
});


