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
import { createTerminalBridge } from '../../herdrBridge';
import { HerdrTerminalLinkProvider } from '../../terminalLinkProvider';
import { HerdrSessionSnapshot } from '../../socketClient';

describe('Terminal Link Provider End-to-End Integration Tests', () => {
    let tempRoot: string;
    let mainRepoDir: string;
    let worktreeDir: string;
    let origWindowTerminals: PropertyDescriptor | undefined;

    beforeEach(() => {
        resetMockState();
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-link-int-'));
        mainRepoDir = path.join(tempRoot, 'main-repo');
        worktreeDir = path.join(tempRoot, 'wt-auth');

        fs.mkdirSync(path.join(mainRepoDir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(worktreeDir, 'docs'), { recursive: true });

        fs.writeFileSync(path.join(mainRepoDir, 'src', 'index.ts'), 'export const main = true;\n');
        fs.writeFileSync(path.join(mainRepoDir, 'src', 'only-main.ts'), 'export const onlyMain = 1;\n');
        fs.writeFileSync(path.join(worktreeDir, 'src', 'index.ts'), 'export const auth = true;\nexport const line2 = 2;\n');
        fs.writeFileSync(path.join(worktreeDir, 'docs', 'auth-plan.md'), '# Auth Plan\nStep 1\nStep 2\n');

        origWindowTerminals = Object.getOwnPropertyDescriptor(mockVscode.window, 'terminals');
        Object.defineProperty(mockVscode.window, 'terminals', { configurable: true, get: () => [] });
    });

    afterEach(() => {
        if (origWindowTerminals) {
            Object.defineProperty(mockVscode.window, 'terminals', origWindowTerminals);
        } else {
            delete (mockVscode.window as any).terminals;
        }
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    it('resolves worktree foreground_cwd first, falls back to sibling pane, and opens file at exact line/column', async () => {
        const bridge = createTerminalBridge(() => {});
        let activeSession = 'vscode';
        const snapshot: HerdrSessionSnapshot = {
            focused_workspace_id: 'ws-auth',
            focused_tab_id: 'tab-1',
            focused_pane_id: 'pane-auth',
            workspaces: [
                { workspace_id: 'ws-main', label: 'main' },
                { workspace_id: 'ws-auth', label: 'wt-auth', focused: true }
            ],
            panes: [
                {
                    pane_id: 'pane-auth',
                    workspace_id: 'ws-auth',
                    tab_id: 'tab-1',
                    cwd: mainRepoDir,
                    foreground_cwd: worktreeDir,
                    focused: true
                },
                {
                    pane_id: 'pane-main',
                    workspace_id: 'ws-main',
                    tab_id: 'tab-2',
                    cwd: mainRepoDir
                }
            ]
        };

        const provider = new HerdrTerminalLinkProvider({
            getSocketClient: () => ({
                isConnected: true,
                getSnapshot: async () => snapshot
            } as any),
            getActiveSession: () => activeSession,
            isManagedTerminal: (t) => bridge.isManagedTerminal(t)
        });

        const herdrTerminal = { name: 'Herdr (vscode)', exitStatus: undefined } as any;

        // Same relative path exists in both mainRepoDir and worktreeDir -> focused pane foreground_cwd wins
        const authLinks = await provider.provideTerminalLinks({
            line: 'Error at src/index.ts:2:14 (see [plan](docs/auth-plan.md#L3))',
            terminal: herdrTerminal
        } as any);

        expect(authLinks).to.have.lengthOf(2);
        expect(authLinks[0].filePath).to.equal(path.join(worktreeDir, 'src', 'index.ts'));
        expect(authLinks[0].line).to.equal(2);
        expect(authLinks[0].column).to.equal(14);
        expect(authLinks[1].filePath).to.equal(path.join(worktreeDir, 'docs', 'auth-plan.md'));
        expect(authLinks[1].line).to.equal(3);

        await provider.handleTerminalLink(authLinks[0]);
        expect(mockState.shownDocuments).to.have.lengthOf(1);
        expect(mockState.shownDocuments[0].uri.fsPath).to.equal(path.join(worktreeDir, 'src', 'index.ts'));
        expect(mockState.activeTextEditor.selection.start.line).to.equal(1);
        expect(mockState.activeTextEditor.selection.start.character).to.equal(13);

        // File only exists in sibling pane cwd -> resolves via fallback
        const fallbackLinks = await provider.provideTerminalLinks({
            line: 'Check src/only-main.ts',
            terminal: herdrTerminal
        } as any);
        expect(fallbackLinks).to.have.lengthOf(1);
        expect(fallbackLinks[0].filePath).to.equal(path.join(mainRepoDir, 'src', 'only-main.ts'));

        bridge.dispose();
    });

    it('isolates links across active session switches including legacy default titles', async () => {
        const bridge = createTerminalBridge(() => {});
        let activeSession = 'default';
        const snapshot: HerdrSessionSnapshot = {
            focused_pane_id: 'pane-1',
            panes: [{ pane_id: 'pane-1', workspace_id: 'ws-1', cwd: worktreeDir, focused: true }]
        };

        const provider = new HerdrTerminalLinkProvider({
            getSocketClient: () => ({
                isConnected: true,
                getSnapshot: async () => snapshot
            } as any),
            getActiveSession: () => activeSession,
            isManagedTerminal: (t) => bridge.isManagedTerminal(t)
        });

        const legacyDefaultTerminal = { name: 'Herdr Workspace: wt-auth', exitStatus: undefined } as any;
        const vscodeSessionTerminal = { name: 'Herdr (vscode)', exitStatus: undefined } as any;

        // While activeSession === 'default', legacy default title matches and 'vscode' does not
        const defaultMatches = await provider.provideTerminalLinks({
            line: 'Edit docs/auth-plan.md',
            terminal: legacyDefaultTerminal
        } as any);
        expect(defaultMatches).to.have.lengthOf(1);

        const mismatchedVscode = await provider.provideTerminalLinks({
            line: 'Edit docs/auth-plan.md',
            terminal: vscodeSessionTerminal
        } as any);
        expect(mismatchedVscode).to.be.empty;

        // After switching active session to 'vscode', isolation flips
        activeSession = 'vscode';
        const staleDefault = await provider.provideTerminalLinks({
            line: 'Edit docs/auth-plan.md',
            terminal: legacyDefaultTerminal
        } as any);
        expect(staleDefault).to.be.empty;

        const activeVscode = await provider.provideTerminalLinks({
            line: 'Edit docs/auth-plan.md',
            terminal: vscodeSessionTerminal
        } as any);
        expect(activeVscode).to.have.lengthOf(1);

        bridge.dispose();
    });

    it('aborts cleanly when CancellationToken cancels before or during snapshot fetch', async () => {
        let resolveSnapshot!: (snap: HerdrSessionSnapshot) => void;
        const pendingSnapshot = new Promise<HerdrSessionSnapshot>(resolve => {
            resolveSnapshot = resolve;
        });

        const provider = new HerdrTerminalLinkProvider({
            getSocketClient: () => ({
                isConnected: true,
                getSnapshot: () => pendingSnapshot
            } as any),
            getActiveSession: () => 'vscode'
        });

        const terminal = { name: 'Herdr (vscode)', exitStatus: undefined } as any;
        const token = { isCancellationRequested: false };

        const linkPromise = provider.provideTerminalLinks({
            line: 'Open docs/auth-plan.md',
            terminal
        } as any, token as any);

        token.isCancellationRequested = true;
        resolveSnapshot({
            focused_pane_id: 'pane-1',
            panes: [{ pane_id: 'pane-1', workspace_id: 'ws-1', cwd: worktreeDir, focused: true }]
        });

        const links = await linkPromise;
        expect(links).to.be.empty;
    });
});
