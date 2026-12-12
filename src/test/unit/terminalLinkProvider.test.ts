/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import '../helpers/mockVscode'; // Must be first to install global mock
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mockState, mockVscode, resetMockState } from '../helpers/mockVscode';
import { HerdrSessionSnapshot } from '../../socketClient';
import {
    HerdrTerminalLinkProvider,
    HerdrTerminalLink,
    extractPathCandidatesFromLine,
    extractSessionFromTerminalName
} from '../../terminalLinkProvider';

describe('HerdrTerminalLinkProvider Unit Tests', () => {
    let tempRoot: string;
    let workspaceA: string;
    let workspaceB: string;
    let originalOpenTextDocument: any;

    beforeEach(() => {
        resetMockState();
        originalOpenTextDocument = mockVscode.workspace.openTextDocument;
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-link-test-'));
        workspaceA = path.join(tempRoot, 'workspace-a');
        workspaceB = path.join(tempRoot, 'workspace-b');
        fs.mkdirSync(path.join(workspaceA, 'docs'), { recursive: true });
        fs.mkdirSync(path.join(workspaceA, 'src'), { recursive: true });
        fs.mkdirSync(path.join(workspaceB, 'docs'), { recursive: true });

        fs.writeFileSync(path.join(workspaceA, 'README.md'), '# Workspace A\nline 2\nline 3\n');
        fs.writeFileSync(path.join(workspaceA, 'docs', 'spec.md'), '# Spec A\nsection 1\nsection 2\n');
        fs.writeFileSync(path.join(workspaceA, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 2;\n');
        fs.writeFileSync(path.join(workspaceB, 'README.md'), '# Workspace B\n');
        fs.writeFileSync(path.join(workspaceB, 'docs', 'other.md'), '# Other B\n');
    });

    afterEach(() => {
        mockVscode.workspace.openTextDocument = originalOpenTextDocument;
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    function createProvider(options: {
        snapshot?: HerdrSessionSnapshot | null;
        getSnapshot?: () => Promise<HerdrSessionSnapshot | null>;
        isConnected?: boolean;
        activeSession?: string;
        isManagedTerminal?: (terminal: any) => boolean;
    } = {}) {
        const activeSession = options.activeSession ?? 'vscode';
        const client = {
            ...(options.isConnected !== undefined ? { isConnected: options.isConnected } : {}),
            getSnapshot: options.getSnapshot ?? (async () => options.snapshot ?? null)
        };
        return new HerdrTerminalLinkProvider({
            getSocketClient: () => client as any,
            getActiveSession: () => activeSession,
            isManagedTerminal: options.isManagedTerminal
        });
    }

    function makeTerminal(name: string) {
        return { name, exitStatus: undefined } as any;
    }

    describe('extractPathCandidatesFromLine', () => {
        it('extracts relative paths, line/col suffixes, and #L fragments without surrounding delimiters', () => {
            const line = 'Check `docs/spec.md:12:4` and (src/app.ts#L2) or "README.md"';
            const candidates = extractPathCandidatesFromLine(line);

            expect(candidates.map(c => ({
                displayText: line.slice(c.startIndex, c.startIndex + c.length),
                rawPath: c.rawPath,
                line: c.line,
                column: c.column
            }))).to.deep.equal([
                { displayText: 'docs/spec.md:12:4', rawPath: 'docs/spec.md', line: 12, column: 4 },
                { displayText: 'src/app.ts#L2', rawPath: 'src/app.ts', line: 2, column: undefined },
                { displayText: 'README.md', rawPath: 'README.md', line: undefined, column: undefined }
            ]);
        });

        it('extracts target from markdown link with spaces and preserves bracketed route segments', () => {
            const line = 'Open [View Spec](docs/spec.md#L2) and src/pages/[id].tsx:10';
            const candidates = extractPathCandidatesFromLine(line);

            expect(candidates.map(c => ({
                displayText: line.slice(c.startIndex, c.startIndex + c.length),
                rawPath: c.rawPath,
                line: c.line
            }))).to.deep.equal([
                { displayText: 'docs/spec.md#L2', rawPath: 'docs/spec.md', line: 2 },
                { displayText: 'src/pages/[id].tsx:10', rawPath: 'src/pages/[id].tsx', line: 10 }
            ]);
        });

        it('ignores HTTP/HTTPS and file:// URLs', () => {
            const line = 'See https://example.com/docs/spec.md and file:///tmp/README.md';
            const candidates = extractPathCandidatesFromLine(line);
            expect(candidates).to.deep.equal([]);
        });

        it('strips unbalanced trailing delimiters in multi-word phrases and handles punctuated markdown links', () => {
            const line = '(see docs/spec.md), "see README.md", `see docs/spec.md`, See [spec](docs/spec.md). and [View Spec ](src/app.ts#L2)';
            const candidates = extractPathCandidatesFromLine(line);

            expect(candidates.map(c => ({
                displayText: line.slice(c.startIndex, c.startIndex + c.length),
                rawPath: c.rawPath,
                line: c.line
            }))).to.deep.equal([
                { displayText: 'docs/spec.md', rawPath: 'docs/spec.md', line: undefined },
                { displayText: 'README.md', rawPath: 'README.md', line: undefined },
                { displayText: 'docs/spec.md', rawPath: 'docs/spec.md', line: undefined },
                { displayText: 'docs/spec.md', rawPath: 'docs/spec.md', line: undefined },
                { displayText: 'src/app.ts#L2', rawPath: 'src/app.ts', line: 2 }
            ]);
        });

        it('extracts file and line/col from grep/rg lines without whitespace after colon', () => {
            const line = 'src/app.ts:2:5:export const b = 2;';
            const candidates = extractPathCandidatesFromLine(line);

            expect(candidates).to.deep.equal([
                {
                    startIndex: 0,
                    length: 'src/app.ts:2:5'.length,
                    rawPath: 'src/app.ts',
                    line: 2,
                    column: 5
                }
            ]);
        });

        it('extracts both line and column from #L<line>C<col> fragments', () => {
            const line = 'Inspect src/app.ts#L12C7 for details';
            const candidates = extractPathCandidatesFromLine(line);

            expect(candidates).to.deep.equal([
                {
                    startIndex: 'Inspect '.length,
                    length: 'src/app.ts#L12C7'.length,
                    rawPath: 'src/app.ts',
                    line: 12,
                    column: 7
                }
            ]);
        });
    });

    describe('provideTerminalLinks', () => {
        it('returns empty array for non-Herdr terminals', async () => {
            const provider = createProvider({
                snapshot: {
                    focused_pane_id: 'p1',
                    panes: [{ pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA, focused: true }]
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'See docs/spec.md',
                terminal: makeTerminal('zsh')
            } as any);

            expect(links).to.deep.equal([]);
        });

        it('matches extension-managed terminals via isManagedTerminal and expands ~/ paths', async () => {
            const homeDir = path.join(tempRoot, 'home');
            fs.mkdirSync(path.join(homeDir, 'notes'), { recursive: true });
            const homeNote = path.join(homeDir, 'notes', 'todo.md');
            fs.writeFileSync(homeNote, '# Todo\n');

            const provider = new HerdrTerminalLinkProvider({
                getSocketClient: () => ({
                    getSnapshot: async () => ({
                        focused_pane_id: 'p1',
                        panes: [{ pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA, focused: true }]
                    })
                } as any),
                getActiveSession: () => 'vscode',
                isManagedTerminal: () => true,
                homedir: homeDir
            });

            const links = await provider.provideTerminalLinks({
                line: 'Read ~/notes/todo.md',
                terminal: makeTerminal('custom-shell')
            } as any);

            expect(links).to.have.lengthOf(1);
            expect(links[0].filePath).to.equal(homeNote);
        });

        it('returns empty array when Herdr terminal belongs to a different session (including legacy default titles)', async () => {
            expect(extractSessionFromTerminalName('Herdr')).to.equal('default');
            expect(extractSessionFromTerminalName('Herdr Workspace: app')).to.equal('default');
            expect(extractSessionFromTerminalName('Herdr Agent: claude')).to.equal('default');
            expect(extractSessionFromTerminalName('Herdr (vscode)')).to.equal('vscode');
            expect(extractSessionFromTerminalName('Herdr Workspace (work): app')).to.equal('work');
            expect(extractSessionFromTerminalName('Herdr Agent (ops): claude')).to.equal('ops');
            expect(extractSessionFromTerminalName('zsh')).to.be.undefined;

            const provider = createProvider({
                activeSession: 'vscode',
                snapshot: {
                    focused_pane_id: 'p1',
                    panes: [{ pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA, focused: true }]
                }
            });

            for (const title of ['Herdr (other)', 'Herdr', 'Herdr Workspace: app', 'Herdr Agent: claude']) {
                const links = await provider.provideTerminalLinks({
                    line: 'See docs/spec.md',
                    terminal: makeTerminal(title)
                } as any);
                expect(links, `expected empty links for ${title}`).to.deep.equal([]);
            }

            const defaultProvider = createProvider({
                activeSession: 'default',
                snapshot: {
                    focused_pane_id: 'p1',
                    panes: [{ pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA, focused: true }]
                }
            });
            const defaultLinks = await defaultProvider.provideTerminalLinks({
                line: 'See docs/spec.md',
                terminal: makeTerminal('Herdr Workspace: app')
            } as any);
            expect(defaultLinks).to.have.lengthOf(1);
        });

        it('returns empty array when workspace trust is denied', async () => {
            mockVscode.workspace.isTrusted = false;
            const provider = createProvider({
                snapshot: {
                    focused_pane_id: 'p1',
                    panes: [{ pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA, focused: true }]
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'See docs/spec.md',
                terminal: makeTerminal('Herdr (vscode)')
            } as any);

            expect(links).to.deep.equal([]);
        });

        it('resolves relative file paths against focused pane foreground_cwd over cwd', async () => {
            const provider = createProvider({
                activeSession: 'default',
                snapshot: {
                    focused_pane_id: 'p1',
                    panes: [{
                        pane_id: 'p1',
                        workspace_id: 'w1',
                        cwd: workspaceB,
                        foreground_cwd: workspaceA,
                        focused: true
                    }]
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'Updated `docs/spec.md:2:3`',
                terminal: makeTerminal('Herdr')
            } as any);

            expect(links).to.have.lengthOf(1);
            expect(links[0].filePath).to.equal(path.join(workspaceA, 'docs', 'spec.md'));
            expect(links[0].line).to.equal(2);
            expect(links[0].column).to.equal(3);
            expect(links[0].startIndex).to.equal('Updated `'.length);
            expect(links[0].length).to.equal('docs/spec.md:2:3'.length);
        });

        it('prefers focused pane when same filename exists in multiple panes', async () => {
            const provider = createProvider({
                snapshot: {
                    focused_pane_id: 'p2',
                    panes: [
                        { pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA },
                        { pane_id: 'p2', workspace_id: 'w2', cwd: workspaceB, focused: true }
                    ]
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'Read README.md',
                terminal: makeTerminal('Herdr (vscode)')
            } as any);

            expect(links).to.have.lengthOf(1);
            expect(links[0].filePath).to.equal(path.join(workspaceB, 'README.md'));
        });

        it('falls back to sibling pane cwd in same snapshot when file is absent in focused pane', async () => {
            const provider = createProvider({
                snapshot: {
                    focused_pane_id: 'p1',
                    panes: [
                        { pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', cwd: workspaceA, focused: true },
                        { pane_id: 'p2', workspace_id: 'w2', tab_id: 't1', cwd: workspaceB }
                    ]
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'See docs/other.md',
                terminal: makeTerminal('Herdr (vscode)')
            } as any);

            expect(links).to.have.lengthOf(1);
            expect(links[0].filePath).to.equal(path.join(workspaceB, 'docs', 'other.md'));
        });

        it('ignores directories and non-existent files', async () => {
            const provider = createProvider({
                snapshot: {
                    focused_pane_id: 'p1',
                    panes: [{ pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA, focused: true }]
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'Check docs/ and docs/missing.md',
                terminal: makeTerminal('Herdr (vscode)')
            } as any);

            expect(links).to.deep.equal([]);
        });

        it('returns empty array gracefully when snapshot fails or is unavailable', async () => {
            const provider = createProvider({
                getSnapshot: async () => {
                    throw new Error('socket disconnected');
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'See docs/spec.md',
                terminal: makeTerminal('Herdr (vscode)')
            } as any);

            expect(links).to.deep.equal([]);
        });

        it('skips getSnapshot when socketClient is disconnected', async () => {
            let getSnapshotCalls = 0;
            const provider = createProvider({
                isConnected: false,
                getSnapshot: async () => {
                    getSnapshotCalls++;
                    return {
                        focused_pane_id: 'p1',
                        panes: [{ pane_id: 'p1', workspace_id: 'w1', cwd: workspaceA, focused: true }]
                    };
                }
            });

            const links = await provider.provideTerminalLinks({
                line: 'See docs/spec.md',
                terminal: makeTerminal('Herdr (vscode)')
            } as any);

            expect(links).to.deep.equal([]);
            expect(getSnapshotCalls).to.equal(0);
        });
    });

    describe('handleTerminalLink', () => {
        it('opens the target file directly in the editor with selection when line is present', async () => {
            const targetPath = path.join(workspaceA, 'src', 'app.ts');
            const provider = createProvider();
            const link: HerdrTerminalLink = {
                startIndex: 0,
                length: 13,
                tooltip: 'Open in editor',
                filePath: targetPath,
                line: 2,
                column: 8
            };

            await provider.handleTerminalLink(link);

            expect(mockState.shownDocuments).to.have.lengthOf(1);
            expect(mockState.shownDocuments[0].uri.fsPath).to.equal(targetPath);
            expect(mockState.activeTextEditor.selection.start.line).to.equal(1);
            expect(mockState.activeTextEditor.selection.start.character).to.equal(7);
        });

        it('falls back to vscode.open when openTextDocument rejects for binary files', async () => {
            const binaryPath = path.join(workspaceA, 'image.png');
            fs.writeFileSync(binaryPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

            mockVscode.workspace.openTextDocument = async () => {
                throw new Error('File seems to be binary and cannot be opened as text');
            };

            const provider = createProvider();
            await provider.handleTerminalLink({
                startIndex: 0,
                length: 9,
                filePath: binaryPath
            });

            expect(mockState.executedCommands).to.have.lengthOf(1);
            expect(mockState.executedCommands[0].command).to.equal('vscode.open');
            expect(mockState.executedCommands[0].args[0].fsPath).to.equal(binaryPath);
        });

        it('shows a warning instead of throwing when target file no longer exists', async () => {
            const missingPath = path.join(workspaceA, 'deleted.md');
            const provider = createProvider();

            await provider.handleTerminalLink({
                startIndex: 0,
                length: 10,
                filePath: missingPath
            });

            expect(mockState.shownDocuments).to.have.lengthOf(0);
            expect(mockState.lastWarningMessage?.message).to.include(missingPath);
        });

        it('does not open file when workspace is untrusted', async () => {
            mockVscode.workspace.isTrusted = false;
            const targetPath = path.join(workspaceA, 'README.md');
            const provider = createProvider();

            await provider.handleTerminalLink({
                startIndex: 0,
                length: 9,
                filePath: targetPath
            });

            expect(mockState.shownDocuments).to.have.lengthOf(0);
        });
    });
});
