/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import { 
    parseWorkspaces, 
    parseAgents, 
    parsePanes,
    parseSnapshotWorkspaces, 
    parseSnapshotAgents, 
    parseSnapshotPanes,
    parseSnapshotTabs,
    parseTabs,
    parseSessions,
    parseGitWorktrees,
    extractCleanOutputSummary,
    parseIntegrationStatus,
    parseIntegrationListResult,
    normalizeIntegrationTargetForCli,
    normalizeIntegrationTargetForSocket,
    mapAgentCmdToIntegrationTarget
} from '../../parsers';

describe('parsers Unit Tests', () => {
    describe('parsePanes', () => {
        it('returns empty array on invalid json', () => {
            expect(parsePanes('invalid json')).to.deep.equal([]);
        });

        it('parses valid panes list correctly', () => {
            const raw = JSON.stringify({
                result: {
                    panes: [
                        {
                            pane_id: 'pane-1',
                            name: 'bash',
                            command: 'npm run dev',
                            workspace_id: 'ws-100',
                            foreground_cwd: '/home/user/project'
                        }
                    ]
                }
            });

            const result = parsePanes(raw);
            expect(result).to.have.lengthOf(1);
            expect(result[0]).to.deep.equal({
                id: 'pane-1',
                name: 'bash',
                command: 'npm run dev',
                workspaceId: 'ws-100',
                cwd: '/home/user/project'
            });
        });
    });

    describe('parseWorkspaces', () => {
        it('returns empty array on invalid json', () => {
            expect(parseWorkspaces('invalid json')).to.deep.equal([]);
        });

        it('parses workspaces and resolves labels and cwds from panes', () => {
            const raw = JSON.stringify({
                result: {
                    workspaces: [
                        {
                            workspace_id: 'ws-1',
                            label: 'Custom Label',
                            focused: true
                        },
                        {
                            workspace_id: 'ws-2',
                            focused: false
                        },
                        {
                            workspace_id: 'ws-3',
                            focused: false
                        }
                    ]
                }
            });

            const panes = [
                {
                    id: 'p-1',
                    name: 'p1',
                    command: '',
                    workspaceId: 'ws-2',
                    cwd: '/Users/test/my-app'
                },
                {
                    id: 'p-2',
                    name: 'p2',
                    command: '',
                    workspaceId: 'ws-3',
                    cwd: '/Users/test'
                }
            ];

            const result = parseWorkspaces(raw, panes, '/Users/test');
            expect(result).to.have.lengthOf(3);
            
            // Item 1 has explicit label
            expect(result[0].id).to.equal('ws-1');
            expect(result[0].label).to.equal('Custom Label');
            expect(result[0].focused).to.be.true;

            // Item 2 resolves directory basename
            expect(result[1].id).to.equal('ws-2');
            expect(result[1].label).to.equal('my-app');
            expect(result[1].cwd).to.equal('/Users/test/my-app');

            // Item 3 matches homedir -> '~'
            expect(result[2].id).to.equal('ws-3');
            expect(result[2].label).to.equal('~');
        });
    });

    describe('parseAgents', () => {
        it('returns empty array on invalid json', () => {
            expect(parseAgents('invalid json')).to.deep.equal([]);
        });

        it('parses agents and assigns correct status icons', () => {
            const raw = JSON.stringify({
                result: {
                    agents: [
                        {
                            id: 'agent-1',
                            name: 'Code Reviewer',
                            status: 'running'
                        },
                        {
                            id: 'agent-2',
                            name: 'Architect',
                            status: 'idle'
                        },
                        {
                            id: 'agent-3',
                            name: 'Fixer',
                            status: 'blocked'
                        }
                    ]
                }
            });

            const result = parseAgents(raw);
            expect(result).to.have.lengthOf(3);
            expect(result[0].id).to.equal('agent-1');
            expect(result[0].status).to.equal('running');
            expect(result[0].statusType).to.equal('working');
            expect(result[0].statusIcon).to.equal('🟢');
            expect(result[0].isWorking).to.be.true;
            expect(result[0].isBlocked).to.be.false;

            expect(result[1].id).to.equal('agent-2');
            expect(result[1].status).to.equal('idle');
            expect(result[1].statusType).to.equal('idle');
            expect(result[1].statusIcon).to.equal('🟡');
            expect(result[1].isWorking).to.be.false;
            expect(result[1].isBlocked).to.be.false;

            expect(result[2].id).to.equal('agent-3');
            expect(result[2].status).to.equal('blocked');
            expect(result[2].statusType).to.equal('blocked');
            expect(result[2].statusIcon).to.equal('🔴');
            expect(result[2].isWorking).to.be.false;
            expect(result[2].isBlocked).to.be.true;
        });

        it('parses real Herdr agent format with pane_id and agent_status', () => {
            const raw = JSON.stringify({
                result: {
                    agents: [
                        {
                            pane_id: 'w1:p2',
                            agent: 'agy',
                            agent_status: 'working'
                        },
                        {
                            pane_id: 'w1:p3',
                            agent: 'claude',
                            agent_status: 'done'
                        },
                        {
                            pane_id: 'w1:p4',
                            agent: 'copilot',
                            agent_status: 'waiting'
                        }
                    ]
                }
            });

            const result = parseAgents(raw);
            expect(result).to.have.lengthOf(3);
            expect(result[0].id).to.equal('w1:p2');
            expect(result[0].name).to.equal('agy');
            expect(result[0].status).to.equal('working');
            expect(result[0].statusType).to.equal('working');
            expect(result[0].statusIcon).to.equal('🟢');
            expect(result[0].isWorking).to.be.true;

            expect(result[1].id).to.equal('w1:p3');
            expect(result[1].name).to.equal('claude');
            expect(result[1].status).to.equal('done');
            expect(result[1].statusType).to.equal('done');
            expect(result[1].statusIcon).to.equal('⚪');
            expect(result[1].isWorking).to.be.false;

            expect(result[2].id).to.equal('w1:p4');
            expect(result[2].name).to.equal('copilot');
            expect(result[2].status).to.equal('waiting');
            expect(result[2].statusType).to.equal('blocked');
            expect(result[2].statusIcon).to.equal('🔴');
            expect(result[2].isBlocked).to.be.true;
        });

        it('resolves workspaceLabel and workspaceCwd from provided workspaces array', () => {
            const raw = JSON.stringify({
                result: {
                    agents: [
                        { pane_id: 'w1:p1', name: 'claude', agent_status: 'working' },
                        { pane_id: 'w2:p1', name: 'cursor-agent', agent_status: 'idle' }
                    ]
                }
            });

            const workspaces = [
                { id: 'w1', label: '🌲 feat/auth', cwd: '/app/wt-auth', focused: true },
                { id: 'w2', label: 'api-server', cwd: '/app/api', focused: false }
            ];

            const result = parseAgents(raw, workspaces);
            expect(result).to.have.lengthOf(2);
            expect(result[0].workspaceId).to.equal('w1');
            expect(result[0].workspaceLabel).to.equal('🌲 feat/auth');
            expect(result[0].workspaceCwd).to.equal('/app/wt-auth');

            expect(result[1].workspaceId).to.equal('w2');
            expect(result[1].workspaceLabel).to.equal('api-server');
            expect(result[1].workspaceCwd).to.equal('/app/api');
        });
    });

    describe('parseSnapshotWorkspaces', () => {
        it('returns empty array for null/undefined snapshot', () => {
            expect(parseSnapshotWorkspaces(null)).to.deep.equal([]);
            expect(parseSnapshotWorkspaces({})).to.deep.equal([]);
        });

        it('parses structured snapshot workspaces and resolves focus & cwd', () => {
            const snapshot = {
                focused_workspace_id: 'ws-snap-1',
                workspaces: [
                    { workspace_id: 'ws-snap-1', label: 'Primary' },
                    { workspace_id: 'ws-snap-2' }
                ],
                panes: [
                    { workspace_id: 'ws-snap-2', foreground_cwd: '/Users/test/api' }
                ]
            };

            const result = parseSnapshotWorkspaces(snapshot, '/Users/test');
            expect(result).to.have.lengthOf(2);
            expect(result[0].id).to.equal('ws-snap-1');
            expect(result[0].label).to.equal('Primary');
            expect(result[0].focused).to.be.true;

            expect(result[1].id).to.equal('ws-snap-2');
            expect(result[1].label).to.equal('api');
            expect(result[1].cwd).to.equal('/Users/test/api');
            expect(result[1].focused).to.be.false;
        });
    });

    describe('parseSnapshotAgents', () => {
        it('returns empty array for null snapshot', () => {
            expect(parseSnapshotAgents(null)).to.deep.equal([]);
        });

        it('parses agents from snapshot.agents', () => {
            const snapshot = {
                agents: [
                    { id: 'ag-1', name: 'Tester', status: 'working' }
                ]
            };
            const result = parseSnapshotAgents(snapshot);
            expect(result).to.have.lengthOf(1);
            expect(result[0].id).to.equal('ag-1');
            expect(result[0].isWorking).to.be.true;
            expect(result[0].statusIcon).to.equal('🟢');
        });

        it('parses real Herdr snapshot agents with pane_id, display_agent, and agent_status', () => {
            const snapshot = {
                agents: [
                    {
                        agent: 'agy',
                        display_agent: 'Antigravity',
                        agent_status: 'working',
                        pane_id: 'w1:p2',
                        workspace_id: 'w1'
                    }
                ]
            };
            const result = parseSnapshotAgents(snapshot);
            expect(result).to.have.lengthOf(1);
            expect(result[0].id).to.equal('w1:p2');
            expect(result[0].name).to.equal('Antigravity');
            expect(result[0].status).to.equal('working');
            expect(result[0].statusIcon).to.equal('🟢');
            expect(result[0].isWorking).to.be.true;
        });

        it('extracts agents from panes when snapshot.agents is empty', () => {
            const snapshot = {
                agents: [],
                panes: [
                    { pane_id: 'p-1', name: 'Worker', agent_status: 'idle' },
                    { pane_id: 'p-2', agent_status: 'unknown' },
                    { pane_id: 'w1:p3', workspace_id: 'w1', display_agent: 'Claude Code', agent: 'claude', agent_status: 'working' },
                    { pane_id: 'w1:p4', workspace_id: 'w1', name: '', agent: 'codex', agent_status: 'blocked' }
                ]
            };
            const result = parseSnapshotAgents(snapshot);
            expect(result).to.have.lengthOf(3);
            expect(result[0].id).to.equal('p-1');
            expect(result[0].name).to.equal('Worker');
            expect(result[0].status).to.equal('idle');
            expect(result[0].statusIcon).to.equal('🟡');
            expect(result[1].id).to.equal('w1:p3');
            expect(result[1].name).to.equal('Claude Code');
            expect(result[1].isWorking).to.be.true;
            expect(result[2].id).to.equal('w1:p4');
            expect(result[2].name).to.equal('codex');
            expect(result[2].isBlocked).to.be.true;
        });

        it('resolves workspaceLabel and workspaceCwd in snapshot agents from snapshot.workspaces', () => {
            const snapshot = {
                workspaces: [
                    { workspace_id: 'w1', label: 'frontend-app' },
                    { workspace_id: 'w2', label: '🌲 fix/auth' }
                ],
                agents: [
                    { pane_id: 'w1:p1', agent: 'claude', agent_status: 'working' },
                    { pane_id: 'w2:p1', agent: 'cursor-agent', agent_status: 'idle' }
                ]
            };

            const result = parseSnapshotAgents(snapshot);
            expect(result).to.have.lengthOf(2);
            expect(result[0].workspaceId).to.equal('w1');
            expect(result[0].workspaceLabel).to.equal('frontend-app');
            expect(result[1].workspaceId).to.equal('w2');
            expect(result[1].workspaceLabel).to.equal('🌲 fix/auth');
        });
    });

    describe('parseSessions', () => {
        it('returns empty array on invalid json', () => {
            expect(parseSessions('invalid json')).to.deep.equal([]);
        });

        it('parses session list correctly', () => {
            const raw = JSON.stringify({
                sessions: [
                    {
                        name: 'default',
                        default: true,
                        running: true,
                        session_dir: '/home/user/.config/herdr',
                        socket_path: '/home/user/.config/herdr/herdr.sock'
                    },
                    {
                        name: 'vscode',
                        default: false,
                        running: true,
                        session_dir: '/home/user/.config/herdr/sessions/vscode',
                        socket_path: '/home/user/.config/herdr/sessions/vscode/herdr.sock'
                    }
                ]
            });

            const result = parseSessions(raw);
            expect(result).to.have.lengthOf(2);
            expect(result[0].name).to.equal('default');
            expect(result[0].isDefault).to.be.true;
            expect(result[0].running).to.be.true;
            expect(result[1].name).to.equal('vscode');
            expect(result[1].isDefault).to.be.false;
            expect(result[1].running).to.be.true;
        });
    });

    describe('parseGitWorktrees', () => {
        it('returns empty array on empty string', () => {
            expect(parseGitWorktrees('')).to.deep.equal([]);
            expect(parseGitWorktrees('   ')).to.deep.equal([]);
        });

        it('parses porcelain worktree output correctly', () => {
            const raw = `worktree /path/to/herdr-collie
HEAD a1b2c3d4e5f6
branch refs/heads/main

worktree /path/to/herdr-collie-feat-auth
HEAD 123456789abc
branch refs/heads/feat/auth
locked

worktree /path/to/herdr-collie-detached
HEAD 987654321def
detached
`;

            const result = parseGitWorktrees(raw);
            expect(result).to.have.lengthOf(3);
            expect(result[0]).to.deep.equal({
                worktree: '/path/to/herdr-collie',
                head: 'a1b2c3d4e5f6',
                branch: 'main',
                isMain: true
            });
            expect(result[1]).to.deep.equal({
                worktree: '/path/to/herdr-collie-feat-auth',
                head: '123456789abc',
                branch: 'feat/auth',
                locked: true,
                isMain: false
            });
            expect(result[2]).to.deep.equal({
                worktree: '/path/to/herdr-collie-detached',
                head: '987654321def',
                detached: true,
                isMain: false
            });
        });

        it('parses bare repository entries and handles CRLF line endings', () => {
            const bareRaw = [
                'worktree /path/to/repo.git',
                'bare',
                '',
                'worktree /path/to/repo-wt-1',
                'HEAD abcdef123456',
                'branch refs/heads/main'
            ].join('\n');

            const bareResult = parseGitWorktrees(bareRaw);
            expect(bareResult).to.have.lengthOf(2);
            expect(bareResult[0]).to.deep.include({
                worktree: '/path/to/repo.git',
                bare: true,
                isMain: true
            });
            expect(bareResult[1]).to.deep.equal({
                worktree: '/path/to/repo-wt-1',
                head: 'abcdef123456',
                branch: 'main',
                isMain: false
            });

            const crlfRaw = [
                'worktree C:/repo/main',
                'HEAD 111111111111',
                'branch refs/heads/main',
                '',
                'worktree C:/repo/wt-feat',
                'HEAD 222222222222',
                'branch refs/heads/feat/crlf',
                ''
            ].join('\r\n');

            const crlfResult = parseGitWorktrees(crlfRaw);
            expect(crlfResult).to.have.lengthOf(2);
            expect(crlfResult[0]).to.deep.equal({
                worktree: 'C:/repo/main',
                head: '111111111111',
                branch: 'main',
                isMain: true
            });
            expect(crlfResult[1]).to.deep.equal({
                worktree: 'C:/repo/wt-feat',
                head: '222222222222',
                branch: 'feat/crlf',
                isMain: false
            });
        });
    });

    describe('parseTabs and parseSnapshotTabs', () => {
        it('parseTabs handles invalid json gracefully', () => {
            expect(parseTabs('invalid json')).to.deep.equal([]);
        });

        it('parseTabs parses CLI json output correctly', () => {
            const raw = JSON.stringify({
                result: {
                    tabs: [
                        {
                            tab_id: 'w2:t1',
                            workspace_id: 'w2',
                            label: '1',
                            number: 1,
                            focused: true,
                            pane_count: 2,
                            agent_status: 'blocked'
                        },
                        {
                            tab_id: 'w2:t2',
                            workspace_id: 'w2',
                            label: '2',
                            number: 2,
                            focused: false,
                            pane_count: 1
                        }
                    ]
                }
            });

            const tabs = parseTabs(raw);
            expect(tabs).to.have.lengthOf(2);
            expect(tabs[0]).to.deep.equal({
                id: 'w2:t1',
                workspaceId: 'w2',
                label: '1',
                number: 1,
                focused: true,
                paneCount: 2,
                agentStatus: 'blocked'
            });
            expect(tabs[1]).to.deep.equal({
                id: 'w2:t2',
                workspaceId: 'w2',
                label: '2',
                number: 2,
                focused: false,
                paneCount: 1,
                agentStatus: undefined
            });
        });

        it('parseSnapshotTabs extracts tabs and reflects focused tab ID', () => {
            const snapshot = {
                focused_tab_id: 'w1:t2',
                tabs: [
                    {
                        tab_id: 'w1:t1',
                        workspace_id: 'w1',
                        number: 1,
                        label: '1',
                        focused: false,
                        pane_count: 1
                    },
                    {
                        tab_id: 'w1:t2',
                        workspace_id: 'w1',
                        number: 2,
                        label: '2',
                        focused: false,
                        pane_count: 3,
                        agent_status: 'idle'
                    }
                ]
            };

            const result = parseSnapshotTabs(snapshot);
            expect(result).to.have.lengthOf(2);
            expect(result[0].id).to.equal('w1:t1');
            expect(result[0].focused).to.be.false;
            expect(result[1].id).to.equal('w1:t2');
            expect(result[1].focused).to.be.true; // Set to true by focused_tab_id
            expect(result[1].paneCount).to.equal(3);
        });
    });

    describe('extractCleanOutputSummary & latestOutput parsing', () => {
        it('strips ANSI escape sequences and returns the last meaningful line', () => {
            const raw = '\x1b[32mRunning tests...\x1b[0m\n\x1b[1;33mAllow bash execution: pnpm test? (y/n)\x1b[0m\n──────────────\n   ';
            expect(extractCleanOutputSummary(raw)).to.equal('Allow bash execution: pnpm test? (y/n)');
        });

        it('truncates long output lines cleanly with ellipsis', () => {
            const longLine = 'A'.repeat(100);
            const summary = extractCleanOutputSummary(longLine, 40);
            expect(summary).to.have.lengthOf(40);
            expect(summary?.endsWith('...')).to.be.true;
        });

        it('populates latestOutput in parseAgents and parseSnapshotAgents when present', () => {
            const rawCli = JSON.stringify({
                result: {
                    agents: [
                        {
                            pane_id: 'w1:p1',
                            name: 'claude',
                            agent_status: 'blocked',
                            last_output: '\x1b[31mConfirm file deletion? (y/n)\x1b[0m\n'
                        }
                    ]
                }
            });
            const parsedCli = parseAgents(rawCli);
            expect(parsedCli[0].latestOutput).to.equal('Confirm file deletion? (y/n)');

            const parsedSnap = parseSnapshotAgents({
                agents: [
                    {
                        pane_id: 'w1:p2',
                        name: 'agy',
                        agent_status: 'working',
                        summary: 'Compiling TypeScript modules...'
                    }
                ]
            });
            expect(parsedSnap[0].latestOutput).to.equal('Compiling TypeScript modules...');
        });

        it('parses OSC 7501 fields (blockedKind, progress, statusMessage) in parseAgents and parseSnapshotAgents with bounds validation', () => {
            const cliRaw = JSON.stringify({
                agents: [
                    { pane_id: 'w1:p1', name: 'claude', agent_status: 'blocked', blocked_kind: 'question', progress: 42.6, status_message: '  Choose DB:\nPostgres or SQLite?  ' },
                    { pane_id: 'w1:p2', name: 'codex', status: 'error', kind: 'permission', progress: 150, msg: 'Exit code 1' },
                    { pane_id: 'w1:p3', name: 'agy', status: 'working', progress: 'NaN', kind: 'auth' },
                    { pane_id: 'w1:p4', name: 'copilot', status: 'idle', blocked_kind: 'question', progress: 50 }
                ]
            });
            const cliAgents = parseAgents(cliRaw);
            expect(cliAgents[0].blockedKind).to.equal('question');
            expect(cliAgents[0].progress).to.equal(43);
            expect(cliAgents[0].statusMessage).to.equal('Choose DB: Postgres or SQLite?');
            expect(cliAgents[1].statusType).to.equal('error');
            expect(cliAgents[1].isError).to.be.true;
            expect(cliAgents[1].blockedKind).to.be.undefined;
            expect(cliAgents[1].progress).to.be.undefined;
            expect(cliAgents[1].statusMessage).to.equal('Exit code 1');
            expect(cliAgents[2].progress).to.be.undefined;
            expect(cliAgents[2].blockedKind).to.be.undefined;
            expect(cliAgents[3].blockedKind).to.be.undefined;
            expect(cliAgents[3].progress).to.be.undefined;

            const snapAgents = parseSnapshotAgents({
                workspaces: [{ workspace_id: 'w1', label: 'repo' }],
                panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', kind: 'auth', progress: -5, msg: 'Login required' }],
                agents: [{ pane_id: 'w1:p1', name: 'claude', agent_status: 'blocked' }]
            });
            expect(snapAgents[0].blockedKind).to.equal('auth');
            expect(snapAgents[0].progress).to.equal(0);
            expect(snapAgents[0].statusMessage).to.equal('Login required');
        });

        it('normalizes OSC 7501 edge cases and pane-fallback snapshots', () => {
            const longMsg = '\x1b[33m' + 'x'.repeat(150) + '\x1b[0m';
            const cliAgents = parseAgents(JSON.stringify({
                agents: [
                    { pane_id: 'w1:p1', name: 'claude', status: 'working', progress: ' 67.4 ', blocked_kind: 'permission', status_message: longMsg },
                    { pane_id: 'w1:p2', name: 'codex', status: 'working', progress: 120 },
                    { pane_id: 'w1:p3', name: 'agy', status: 'blocked', blocked_kind: ' PERMISSION ' },
                    { pane_id: 'w1:p4', name: 'copilot', status: 'blocked', blocked_kind: 'unknown_kind' }
                ]
            }));
            expect(cliAgents[0].progress).to.equal(67);
            expect(cliAgents[0].blockedKind).to.be.undefined;
            expect(cliAgents[0].statusMessage).to.have.lengthOf(120);
            expect(cliAgents[0].statusMessage?.endsWith('...')).to.be.true;
            expect(cliAgents[1].progress).to.equal(100);
            expect(cliAgents[2].blockedKind).to.equal('permission');
            expect(cliAgents[3].blockedKind).to.be.undefined;

            const paneFallback = parseSnapshotAgents({
                panes: [
                    {
                        pane_id: 'w1:p5',
                        workspace_id: 'w1',
                        name: 'claude',
                        agent_status: 'blocked',
                        blocked_kind: 'question',
                        progress: 80,
                        status_message: 'Pick option A or B'
                    }
                ],
                agents: []
            });
            expect(paneFallback).to.have.lengthOf(1);
            expect(paneFallback[0].blockedKind).to.equal('question');
            expect(paneFallback[0].progress).to.equal(80);
            expect(paneFallback[0].statusMessage).to.equal('Pick option A or B');
        });
    });

    describe('integration parsing & target normalization', () => {
        it('normalizes integration target names between CLI (hyphen) and socket (underscore)', () => {
            expect(normalizeIntegrationTargetForCli('antigravity_cli')).to.equal('antigravity-cli');
            expect(normalizeIntegrationTargetForCli('claude')).to.equal('claude');
            expect(normalizeIntegrationTargetForSocket('antigravity-cli')).to.equal('antigravity_cli');
            expect(normalizeIntegrationTargetForSocket('claude')).to.equal('claude');
            expect(mapAgentCmdToIntegrationTarget('agy')).to.equal('antigravity-cli');
            expect(mapAgentCmdToIntegrationTarget('claude --dangerously-skip-permissions')).to.equal('claude');
            expect(mapAgentCmdToIntegrationTarget('gh copilot')).to.equal('copilot');
            expect(mapAgentCmdToIntegrationTarget('cursor-agent')).to.equal('cursor');
        });

        it('parseIntegrationStatus classifies current, outdated, and not_installed items', () => {
            const cliText = [
                'claude: installed (~/.claude/settings.json)',
                'antigravity-cli (experimental): outdated (~/.gemini/settings.json)',
                'codex: not installed'
            ].join('\n');

            const parsed = parseIntegrationStatus(cliText);
            expect(parsed).to.have.lengthOf(3);
            expect(parsed[0]).to.include({
                target: 'claude',
                cliTarget: 'claude',
                socketTarget: 'claude',
                state: 'current',
                available: true
            });
            expect(parsed[0].path).to.equal('~/.claude/settings.json');
            expect(parsed[1]).to.include({
                target: 'antigravity-cli',
                cliTarget: 'antigravity-cli',
                socketTarget: 'antigravity_cli',
                state: 'outdated',
                experimental: true
            });
            expect(parsed[2]).to.include({
                target: 'codex',
                state: 'not_installed',
                available: false
            });
        });

        it('parseIntegrationListResult parses socket JSON-RPC array responses', () => {
            const parsed = parseIntegrationListResult({
                integrations: [
                    { target: 'antigravity_cli', label: 'Antigravity CLI', command: 'agy', available: true, state: 'current' },
                    { target: 'cursor', label: 'Cursor', command: 'cursor-agent', available: false, state: 'outdated' }
                ]
            });

            expect(parsed).to.have.lengthOf(2);
            expect(parsed[0]).to.include({
                cliTarget: 'antigravity-cli',
                socketTarget: 'antigravity_cli',
                state: 'current',
                available: true
            });
            expect(parsed[1]).to.include({
                cliTarget: 'cursor',
                state: 'outdated',
                available: false
            });
        });
    });

    describe('Empty string fallback & numeric zero handling', () => {
        it('falls back past empty string fields in parseAgents, parsePanes, parseWorkspaces, and parseTabs', () => {
            const workspaces = parseWorkspaces(JSON.stringify({
                workspaces: [
                    { workspace_id: '', name: 'ws-name', number: 0 }
                ]
            }));
            expect(workspaces).to.have.lengthOf(1);
            expect(workspaces[0].id).to.equal('ws-name');
            expect(workspaces[0].label).to.equal('Workspace 0');

            const panes = parsePanes(JSON.stringify({
                panes: [
                    { pane_id: '', id: 'p-1', name: '', foreground_cwd: '', cwd: '/repo/app' }
                ]
            }));
            expect(panes).to.have.lengthOf(1);
            expect(panes[0].id).to.equal('p-1');
            expect(panes[0].cwd).to.equal('/repo/app');

            const agents = parseAgents(JSON.stringify({
                agents: [
                    { pane_id: '', id: 'w1:p2', name: '', agent: 'claude', agent_status: '', status: '' },
                    { pane_id: 'w1:p3', name: '', agent: '', agent_status: 'working' }
                ]
            }));
            expect(agents).to.have.lengthOf(2);
            expect(agents[0].id).to.equal('w1:p2');
            expect(agents[0].name).to.equal('claude');
            expect(agents[0].status).to.equal('idle');
            expect(agents[1].name).to.equal('w1:p3');

            const tabs = parseTabs(JSON.stringify({
                tabs: [{ tab_id: '', id: 't-0', label: '', number: 0 }]
            }));
            expect(tabs).to.have.lengthOf(1);
            expect(tabs[0].id).to.equal('t-0');
            expect(tabs[0].label).to.equal('0');
        });

        it('falls back past empty string fields in snapshot parsers and parseIntegrationListResult', () => {
            const snapshot = {
                workspaces: [{ workspace_id: '', name: '', id: 'w-snap', number: 0 }],
                panes: [{ pane_id: 'p-snap', name: '', workspace_id: 'w-snap', foreground_cwd: '', cwd: '/repo/wt' }],
                agents: [{ pane_id: '', id: 'p-snap', name: '', agent: 'codex', agent_status: '', status: '' }]
            };

            const ws = parseSnapshotWorkspaces(snapshot);
            expect(ws).to.have.lengthOf(1);
            expect(ws[0].id).to.equal('w-snap');
            expect(ws[0].label).to.equal('wt');

            const panes = parseSnapshotPanes(snapshot);
            expect(panes).to.have.lengthOf(1);
            expect(panes[0].name).to.equal('p-snap');
            expect(panes[0].cwd).to.equal('/repo/wt');

            const agents = parseSnapshotAgents(snapshot, ws);
            expect(agents).to.have.lengthOf(1);
            expect(agents[0].id).to.equal('p-snap');
            expect(agents[0].name).to.equal('codex');
            expect(agents[0].status).to.equal('idle');
            expect(agents[0].workspaceCwd).to.equal('/repo/wt');

            const integrations = parseIntegrationListResult([
                { target: 'claude', label: '', command: '', state: '', available: true }
            ]);
            expect(integrations).to.have.lengthOf(1);
            expect(integrations[0].label).to.equal('claude');
            expect(integrations[0].command).to.equal('claude');
            expect(integrations[0].state).to.equal('not_installed');
        });

        it('falls back across all panes and ws.cwd when the first workspace pane lacks cwd', () => {
            const cliWorkspaces = parseWorkspaces(
                JSON.stringify({
                    workspaces: [
                        { workspace_id: 'ws-a', cwd: '/fallback/ws-a' },
                        { workspace_id: 'ws-b', cwd: '/fallback/ws-b' }
                    ]
                }),
                [
                    { id: 'p1', name: 'p1', command: '', workspaceId: 'ws-a', cwd: '' },
                    { id: 'p2', name: 'p2', command: '', workspaceId: 'ws-a', cwd: '/repo/from-second-pane' },
                    { id: 'p3', name: 'p3', command: '', workspaceId: 'ws-b', cwd: '' }
                ]
            );
            expect(cliWorkspaces[0].cwd).to.equal('/repo/from-second-pane');
            expect(cliWorkspaces[1].cwd).to.equal('/fallback/ws-b');

            const snapWorkspaces = parseSnapshotWorkspaces({
                workspaces: [
                    { workspace_id: 'ws-a', cwd: '/fallback/ws-a' },
                    { workspace_id: 'ws-b', cwd: '/fallback/ws-b' }
                ],
                panes: [
                    { pane_id: 'p1', workspace_id: 'ws-a', foreground_cwd: '', cwd: '' },
                    { pane_id: 'p2', workspace_id: 'ws-a', foreground_cwd: '/repo/snap-pane-2' },
                    { pane_id: 'p3', workspace_id: 'ws-b', foreground_cwd: '', cwd: '' }
                ]
            });
            expect(snapWorkspaces[0].cwd).to.equal('/repo/snap-pane-2');
            expect(snapWorkspaces[1].cwd).to.equal('/fallback/ws-b');
        });
    });
});


