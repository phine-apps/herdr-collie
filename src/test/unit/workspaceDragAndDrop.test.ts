/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import { mockState, resetMockState, mockVscode } from '../helpers/mockVscode';
import {
    HerdrWorkspaceTreeItem,
    HerdrTabTreeItem,
    WorkspaceDragAndDropController,
    AutoSelectionState,
    resolveWorkspaceAutoSelection,
    resolveAgentAutoSelection
} from '../../workspaceDragAndDrop';
import { HerdrSocketClient } from '../../socketClient';

describe('WorkspaceDragAndDropController Unit Tests', () => {
    let mockItems: HerdrWorkspaceTreeItem[];
    let lastMoveCall: { workspaceIds: string[]; beforeWorkspaceId: string | null } | null = null;
    let isConnected = true;
    let reorderCallbackCalled = false;

    // Create a mock socket client
    const createMockSocketClient = () => {
        return {
            get isConnected() {
                return isConnected;
            },
            async moveWorkspaces(workspaceIds: string[], beforeWorkspaceId: string | null) {
                lastMoveCall = { workspaceIds, beforeWorkspaceId };
                return { success: true };
            }
        } as unknown as HerdrSocketClient;
    };

    beforeEach(() => {
        resetMockState();
        lastMoveCall = null;
        isConnected = true;
        reorderCallbackCalled = false;

        mockItems = [
            new HerdrWorkspaceTreeItem('WS 1', 'ws-1', mockVscode.TreeItemCollapsibleState.None),
            new HerdrWorkspaceTreeItem('WS 2', 'ws-2', mockVscode.TreeItemCollapsibleState.None),
            new HerdrWorkspaceTreeItem('WS 3', 'ws-3', mockVscode.TreeItemCollapsibleState.None)
        ];
    });

    it('sets dragMimeTypes and dropMimeTypes correctly', () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        expect(controller.dragMimeTypes).to.include('application/vnd.code.tree.herdr-collie.workspaces');
        expect(controller.dropMimeTypes).to.include('application/vnd.code.tree.herdr-collie.workspaces');
    });

    it('handleDrag sets source items into data transfer with correct mime type', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        const sources = [mockItems[0]];

        await controller.handleDrag(sources, dataTransfer as any, {} as any);

        const item = dataTransfer.get('application/vnd.code.tree.herdr-collie.workspaces');
        expect(item).to.exist;
        expect(item.value).to.deep.equal(sources);
    });

    it('handleDrop returns early when transfer item is missing', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        await controller.handleDrop(mockItems[1], dataTransfer as any, {} as any);

        expect(lastMoveCall).to.be.null;
        expect(reorderCallbackCalled).to.be.false;
    });

    it('handleDrop returns early when dropping onto oneself', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[0]]));

        await controller.handleDrop(mockItems[0], dataTransfer as any, {} as any);

        expect(lastMoveCall).to.be.null;
        expect(reorderCallbackCalled).to.be.false;
    });

    it('handleDrop reorders upwards: moving item 2 onto item 0 inserts before item 0', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[2]]));

        // Drag WS 3 (index 2) onto WS 1 (index 0)
        await controller.handleDrop(mockItems[0], dataTransfer as any, {} as any);

        expect(lastMoveCall).to.deep.equal({
            workspaceIds: ['ws-3'],
            beforeWorkspaceId: 'ws-1'
        });
        expect(reorderCallbackCalled).to.be.true;
    });

    it('handleDrop reorders downwards: moving item 0 onto item 1 inserts before item 2 (after item 1)', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[0]]));

        // Drag WS 1 (index 0) onto WS 2 (index 1)
        await controller.handleDrop(mockItems[1], dataTransfer as any, {} as any);

        expect(lastMoveCall).to.deep.equal({
            workspaceIds: ['ws-1'],
            beforeWorkspaceId: 'ws-3'
        });
        expect(reorderCallbackCalled).to.be.true;
    });

    it('handleDrop reorders downwards to the end: moving item 0 onto last item inserts before null', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[0]]));

        // Drag WS 1 (index 0) onto WS 3 (index 2, last item)
        await controller.handleDrop(mockItems[2], dataTransfer as any, {} as any);

        expect(lastMoveCall).to.deep.equal({
            workspaceIds: ['ws-1'],
            beforeWorkspaceId: null
        });
        expect(reorderCallbackCalled).to.be.true;
    });

    it('handleDrop on empty space (target undefined) moves item to the end', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[0]]));

        // Drop on undefined target (empty space at bottom)
        await controller.handleDrop(undefined, dataTransfer as any, {} as any);

        expect(lastMoveCall).to.deep.equal({
            workspaceIds: ['ws-1'],
            beforeWorkspaceId: null
        });
        expect(reorderCallbackCalled).to.be.true;
    });

    it('handleDrop on empty space does nothing if item is already at the end', async () => {
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[2]]));

        // Drop last item on undefined target
        await controller.handleDrop(undefined, dataTransfer as any, {} as any);

        expect(lastMoveCall).to.be.null;
        expect(reorderCallbackCalled).to.be.false;
    });

    it('handleDrop warns user when socket is not connected', async () => {
        isConnected = false;
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            createMockSocketClient(),
            () => { reorderCallbackCalled = true; }
        );

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[0]]));

        await controller.handleDrop(mockItems[1], dataTransfer as any, {} as any);

        expect(lastMoveCall).to.be.null;
        expect(mockState.lastWarningMessage?.message).to.include('Herdr socket is not connected');
    });

    it('updateSocketClient updates the active socket client instance', async () => {
        const initialClient = createMockSocketClient();
        const controller = new WorkspaceDragAndDropController(
            () => mockItems,
            initialClient
        );

        let newClientCall = false;
        const newClient = {
            isConnected: true,
            async moveWorkspaces() {
                newClientCall = true;
                return { success: true };
            }
        } as unknown as HerdrSocketClient;

        controller.updateSocketClient(newClient);

        const dataTransfer = new mockVscode.DataTransfer();
        dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([mockItems[0]]));

        await controller.handleDrop(mockItems[1], dataTransfer as any, {} as any);
        expect(newClientCall).to.be.true;
    });

    describe('HerdrWorkspaceTreeItem statusSignature & ID generation', () => {
        it('assigns rawId and uses it as default id when statusSignature is omitted', () => {
            const item = new HerdrWorkspaceTreeItem('WS 1', 'ws-1', mockVscode.TreeItemCollapsibleState.None);
            expect(item.rawId).to.equal('ws-1');
            expect(item.id).to.equal('ws-1');
        });

        it('incorporates statusSignature into id for dynamic re-rendering', () => {
            const idleItem = new HerdrWorkspaceTreeItem(
                '🟡 agy',
                'w2:p1',
                mockVscode.TreeItemCollapsibleState.None,
                'agent',
                undefined,
                undefined,
                false,
                false,
                false,
                'w2',
                'idle:🟡:normal'
            );
            expect(idleItem.rawId).to.equal('w2:p1');
            expect(idleItem.id).to.equal('w2:p1:idle:🟡:normal');

            const workingItem = new HerdrWorkspaceTreeItem(
                '🟢 agy',
                'w2:p1',
                mockVscode.TreeItemCollapsibleState.None,
                'agent',
                undefined,
                undefined,
                false,
                false,
                false,
                'w2',
                'working:🟢:normal'
            );
            expect(workingItem.rawId).to.equal('w2:p1');
            expect(workingItem.id).to.equal('w2:p1:working:🟢:normal');
            expect(idleItem.id).to.not.equal(workingItem.id);
        });

        it('reorders workspaces cleanly passing clean rawId to Herdr even with statusSignature in id', async () => {
            const statusItems = [
                new HerdrWorkspaceTreeItem('WS 1', 'ws-1', mockVscode.TreeItemCollapsibleState.None, 'workspace', undefined, undefined, false, true, false, undefined, 'agy 🟢:1'),
                new HerdrWorkspaceTreeItem('WS 2', 'ws-2', mockVscode.TreeItemCollapsibleState.None, 'workspace', undefined, undefined, false, false, false, undefined, 'none:0'),
                new HerdrWorkspaceTreeItem('WS 3', 'ws-3', mockVscode.TreeItemCollapsibleState.None, 'workspace', undefined, undefined, false, false, false, undefined, 'none:0')
            ];

            const controller = new WorkspaceDragAndDropController(
                () => statusItems,
                createMockSocketClient(),
                () => { reorderCallbackCalled = true; }
            );

            const dataTransfer = new mockVscode.DataTransfer();
            dataTransfer.set('application/vnd.code.tree.herdr-collie.workspaces', new mockVscode.DataTransferItem([statusItems[0]]));

            await controller.handleDrop(statusItems[1], dataTransfer as any, {} as any);

            expect(lastMoveCall).to.deep.equal({
                workspaceIds: ['ws-1'],
                beforeWorkspaceId: 'ws-3'
            });
            expect(reorderCallbackCalled).to.be.true;
        });
    });

    describe('Stable TreeItem IDs & Auto-Selection Preservation', () => {
        it('keeps HerdrTabTreeItem id stable regardless of tab focus state', () => {
            const unfocused = new HerdrTabTreeItem('Tab 1', 'tab-1', 'ws-1', false, 2);
            const focused = new HerdrTabTreeItem('Tab 1', 'tab-1', 'ws-1', true, 2);
            expect(unfocused.id).to.equal('ws-1:tab-1');
            expect(focused.id).to.equal('ws-1:tab-1');
        });

        it('preserves user manual workspace selection across refreshes while Herdr focus is unchanged', () => {
            const state: AutoSelectionState = {};
            const ws1 = new HerdrWorkspaceTreeItem('WS 1', 'ws-1', mockVscode.TreeItemCollapsibleState.Expanded, 'workspace', '/repo/1', undefined, false, true);
            const ws2 = new HerdrWorkspaceTreeItem('WS 2', 'ws-2', mockVscode.TreeItemCollapsibleState.Collapsed, 'workspace', '/repo/2', undefined, false, false);

            // Initial load with no selection -> reveals focused ws-1
            const initial = resolveWorkspaceAutoSelection([ws1, ws2], undefined, state);
            expect(initial.target?.rawId).to.equal('ws-1');
            expect(initial.focusChanged).to.be.false;

            // User clicks ws-2 in the tree view, and an unrelated status update triggers refresh while ws-1 stays focused
            const afterStatusEvent = resolveWorkspaceAutoSelection([ws1, ws2], ws2, state);
            expect(afterStatusEvent.target).to.be.undefined;
            expect(afterStatusEvent.focusChanged).to.be.false;

            // Herdr focus switches to ws-2 (or another workspace ws-3) -> selection syncs to new focused workspace
            const ws1Unfocused = new HerdrWorkspaceTreeItem('WS 1', 'ws-1', mockVscode.TreeItemCollapsibleState.Expanded, 'workspace', '/repo/1', undefined, false, false);
            const ws2Focused = new HerdrWorkspaceTreeItem('WS 2', 'ws-2', mockVscode.TreeItemCollapsibleState.Collapsed, 'workspace', '/repo/2', undefined, false, true);
            const afterFocusMove = resolveWorkspaceAutoSelection([ws1Unfocused, ws2Focused], ws1Unfocused, state);
            expect(afterFocusMove.target?.rawId).to.equal('ws-2');
            expect(afterFocusMove.focusChanged).to.be.true;

            // If previously selected workspace disappears -> falls back to focused workspace
            const afterRemoval = resolveWorkspaceAutoSelection([ws1], ws2Focused, { lastFocusedWorkspaceId: 'ws-1' });
            expect(afterRemoval.target?.rawId).to.equal('ws-1');
        });

        it('preserves user manual agent selection unless selected agent vanishes or workspace focus changed', () => {
            const ws1 = new HerdrWorkspaceTreeItem('WS 1', 'ws-1', mockVscode.TreeItemCollapsibleState.None, 'workspace', '/repo/1', undefined, false, true);
            const a1 = new HerdrWorkspaceTreeItem('claude', 'a1', mockVscode.TreeItemCollapsibleState.None, 'agent', '/repo/1', undefined, false, false, false, 'ws-1');
            const a2 = new HerdrWorkspaceTreeItem('codex', 'a2', mockVscode.TreeItemCollapsibleState.None, 'agent', '/repo/2', undefined, false, false, false, 'ws-2');

            // Initial with no selection -> picks a1 matching ws-1
            expect(resolveAgentAutoSelection([a1, a2], ws1, undefined, false)?.rawId).to.equal('a1');

            // User selects a2 intentionally and focus did not change -> keep a2
            expect(resolveAgentAutoSelection([a1, a2], ws1, a2, false)).to.be.undefined;

            // Workspace focus moved to ws-1 -> reveal matching a1
            expect(resolveAgentAutoSelection([a1, a2], ws1, a2, true)?.rawId).to.equal('a1');
        });
    });

    describe('WorkspaceDragAndDropController non-contiguous multi-select drop to end', () => {
        it('moves non-contiguous selection including the last item to the end instead of ignoring the drop', async () => {
            const ws1 = new HerdrWorkspaceTreeItem('WS 1', 'ws-1', mockVscode.TreeItemCollapsibleState.None);
            const ws2 = new HerdrWorkspaceTreeItem('WS 2', 'ws-2', mockVscode.TreeItemCollapsibleState.None);
            const ws3 = new HerdrWorkspaceTreeItem('WS 3', 'ws-3', mockVscode.TreeItemCollapsibleState.None);
            const moves: Array<{ ids: string[]; before: string | null }> = [];
            const mockSocket: any = {
                isConnected: true,
                moveWorkspaces: async (ids: string[], before: string | null) => {
                    moves.push({ ids, before });
                }
            };
            const controller = new WorkspaceDragAndDropController(() => [ws1, ws2, ws3], mockSocket);

            const makeTransfer = (items: HerdrWorkspaceTreeItem[]) => ({
                get: (mime: string) => mime === 'application/vnd.code.tree.herdr-collie.workspaces'
                    ? { value: items }
                    : undefined
            }) as any;

            // Non-contiguous [ws-1, ws-3] dropped at end -> must move to end
            await controller.handleDrop(undefined, makeTransfer([ws1, ws3]), {} as any);
            expect(moves).to.deep.equal([{ ids: ['ws-1', 'ws-3'], before: null }]);

            // Contiguous trailing [ws-2, ws-3] dropped at end -> no-op
            await controller.handleDrop(undefined, makeTransfer([ws2, ws3]), {} as any);
            expect(moves).to.have.lengthOf(1);
        });
    });

    describe('resolveAgentAutoSelection symlink matching', () => {
        it('matches agent and workspace across symlink aliases when workspaceId is absent', () => {
            const fs = require('fs');
            const os = require('os');
            const path = require('path');
            const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collie-dnd-sym-'));
            const realDir = path.join(tempRoot, 'real');
            const linkDir = path.join(tempRoot, 'link');
            fs.mkdirSync(realDir, { recursive: true });
            fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : undefined);

            try {
                const ws = new HerdrWorkspaceTreeItem('WS', 'ws-1', mockVscode.TreeItemCollapsibleState.None, 'workspace', linkDir, undefined, false, true);
                const agent = new HerdrWorkspaceTreeItem('claude', 'a1', mockVscode.TreeItemCollapsibleState.None, 'agent', realDir);
                expect(resolveAgentAutoSelection([agent], ws, undefined, false)?.rawId).to.equal('a1');
            } finally {
                fs.rmSync(tempRoot, { recursive: true, force: true });
            }
        });
    });

    describe('WorkspaceDragAndDropController favorite group boundaries', () => {
        const makeTransfer = (items: HerdrWorkspaceTreeItem[]) => ({
            get: (mime: string) => mime === 'application/vnd.code.tree.herdr-collie.workspaces'
                ? { value: items }
                : undefined
        }) as any;

        it('reorders within favorites without leaking non-favorite IDs on downward drop', async () => {
            const fav1 = new HerdrWorkspaceTreeItem('Fav 1', 'w3', mockVscode.TreeItemCollapsibleState.None, 'favoriteWorkspace', undefined, undefined, false, false, false, undefined, undefined, undefined, true);
            const fav2 = new HerdrWorkspaceTreeItem('Fav 2', 'w4', mockVscode.TreeItemCollapsibleState.None, 'favoriteWorkspace', undefined, undefined, false, false, false, undefined, undefined, undefined, true);
            const reg1 = new HerdrWorkspaceTreeItem('Reg 1', 'w1', mockVscode.TreeItemCollapsibleState.None, 'workspace');
            const reg2 = new HerdrWorkspaceTreeItem('Reg 2', 'w2', mockVscode.TreeItemCollapsibleState.None, 'workspace');

            const moves: Array<{ ids: string[]; before: string | null }> = [];
            const mockSocket: any = {
                isConnected: true,
                moveWorkspaces: async (ids: string[], before: string | null) => {
                    moves.push({ ids, before });
                }
            };
            const controller = new WorkspaceDragAndDropController(() => [fav1, fav2, reg1, reg2], mockSocket);

            // Downward drop of fav1 onto last favorite fav2 -> must pass before = null (NOT 'w1')
            await controller.handleDrop(fav2, makeTransfer([fav1]), {} as any);
            expect(moves).to.deep.equal([{ ids: ['w3'], before: null }]);

            // Upward drop of fav2 onto fav1 -> before = 'w3'
            await controller.handleDrop(fav1, makeTransfer([fav2]), {} as any);
            expect(moves[1]).to.deep.equal({ ids: ['w4'], before: 'w3' });

            // Downward drop of reg1 onto reg2 -> before = null
            await controller.handleDrop(reg2, makeTransfer([reg1]), {} as any);
            expect(moves[2]).to.deep.equal({ ids: ['w1'], before: null });
        });

        it('blocks cross-group drops, mixed-group drags, and dropping favorites onto empty space below non-favorites', async () => {
            const fav1 = new HerdrWorkspaceTreeItem('Fav 1', 'w3', mockVscode.TreeItemCollapsibleState.None, 'favoriteWorkspace', undefined, undefined, false, false, false, undefined, undefined, undefined, true);
            const reg1 = new HerdrWorkspaceTreeItem('Reg 1', 'w1', mockVscode.TreeItemCollapsibleState.None, 'workspace');
            const reg2 = new HerdrWorkspaceTreeItem('Reg 2', 'w2', mockVscode.TreeItemCollapsibleState.None, 'workspace');

            const moves: Array<{ ids: string[]; before: string | null }> = [];
            const mockSocket: any = {
                isConnected: true,
                moveWorkspaces: async (ids: string[], before: string | null) => {
                    moves.push({ ids, before });
                }
            };
            const controller = new WorkspaceDragAndDropController(() => [fav1, reg1, reg2], mockSocket);

            // Cross-group: non-favorite onto favorite
            await controller.handleDrop(fav1, makeTransfer([reg1]), {} as any);
            // Cross-group: favorite onto non-favorite
            await controller.handleDrop(reg1, makeTransfer([fav1]), {} as any);
            // Mixed-group multi-select
            await controller.handleDrop(reg2, makeTransfer([fav1, reg1]), {} as any);
            // Favorite dropped on empty space below non-favorites
            await controller.handleDrop(undefined, makeTransfer([fav1]), {} as any);

            expect(moves).to.be.empty;

            // Regular item dropped on empty space below list still moves to end
            await controller.handleDrop(undefined, makeTransfer([reg1]), {} as any);
            expect(moves).to.deep.equal([{ ids: ['w1'], before: null }]);
        });
    });
});
