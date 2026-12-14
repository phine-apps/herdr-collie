/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { mockState, resetMockState, mockVscode } from '../helpers/mockVscode';
import { expect } from 'chai';
import {
    detectOverlappingFileTouches,
    formatConflictRadarWarningPrompt,
    normalizeRepoRelativePath,
    WorktreeConflictRadar
} from '../../conflictRadar';

describe('conflictRadar Unit Tests', () => {
    beforeEach(() => {
        resetMockState();
    });

    describe('normalizeRepoRelativePath & detectOverlappingFileTouches', () => {
        it('normalizes separators and detects files edited across 2+ distinct worktrees', () => {
            const clusters = detectOverlappingFileTouches([
                {
                    worktreePath: '/repo',
                    branchName: 'main',
                    isMain: true,
                    files: [
                        { filePath: './src\\extension.ts', status: 'M', dirty: true },
                        { filePath: 'src/extension.ts', status: 'M', dirty: true },
                        { filePath: 'README.md', status: 'M', dirty: true }
                    ]
                },
                {
                    worktreePath: '/repo-wt-a',
                    branchName: 'feat/auth',
                    isMain: false,
                    agentId: 'ag-1',
                    agentName: 'claude-auth',
                    files: [
                        { filePath: 'src/extension.ts', status: 'M', dirty: true },
                        { filePath: 'src/shared.ts', status: 'M', dirty: false },
                        { filePath: 'src/authOnly.ts', status: 'A', dirty: true }
                    ]
                },
                {
                    worktreePath: '/repo-wt-b',
                    branchName: 'feat/ui',
                    isMain: false,
                    agentId: 'ag-2',
                    agentName: 'codex-ui',
                    files: [
                        { filePath: 'src/shared.ts', status: 'M', dirty: false },
                        { filePath: 'src/uiOnly.ts', status: 'A', dirty: false }
                    ]
                }
            ]);

            expect(clusters).to.have.lengthOf(2);
            // High severity comes first (dirty overlap on main + feat/auth)
            expect(clusters[0].filePath).to.equal('src/extension.ts');
            expect(clusters[0].severity).to.equal('high');
            expect(clusters[0].touches).to.have.lengthOf(2);
            expect(clusters[0].touches.map(t => t.branchName)).to.deep.equal(['main', 'feat/auth']);

            // Committed-only divergence across 2 linked worktrees is medium severity
            expect(clusters[1].filePath).to.equal('src/shared.ts');
            expect(clusters[1].severity).to.equal('medium');
            expect(clusters[1].touches.map(t => t.branchName)).to.deep.equal(['feat/auth', 'feat/ui']);
        });

        it('promotes 3+ worktrees touching a committed file to high severity', () => {
            const clusters = detectOverlappingFileTouches([
                {
                    worktreePath: '/wt-1',
                    branchName: 'feat/1',
                    isMain: false,
                    files: [{ filePath: 'package.json', status: 'M', dirty: false }]
                },
                {
                    worktreePath: '/wt-2',
                    branchName: 'feat/2',
                    isMain: false,
                    files: [{ filePath: 'package.json', status: 'M', dirty: false }]
                },
                {
                    worktreePath: '/wt-3',
                    branchName: 'feat/3',
                    isMain: false,
                    files: [{ filePath: 'package.json', status: 'M', dirty: false }]
                }
            ]);

            expect(clusters).to.have.lengthOf(1);
            expect(clusters[0].severity).to.equal('high');
            expect(clusters[0].touches).to.have.lengthOf(3);
            expect(normalizeRepoRelativePath('/foo\\bar.ts')).to.equal('foo/bar.ts');
        });
    });

    describe('formatConflictRadarWarningPrompt', () => {
        it('formats coordination prompt highlighting target branch and parallel worktrees', () => {
            const prompt = formatConflictRadarWarningPrompt(
                {
                    filePath: 'src/extension.ts',
                    severity: 'high',
                    touches: [
                        {
                            worktreePath: '/repo-wt-a',
                            branchName: 'feat/auth',
                            isMain: false,
                            status: 'M',
                            dirty: true,
                            agentName: 'claude'
                        },
                        {
                            worktreePath: '/repo-wt-b',
                            branchName: 'feat/ui',
                            isMain: false,
                            status: 'M',
                            dirty: false,
                            agentName: 'agy'
                        }
                    ]
                },
                'feat/auth'
            );

            expect(prompt).to.include('`src/extension.ts`');
            expect(prompt).to.include('`feat/auth` **(your branch)** (uncommitted, M, agent: claude)');
            expect(prompt).to.include('`feat/ui` (committed, M, agent: agy)');
            expect(prompt).to.include('Coordination Request');
        });
    });

    describe('WorktreeConflictRadar FileDecorationProvider & Config', () => {
        it('returns compact 2-char FileDecoration badge for overlapping files and disables when configured off', () => {
            const radar = new WorktreeConflictRadar({
                getRepoRoot: async () => '/repo',
                getActiveAgents: () => [],
                dispatchPrompt: async () => true
            });

            try {
                // Inject latest scan result via private state check by triggering applyScanResult equivalent
                (radar as any).applyScanResult({
                    repoRoot: '/repo',
                    worktreeCount: 2,
                    worktreePaths: ['/repo', '/repo-wt-a'],
                    conflicts: [
                        {
                            filePath: 'src/extension.ts',
                            severity: 'high',
                            touches: [
                                { worktreePath: '/repo', branchName: 'main', isMain: true, status: 'M', dirty: true },
                                { worktreePath: '/repo-wt-a', branchName: 'feat/a', isMain: false, status: 'M', dirty: true }
                            ]
                        }
                    ],
                    scannedAt: Date.now()
                }, false);

                const sb = mockState.statusBarItems.find(i => i.id === 'herdr-collie.conflictRadar');
                expect(sb?.visible).to.be.true;
                expect(sb?.text).to.include('Overlap: 1');

                const dec = radar.provideFileDecoration(mockVscode.Uri.file('/repo/src/extension.ts') as any);
                expect(dec).to.exist;
                expect(dec?.badge).to.equal('!2');
                expect(dec?.badge?.length).to.be.at.most(2);
                expect((dec?.color as any)?.id).to.equal('charts.red');
                expect(dec?.propagate).to.be.false;

                // Non-overlapping file returns undefined
                expect(radar.provideFileDecoration(mockVscode.Uri.file('/repo/src/clean.ts') as any)).to.be.undefined;

                // Disabling setting suppresses FileDecoration
                mockState.configurations.set('herdr-collie.worktree.conflictRadar', false);
                expect(radar.provideFileDecoration(mockVscode.Uri.file('/repo/src/extension.ts') as any)).to.be.undefined;
            } finally {
                radar.dispose();
            }
        });

        it('guards against late async scanNow() completion after dispose()', async () => {
            let resolveRepoRoot!: (val: string | null) => void;
            const repoRootPromise = new Promise<string | null>(resolve => {
                resolveRepoRoot = resolve;
            });

            const radar = new WorktreeConflictRadar({
                getRepoRoot: () => repoRootPromise,
                getActiveAgents: () => [],
                dispatchPrompt: async () => true
            });

            let decorationFires = 0;
            radar.onDidChangeFileDecorations(() => {
                decorationFires++;
            });

            const scanPromise = radar.scanNow(true);
            radar.dispose();
            resolveRepoRoot('/repo');
            const scanResult = await scanPromise;

            expect(scanResult).to.be.null;
            expect(radar.getLatestResult()).to.be.null;
            expect(decorationFires).to.equal(0);
            expect(radar.provideFileDecoration(mockVscode.Uri.file('/repo/src/extension.ts') as any)).to.be.undefined;
        });

        it('immediately clears StatusBar and Explorer decorations when conflictRadar setting is toggled off', async () => {
            const radar = new WorktreeConflictRadar({
                getRepoRoot: async () => '/repo',
                getActiveAgents: () => [],
                dispatchPrompt: async () => true
            });
            try {
                (radar as any).applyScanResult({
                    repoRoot: '/repo',
                    worktreeCount: 2,
                    worktreePaths: ['/repo', '/repo-wt-a'],
                    conflicts: [
                        {
                            filePath: 'src/extension.ts',
                            severity: 'high',
                            touches: [
                                { worktreePath: '/repo', branchName: 'main', isMain: true, status: 'M', dirty: true },
                                { worktreePath: '/repo-wt-a', branchName: 'feat/a', isMain: false, status: 'M', dirty: true }
                            ]
                        }
                    ],
                    scannedAt: Date.now()
                }, false);

                const sb = mockState.statusBarItems.find(i => i.id === 'herdr-collie.conflictRadar');
                expect(sb?.visible).to.be.true;
                expect(radar.getLatestResult()).to.not.be.null;

                mockState.configurations.set('herdr-collie.worktree.conflictRadar', false);
                for (const listener of [...mockState.configurationChangeListeners]) {
                    listener({ affectsConfiguration: (s: string) => s === 'herdr-collie.worktree.conflictRadar' });
                }

                expect(sb?.visible).to.be.false;
                expect(radar.getLatestResult()).to.be.null;

                await radar.showConflictRadarWizard();
                expect(mockState.lastInformationMessage?.message).to.include('disabled in settings');
            } finally {
                radar.dispose();
            }
        });

        it('matches case-variant file paths in getConflictForFile on case-insensitive platforms', () => {
            if (process.platform !== 'darwin' && process.platform !== 'win32') {
                return;
            }
            const radar = new WorktreeConflictRadar({
                getRepoRoot: async () => '/tmp/repo',
                getActiveAgents: () => [],
                dispatchPrompt: async () => true
            });
            try {
                (radar as any).applyScanResult({
                    repoRoot: '/tmp/repo',
                    worktreePaths: ['/tmp/repo', '/tmp/repo-wt'],
                    conflicts: [
                        {
                            filePath: 'src/Components/App.tsx',
                            severity: 'high',
                            touches: [
                                { worktreePath: '/tmp/repo', branchName: 'main', status: 'M' },
                                { worktreePath: '/tmp/repo-wt', branchName: 'feat/ui', status: 'M' }
                            ]
                        }
                    ],
                    scannedAt: Date.now()
                }, false);

                const match = radar.getConflictForFile('/tmp/repo/src/components/app.tsx');
                expect(match).to.not.be.undefined;
                expect(match?.filePath).to.equal('src/Components/App.tsx');
            } finally {
                radar.dispose();
            }
        });

        it('does not decorate untouched sibling or nested worktrees and detects case-variant overlaps on macOS/Windows', () => {
            const radar = new WorktreeConflictRadar({
                getRepoRoot: async () => '/repo',
                getActiveAgents: () => [],
                dispatchPrompt: async () => true
            });
            try {
                (radar as any).applyScanResult({
                    repoRoot: '/repo',
                    worktreeCount: 4,
                    worktreePaths: ['/repo', '/repo-wt-b', '/repo-wt-c', '/repo/.worktrees/feat-c'],
                    conflicts: [
                        {
                            filePath: 'src/app.ts',
                            severity: 'high',
                            touches: [
                                { worktreePath: '/repo', branchName: 'main', isMain: true, status: 'M', dirty: true },
                                { worktreePath: '/repo-wt-b', branchName: 'feat/b', isMain: false, status: 'M', dirty: true }
                            ]
                        }
                    ],
                    scannedAt: Date.now()
                }, false);

                // Touched worktrees get decorations
                expect(radar.getConflictForFile('/repo/src/app.ts')?.filePath).to.equal('src/app.ts');
                expect(radar.getConflictForFile('/repo-wt-b/src/app.ts')?.filePath).to.equal('src/app.ts');

                // Untouched sibling and nested worktrees must NOT get false-positive decorations
                expect(radar.getConflictForFile('/repo-wt-c/src/app.ts')).to.be.undefined;
                expect(radar.provideFileDecoration(mockVscode.Uri.file('/repo-wt-c/src/app.ts') as any)).to.be.undefined;
                expect(radar.getConflictForFile('/repo/.worktrees/feat-c/src/app.ts')).to.be.undefined;
                expect(radar.provideFileDecoration(mockVscode.Uri.file('/repo/.worktrees/feat-c/src/app.ts') as any)).to.be.undefined;
            } finally {
                radar.dispose();
            }

            if (process.platform === 'darwin' || process.platform === 'win32') {
                const caseClusters = detectOverlappingFileTouches([
                    {
                        worktreePath: '/wt-1',
                        branchName: 'feat/a',
                        isMain: false,
                        files: [{ filePath: 'src/Utils.ts', status: 'M', dirty: true }]
                    },
                    {
                        worktreePath: '/wt-2',
                        branchName: 'feat/b',
                        isMain: false,
                        files: [{ filePath: 'src/utils.ts', status: 'M', dirty: true }]
                    }
                ]);
                expect(caseClusters).to.have.lengthOf(1);
                expect(caseClusters[0].touches).to.have.lengthOf(2);
            }
        });

        it('blocks path traversal and escaping symlinks in openDiffBetweenWorktrees', async () => {
            const fs = require('fs');
            const os = require('os');
            const path = require('path');
            const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-radar-escape-'));
            const wtA = path.join(tempRoot, 'wt-a');
            const wtB = path.join(tempRoot, 'wt-b');
            const outsideSecret = path.join(tempRoot, 'outside.txt');
            fs.mkdirSync(wtA, { recursive: true });
            fs.mkdirSync(wtB, { recursive: true });
            fs.writeFileSync(outsideSecret, 'SECRET=1\n', 'utf8');
            fs.symlinkSync(outsideSecret, path.join(wtA, 'link.txt'));
            fs.writeFileSync(path.join(wtB, 'link.txt'), 'ok\n', 'utf8');

            const radar = new WorktreeConflictRadar({
                getRepoRoot: async () => wtA,
                getActiveAgents: () => [],
                dispatchPrompt: async () => true
            });

            try {
                await (radar as any).openDiffBetweenWorktrees({
                    filePath: '../outside.txt',
                    severity: 'high',
                    touches: [
                        { worktreePath: wtA, branchName: 'main', isMain: true, status: 'M', dirty: true },
                        { worktreePath: wtB, branchName: 'feat/a', isMain: false, status: 'M', dirty: true }
                    ]
                });
                expect(mockState.executedCommands).to.be.empty;
                expect(mockState.lastWarningMessage?.message).to.include('escapes its worktree directory');

                resetMockState();
                await (radar as any).openDiffBetweenWorktrees({
                    filePath: 'link.txt',
                    severity: 'high',
                    touches: [
                        { worktreePath: wtA, branchName: 'main', isMain: true, status: 'M', dirty: true },
                        { worktreePath: wtB, branchName: 'feat/a', isMain: false, status: 'M', dirty: true }
                    ]
                });
                expect(mockState.executedCommands).to.be.empty;
                expect(mockState.lastWarningMessage?.message).to.include('escapes its worktree directory');
            } finally {
                radar.dispose();
                fs.rmSync(tempRoot, { recursive: true, force: true });
            }
        });
    });
});
