/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import { ParsedAgent } from '../../parsers';
import { HerdrSessionSnapshot } from '../../socketClient';
import {
    ECHO_SUPPRESSION_MS,
    extractSnapshotFocusTarget,
    FOCUS_SETTLE_DELAY_MS,
    FocusHistory,
    FocusHistoryCoordinator,
    FocusHistoryTarget,
    MAX_HISTORY_ENTRIES,
    WORKSPACE_AFFINITY_MS
} from '../../focusHistory';

function makeAgent(id: string, overrides: Partial<ParsedAgent> = {}): ParsedAgent {
    return {
        id,
        name: `agent-${id}`,
        status: 'working',
        statusType: 'working',
        statusIcon: '🟢',
        isWorking: true,
        isBlocked: false,
        workspaceId: id.includes(':') ? id.split(':')[0] : 'ws-1',
        workspaceLabel: 'app',
        ...overrides
    };
}

function makeTarget(
    target: string,
    overrides: Partial<FocusHistoryTarget> = {}
): FocusHistoryTarget {
    return {
        sessionName: 'vscode',
        target,
        isAgent: true,
        displayLabel: target,
        workspaceId: target.includes(':') ? target.split(':')[0] : undefined,
        ...overrides
    };
}

describe('FocusHistory Unit Tests', () => {
    let history: FocusHistory;

    beforeEach(() => {
        history = new FocusHistory();
    });

    it('exports the expected specification timing and capacity constants', () => {
        expect(MAX_HISTORY_ENTRIES).to.equal(50);
        expect(FOCUS_SETTLE_DELAY_MS).to.equal(250);
        expect(WORKSPACE_AFFINITY_MS).to.equal(1000);
        expect(ECHO_SUPPRESSION_MS).to.equal(800);
    });

    describe('recordCollieAttach and stack invariants', () => {
        it('returns empty summary for uninitialized sessions', () => {
            expect(history.getEntries('vscode')).to.deep.equal([]);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: false,
                length: 0,
                cursor: -1
            });
        });

        it('validates target, workspaceId, and tabId and rejects empty or unsafe IDs', () => {
            const invalidTargets: FocusHistoryTarget[] = [
                makeTarget(''),
                makeTarget('   '),
                makeTarget('-evil'),
                makeTarget('--option'),
                makeTarget('../x'),
                makeTarget('ws-1/../p1'),
                makeTarget('ws-1/p1'),
                makeTarget('id;rm -rf'),
                makeTarget('id with space'),
                makeTarget('ws-1:p1', { workspaceId: '-evil-ws' }),
                makeTarget('ws-1:p1', { workspaceId: '../ws' }),
                makeTarget('ws-1', { isAgent: false, tabId: '--evil-tab' }),
                makeTarget('ws-1', { isAgent: false, tabId: '../tab' })
            ];

            for (const target of invalidTargets) {
                expect(history.recordCollieAttach(target, 1000)).to.equal(false);
            }
            expect(history.getEntries('vscode')).to.deep.equal([]);
        });

        it('deduplicates consecutive identical targets and enriches placeholder labels', () => {
            expect(history.recordCollieAttach(
                makeTarget('ws-1:p1', { displayLabel: 'ws-1:p1', workspaceId: undefined }),
                1000
            )).to.equal(true);
            expect(history.recordCollieAttach(
                makeTarget('ws-1:p1', { displayLabel: 'Claude [app]', workspaceId: 'ws-1' }),
                1100
            )).to.equal(false);

            const entries = history.getEntries('vscode');
            expect(entries).to.have.lengthOf(1);
            expect(entries[0].displayLabel).to.equal('Claude [app]');
            expect(entries[0].workspaceId).to.equal('ws-1');
            expect(entries[0].source).to.equal('collie');
        });

        it('truncates forward stack when diverging after navigating back', () => {
            history.recordCollieAttach(makeTarget('ws-1:p1'), 1000);
            history.recordCollieAttach(makeTarget('ws-1:p2'), 2000);
            history.recordCollieAttach(makeTarget('ws-1:p3'), 3000);

            const back1 = history.navigate('back', 'vscode');
            expect(back1?.target).to.equal('ws-1:p2');
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: true,
                length: 3,
                cursor: 1
            });

            history.recordCollieAttach(makeTarget('ws-2:p1'), 4000);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal([
                'ws-1:p1',
                'ws-1:p2',
                'ws-2:p1'
            ]);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 3,
                cursor: 2
            });
        });

        it('enforces MAX_HISTORY_ENTRIES = 50 cap by dropping oldest entries', () => {
            for (let i = 1; i <= 55; i++) {
                history.recordCollieAttach(makeTarget(`ws-1:p${i}`), i * 100);
            }

            const entries = history.getEntries('vscode');
            expect(entries).to.have.lengthOf(50);
            expect(entries[0].target).to.equal('ws-1:p6');
            expect(entries[49].target).to.equal('ws-1:p55');
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 50,
                cursor: 49
            });
        });

        it('isolates stacks per sanitized sessionName and supports clearSession/reset', () => {
            history.recordCollieAttach(makeTarget('ws-1:p1', { sessionName: 'vscode' }), 1000);
            history.recordCollieAttach(makeTarget('ws-1:p2', { sessionName: 'vscode' }), 1100);
            history.recordCollieAttach(makeTarget('ws-9:p1', { sessionName: 'work' }), 1200);
            history.recordCollieAttach(makeTarget('ws-0:p1', { sessionName: '---' }), 1300);

            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1', 'ws-1:p2']);
            expect(history.getEntries('work').map(e => e.target)).to.deep.equal(['ws-9:p1']);
            expect(history.getEntries('default').map(e => e.target)).to.deep.equal(['ws-0:p1']);

            history.clearSession('vscode');
            expect(history.getEntries('vscode')).to.deep.equal([]);
            expect(history.getEntries('work').map(e => e.target)).to.deep.equal(['ws-9:p1']);

            history.reset();
            expect(history.getEntries('work')).to.deep.equal([]);
            expect(history.getEntries('default')).to.deep.equal([]);
        });
    });

    describe('extractSnapshotFocusTarget and snapshot seeding', () => {
        it('returns null for null snapshots, missing focus fields, or unsafe IDs', () => {
            expect(extractSnapshotFocusTarget(null, [], 'vscode')).to.equal(null);
            expect(extractSnapshotFocusTarget({}, [], 'vscode')).to.equal(null);
            expect(
                extractSnapshotFocusTarget(
                    { focused_workspace_id: '../evil' },
                    [],
                    'vscode'
                )
            ).to.equal(null);
            expect(
                extractSnapshotFocusTarget(
                    { focused_workspace_id: 'ws-1', focused_tab_id: '-evil-tab' },
                    [],
                    'vscode'
                )
            ).to.equal(null);
            expect(
                extractSnapshotFocusTarget(
                    { focused_workspace_id: 'ws-1', focused_pane_id: '-evil-pane' },
                    [],
                    'vscode'
                )
            ).to.equal(null);
        });

        it('prefers active ParsedAgent when focused_pane_id matches an agent', () => {
            const snapshot: HerdrSessionSnapshot = {
                focused_workspace_id: 'ws-1',
                focused_tab_id: 'ws-1:t1',
                focused_pane_id: 'ws-1:p2',
                workspaces: [{ workspace_id: 'ws-1', label: 'feat-auth' }]
            };
            const agents = [
                makeAgent('ws-1:p2', { name: 'claude', workspaceId: 'ws-1', workspaceLabel: 'feat-auth' })
            ];

            const target = extractSnapshotFocusTarget(snapshot, agents, 'vscode');
            expect(target).to.deep.equal({
                sessionName: 'vscode',
                target: 'ws-1:p2',
                isAgent: true,
                displayLabel: 'claude [feat-auth]',
                workspaceId: 'ws-1'
            });
        });

        it('falls back to workspace and tabId when focused_pane_id is a non-agent shell pane', () => {
            const snapshot: HerdrSessionSnapshot = {
                focused_workspace_id: 'ws-2',
                focused_tab_id: 'ws-2:t3',
                focused_pane_id: 'ws-2:shell',
                workspaces: [{ workspace_id: 'ws-2', label: 'backend' }]
            };

            const target = extractSnapshotFocusTarget(snapshot, [makeAgent('ws-1:p1')], 'vscode');
            expect(target).to.deep.equal({
                sessionName: 'vscode',
                target: 'ws-2',
                isAgent: false,
                displayLabel: 'backend',
                workspaceId: 'ws-2',
                tabId: 'ws-2:t3'
            });
        });

        it('silently seeds empty session stack on first settled snapshot', () => {
            const seeded = history.observeSnapshotFocus(
                makeTarget('ws-1:p1', { displayLabel: 'claude [app]' }),
                1000
            );
            expect(seeded).to.equal(true);
            expect(history.getEntries('vscode')).to.have.lengthOf(1);
            expect(history.getEntries('vscode')[0].source).to.equal('snapshot');
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: false,
                length: 1,
                cursor: 0
            });
        });
    });

    describe('workspace-to-first-agent coalescing', () => {
        it('upgrades workspace attach in-place to first focused agent within 1000ms and returns to it on Back after pane switch', () => {
            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'App' }),
                1000
            );

            expect(history.getEntries('vscode')[0].coalescedFromWorkspaceId).to.equal('ws-1');

            // First settled agent inside ws-1 within 1000ms upgrades top entry in-place
            const upgraded = history.observeSnapshotFocus(
                makeTarget('ws-1:p1', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'claude [App]' }),
                1250
            );
            expect(upgraded).to.equal(true);
            expect(history.getEntries('vscode')).to.have.lengthOf(1);
            expect(history.getEntries('vscode')[0]).to.include({
                target: 'ws-1:p1',
                isAgent: true,
                workspaceId: 'ws-1',
                coalescedFromWorkspaceId: 'ws-1',
                displayLabel: 'claude [App]'
            });

            // Re-attaching ws-1 without switching panes does not duplicate
            expect(history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'App' }),
                1500
            )).to.equal(false);
            expect(history.getEntries('vscode')).to.have.lengthOf(1);

            // Switching later to another pane ws-1:p2 pushes cleanly
            expect(history.observeSnapshotFocus(
                makeTarget('ws-1:p2', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'codex [App]' }),
                2000
            )).to.equal(true);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1', 'ws-1:p2']);

            // Focus Back returns directly to ws-1:p1 (not workspace ws-1)
            const back = history.navigate('back', 'vscode');
            expect(back?.target).to.equal('ws-1:p1');
            expect(back?.isAgent).to.equal(true);
        });

        it('does not upgrade non-agent shell pane to isAgent: true and avoids duplicate workspace entries on initial tab settle', () => {
            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'Shell WS' }),
                1000
            );

            // Non-agent shell snapshot settles with tabId within 1000ms
            history.observeSnapshotFocus(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t1', displayLabel: 'Shell WS' }),
                1250
            );

            const entriesAfterShell = history.getEntries('vscode');
            expect(entriesAfterShell).to.have.lengthOf(1);
            expect(entriesAfterShell[0].isAgent).to.equal(false);
            expect(entriesAfterShell[0].target).to.equal('ws-1');
            expect(entriesAfterShell[0].tabId).to.equal('ws-1:t1');

            // Subsequent switch to a different tab inside ws-1 pushes a new entry
            expect(history.observeSnapshotFocus(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t2', displayLabel: 'Shell WS' }),
                2000
            )).to.equal(true);
            expect(history.getEntries('vscode')).to.have.lengthOf(2);
            expect(history.navigate('back', 'vscode')?.tabId).to.equal('ws-1:t1');
        });

        it('does not coalesce agent snapshot arriving after WORKSPACE_AFFINITY_MS (1000ms)', () => {
            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'App' }),
                1000
            );

            history.observeSnapshotFocus(
                makeTarget('ws-1:p1', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'claude [App]' }),
                2001
            );

            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1', 'ws-1:p1']);
        });

        it('collapses workspace coalescing when it resolves to the immediately preceding agent entry', () => {
            // 1. Snapshot-seeded initial anchor ws-1:p1 -> clicking ws-1 -> settles back on ws-1:p1
            history.observeSnapshotFocus(
                makeTarget('ws-1:p1', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'ws-1:p1' }),
                1000
            );
            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'App' }),
                2000
            );
            expect(
                history.observeSnapshotFocus(
                    makeTarget('ws-1:p1', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'claude [App]' }),
                    2250
                )
            ).to.equal(false);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1']);
            expect(history.getEntries('vscode')[0].displayLabel).to.equal('claude [App]');
            expect(history.getEntries('vscode')[0].coalescedFromWorkspaceId).to.equal('ws-1');
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: false,
                length: 1,
                cursor: 0
            });

            // 2. Pane switch to ws-1:p2 -> clicking ws-1 -> settles on active ws-1:p2 (must not duplicate ws-1:p2)
            history.observeSnapshotFocus(
                makeTarget('ws-1:p2', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'codex [App]' }),
                3000
            );
            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'App' }),
                4000
            );
            expect(
                history.observeSnapshotFocus(
                    makeTarget('ws-1:p2', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'codex [App]' }),
                    4250
                )
            ).to.equal(false);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1', 'ws-1:p2']);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 2,
                cursor: 1
            });
            expect(history.navigate('back', 'vscode')?.target).to.equal('ws-1:p1');
        });

        it('collapses shell-tab enrichment when untabbed workspace attach settles on the immediately preceding tab', () => {
            history.observeSnapshotFocus(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t1', displayLabel: 'Shell WS' }),
                1000
            );
            history.observeSnapshotFocus(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t2', displayLabel: 'Shell WS' }),
                2000
            );

            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'Shell WS' }),
                3000
            );
            expect(
                history.observeSnapshotFocus(
                    makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t2', displayLabel: 'Shell WS' }),
                    3250
                )
            ).to.equal(false);

            const entries = history.getEntries('vscode');
            expect(entries.map(e => [e.target, e.tabId])).to.deep.equal([
                ['ws-1', 'ws-1:t1'],
                ['ws-1', 'ws-1:t2']
            ]);
            expect(entries[1].coalescedFromWorkspaceId).to.equal('ws-1');
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 2,
                cursor: 1
            });
            expect(history.navigate('back', 'vscode')?.tabId).to.equal('ws-1:t1');
        });
    });

    describe('navigation and stale target pruning', () => {
        it('skips and prunes deleted targets on Back and Forward while updating cursor accurately', () => {
            history.recordCollieAttach(makeTarget('p-alive-1'), 100);
            history.recordCollieAttach(makeTarget('p-dead-1'), 200);
            history.recordCollieAttach(makeTarget('p-dead-2'), 300);
            history.recordCollieAttach(makeTarget('p-current'), 400);
            history.recordCollieAttach(makeTarget('p-dead-3'), 500);
            history.recordCollieAttach(makeTarget('p-alive-2'), 600);

            // Start at p-current (index 3)
            expect(history.navigateToIndex('vscode', 3)?.target).to.equal('p-current');

            const liveSet = new Set(['p-alive-1', 'p-current', 'p-alive-2']);
            const back = history.navigate('back', 'vscode', e => liveSet.has(e.target));
            expect(back?.target).to.equal('p-alive-1');
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal([
                'p-alive-1',
                'p-current',
                'p-dead-3',
                'p-alive-2'
            ]);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: true,
                length: 4,
                cursor: 0
            });

            // Forward through p-current -> skips p-dead-3 -> lands on p-alive-2
            expect(history.navigate('forward', 'vscode', e => liveSet.has(e.target))?.target).to.equal('p-current');
            expect(history.navigate('forward', 'vscode', e => liveSet.has(e.target))?.target).to.equal('p-alive-2');
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal([
                'p-alive-1',
                'p-current',
                'p-alive-2'
            ]);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 3,
                cursor: 2
            });
        });

        it('prunes all dead back entries and adjusts cursor when no live back entry remains', () => {
            history.recordCollieAttach(makeTarget('p-dead-1'), 100);
            history.recordCollieAttach(makeTarget('p-dead-2'), 200);
            history.recordCollieAttach(makeTarget('p-alive'), 300);
            history.recordCollieAttach(makeTarget('p-future'), 400);
            history.navigateToIndex('vscode', 2);

            const liveSet = new Set(['p-alive', 'p-future']);
            const back = history.navigate('back', 'vscode', e => liveSet.has(e.target));
            expect(back).to.equal(undefined);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['p-alive', 'p-future']);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: true,
                length: 2,
                cursor: 0
            });
        });

        it('supports navigateToIndex with bounds and dead-target pruning', () => {
            history.recordCollieAttach(makeTarget('p1'), 100);
            history.recordCollieAttach(makeTarget('p2'), 200);
            history.recordCollieAttach(makeTarget('p3'), 300);

            expect(history.navigateToIndex('vscode', -1)).to.equal(undefined);
            expect(history.navigateToIndex('vscode', 99)).to.equal(undefined);

            // Dead entry at index 0 gets pruned and cursor shifts down cleanly
            const deadJump = history.navigateToIndex('vscode', 0, e => e.target !== 'p1');
            expect(deadJump).to.equal(undefined);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['p2', 'p3']);
            expect(history.getSummary('vscode').cursor).to.equal(1);

            const liveJump = history.navigateToIndex('vscode', 0);
            expect(liveJump?.target).to.equal('p2');
            expect(history.getSummary('vscode').cursor).to.equal(0);
        });

        it('collapses adjacent duplicate targets created by pruning dead entries in navigate and navigateToIndex', () => {
            // 1. [X, A, B, A] at cursor 3 (A) with B dead -> Back skips B & duplicate A, lands on X, leaving [X, A]
            history.recordCollieAttach(makeTarget('X'), 100);
            history.recordCollieAttach(makeTarget('A'), 200);
            history.recordCollieAttach(makeTarget('B'), 300);
            history.recordCollieAttach(makeTarget('A'), 400);

            const liveSet1 = new Set(['X', 'A']);
            const back1 = history.navigate('back', 'vscode', e => liveSet1.has(e.target));
            expect(back1?.target).to.equal('X');
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['X', 'A']);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: true,
                length: 2,
                cursor: 0
            });
            expect(history.navigate('forward', 'vscode', e => liveSet1.has(e.target))?.target).to.equal('A');

            // 2. [A, B, A] at cursor 2 (A) with B dead -> Back returns undefined and leaves [A]
            history.reset();
            history.recordCollieAttach(makeTarget('A'), 100);
            history.recordCollieAttach(makeTarget('B'), 200);
            history.recordCollieAttach(makeTarget('A'), 300);
            expect(history.navigate('back', 'vscode', e => e.target === 'A')).to.equal(undefined);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['A']);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: false,
                length: 1,
                cursor: 0
            });

            // 3. [A, B, A, X] at cursor 0 (A) with B dead -> Forward skips B & duplicate A, lands on X, leaving [A, X]
            history.reset();
            history.recordCollieAttach(makeTarget('A'), 100);
            history.recordCollieAttach(makeTarget('B'), 200);
            history.recordCollieAttach(makeTarget('A'), 300);
            history.recordCollieAttach(makeTarget('X'), 400);
            history.navigateToIndex('vscode', 0);

            const fwd = history.navigate('forward', 'vscode', e => e.target !== 'B');
            expect(fwd?.target).to.equal('X');
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['A', 'X']);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 2,
                cursor: 1
            });

            // 4. [X, A, B, A] at cursor 1 (A) with B dead -> Forward prunes [B, A], returns undefined, leaves [X, A]
            history.reset();
            history.recordCollieAttach(makeTarget('X'), 100);
            history.recordCollieAttach(makeTarget('A'), 200);
            history.recordCollieAttach(makeTarget('B'), 300);
            history.recordCollieAttach(makeTarget('A'), 400);
            history.navigateToIndex('vscode', 1);

            expect(history.navigate('forward', 'vscode', e => e.target !== 'B')).to.equal(undefined);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['X', 'A']);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: true,
                canGoForward: false,
                length: 2,
                cursor: 1
            });

            // 5. navigateToIndex pruning dead B in [X, A, B, A, Y] (cursor at Y=4) deduplicates A and updates cursor to 2
            history.reset();
            history.recordCollieAttach(makeTarget('X'), 100);
            history.recordCollieAttach(makeTarget('A'), 200);
            history.recordCollieAttach(makeTarget('B'), 300);
            history.recordCollieAttach(makeTarget('A'), 400);
            history.recordCollieAttach(makeTarget('Y'), 500);

            expect(history.navigateToIndex('vscode', 2, e => e.target !== 'B')).to.equal(undefined);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['X', 'A', 'Y']);
            expect(history.getSummary('vscode').cursor).to.equal(2);

            // Also verify cursor on the second A in [X, A, B, A] when navigateToIndex prunes B
            history.reset();
            history.recordCollieAttach(makeTarget('X'), 100);
            history.recordCollieAttach(makeTarget('A'), 200);
            history.recordCollieAttach(makeTarget('B'), 300);
            history.recordCollieAttach(makeTarget('A'), 400);
            expect(history.navigateToIndex('vscode', 2, e => e.target !== 'B')).to.equal(undefined);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['X', 'A']);
            expect(history.getSummary('vscode').cursor).to.equal(1);
        });
    });

    describe('programmatic navigation lock and 800ms echo suppression', () => {
        it('suppresses snapshot and attach echoes during lock and 800ms post-navigation window without truncating forward stack', () => {
            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', displayLabel: 'App' }),
                1000
            );
            history.observeSnapshotFocus(
                makeTarget('ws-1:p1', { isAgent: true, workspaceId: 'ws-1', displayLabel: 'claude' }),
                1100
            );
            history.recordCollieAttach(
                makeTarget('ws-2:p1', { isAgent: true, workspaceId: 'ws-2', displayLabel: 'codex' }),
                2000
            );

            const backTarget = history.navigate('back', 'vscode');
            expect(backTarget?.target).to.equal('ws-1:p1');

            history.beginProgrammaticNavigation('vscode', backTarget!, 3000);
            expect(history.isNavigatingProgrammatically('vscode')).to.equal(true);

            // During active lock: both snapshot and attach calls are suppressed, forward history intact
            expect(history.observeSnapshotFocus(makeTarget('ws-2:p1'), 3050)).to.equal(false);
            expect(history.recordCollieAttach(makeTarget('ws-1:p1'), 3060)).to.equal(false);

            history.endProgrammaticNavigation('vscode', 3100);
            expect(history.isNavigatingProgrammatically('vscode')).to.equal(false);

            // Within 800ms echo window (3100..3900): snapshot echoes for ws-1:p1 or coalesced ws-1 are ignored
            expect(history.observeSnapshotFocus(makeTarget('ws-1:p1'), 3500)).to.equal(false);
            expect(history.observeSnapshotFocus(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1' }),
                3600
            )).to.equal(false);
            expect(history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1' }),
                3700
            )).to.equal(false);

            // Forward stack ws-2:p1 must still be intact!
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1', 'ws-2:p1']);
            expect(history.getSummary('vscode')).to.deep.equal({
                canGoBack: false,
                canGoForward: true,
                length: 2,
                cursor: 0
            });

            // After 800ms window (> 3900): new snapshot focus records normally
            expect(history.observeSnapshotFocus(
                makeTarget('ws-3:p1', { isAgent: true, workspaceId: 'ws-3' }),
                3901
            )).to.equal(true);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1', 'ws-3:p1']);
        });

        it('allows a genuinely different user focus target even inside the 800ms echo window', () => {
            history.recordCollieAttach(makeTarget('ws-1:p1'), 1000);
            history.recordCollieAttach(makeTarget('ws-2:p1'), 2000);
            const back = history.navigate('back', 'vscode')!;

            history.beginProgrammaticNavigation('vscode', back, 3000);
            history.endProgrammaticNavigation('vscode', 3050);

            // User immediately clicks a completely different agent ws-3:p1 at 3200
            expect(history.observeSnapshotFocus(makeTarget('ws-3:p1'), 3200)).to.equal(true);
            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-1:p1', 'ws-3:p1']);
        });

        it('suppresses string-targeted programmatic navigation echoes and allows distinct tab switches', () => {
            history.recordCollieAttach(
                makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t1' }),
                1000
            );
            history.recordCollieAttach(makeTarget('ws-2:p1'), 2000);
            const back = history.navigate('back', 'vscode')!;

            history.beginProgrammaticNavigation('vscode', 'ws-9:p1', 3000);
            history.endProgrammaticNavigation('vscode', 3050);
            expect(history.observeSnapshotFocus(makeTarget('ws-9:p1'), 3200)).to.equal(false);

            history.beginProgrammaticNavigation('vscode', back, 4000);
            history.endProgrammaticNavigation('vscode', 4050);
            expect(
                history.observeSnapshotFocus(
                    makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t1' }),
                    4200
                )
            ).to.equal(false);
            expect(
                history.observeSnapshotFocus(
                    makeTarget('ws-1', { isAgent: false, workspaceId: 'ws-1', tabId: 'ws-1:t2' }),
                    4300
                )
            ).to.equal(true);
            expect(history.getEntries('vscode').map(e => e.tabId)).to.deep.equal(['ws-1:t1', 'ws-1:t2']);
        });
    });

    describe('FocusHistoryCoordinator', () => {
        let coordinator: FocusHistoryCoordinator;

        afterEach(() => {
            coordinator?.dispose();
        });

        it('debounces rapid snapshot updates and records only the settled focus target', async () => {
            const settledEvents: Array<{ sessionName: string; changed: boolean }> = [];
            coordinator = new FocusHistoryCoordinator(history, 40, {
                onSettled: (sessionName, changed) => settledEvents.push({ sessionName, changed })
            });

            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-1', focused_pane_id: 'ws-1:p1' },
                [makeAgent('ws-1:p1'), makeAgent('ws-1:p2'), makeAgent('ws-2:p1')],
                'vscode'
            );
            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-1', focused_pane_id: 'ws-1:p2' },
                [makeAgent('ws-1:p1'), makeAgent('ws-1:p2'), makeAgent('ws-2:p1')],
                'vscode'
            );
            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-2', focused_pane_id: 'ws-2:p1' },
                [makeAgent('ws-1:p1'), makeAgent('ws-1:p2'), makeAgent('ws-2:p1')],
                'vscode'
            );

            expect(history.getEntries('vscode')).to.deep.equal([]);

            await new Promise(resolve => setTimeout(resolve, 80));

            expect(history.getEntries('vscode').map(e => e.target)).to.deep.equal(['ws-2:p1']);
            expect(settledEvents).to.deep.equal([{ sessionName: 'vscode', changed: true }]);
        });

        it('cancels pending debounce timer immediately on cancelPending or beginProgrammaticNavigation', async () => {
            coordinator = new FocusHistoryCoordinator(history, 40);

            // 1. cancelPending cancels targeted session without dropping other session
            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-1', focused_pane_id: 'ws-1:p1' },
                [makeAgent('ws-1:p1')],
                'vscode'
            );
            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-9', focused_pane_id: 'ws-9:p1' },
                [makeAgent('ws-9:p1')],
                'work'
            );
            coordinator.cancelPending('vscode');

            await new Promise(resolve => setTimeout(resolve, 80));
            expect(history.getEntries('vscode')).to.deep.equal([]);
            expect(history.getEntries('work').map(e => e.target)).to.deep.equal(['ws-9:p1']);

            // 2. beginProgrammaticNavigation cancels pending timer on FocusHistory automatically
            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-2', focused_pane_id: 'ws-2:p1' },
                [makeAgent('ws-2:p1')],
                'vscode'
            );
            history.beginProgrammaticNavigation('vscode', 'ws-1:p1', 1000);
            history.endProgrammaticNavigation('vscode', 1010);

            await new Promise(resolve => setTimeout(resolve, 80));
            expect(history.getEntries('vscode')).to.deep.equal([]);
        });

        it('cancels pending timers on dispose and ignores subsequent snapshots', async () => {
            coordinator = new FocusHistoryCoordinator(history, 40);
            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-1', focused_pane_id: 'ws-1:p1' },
                [makeAgent('ws-1:p1')],
                'vscode'
            );
            coordinator.dispose();

            // Even after dispose, scheduling does nothing
            coordinator.scheduleSnapshot(
                { focused_workspace_id: 'ws-2', focused_pane_id: 'ws-2:p1' },
                [makeAgent('ws-2:p1')],
                'vscode'
            );

            await new Promise(resolve => setTimeout(resolve, 80));
            expect(history.getEntries('vscode')).to.deep.equal([]);
        });

        it('abortProgrammaticNavigation rolls back cursor without setting echo window when token matches latest, and preserves newer token on supersede', () => {
            history.recordCollieAttach({
                sessionName: 'vscode',
                target: 'ws-1:p1',
                isAgent: true,
                displayLabel: 'Worker 1',
                workspaceId: 'ws-1'
            }, 100);
            history.recordCollieAttach({
                sessionName: 'vscode',
                target: 'ws-2:p1',
                isAgent: true,
                displayLabel: 'Worker 2',
                workspaceId: 'ws-2'
            }, 200);

            const anchor = history.getEntries('vscode')[1];
            const entry = history.navigate('back', 'vscode');
            expect(entry?.target).to.equal('ws-1:p1');
            expect(history.getSummary('vscode').cursor).to.equal(0);

            // Single failure aborts with matching token -> cursor restores to ws-2:p1 and NO 800ms echo window blocks future snapshot
            const token1 = history.beginProgrammaticNavigation('vscode', entry!, 300);
            expect(history.abortProgrammaticNavigation('vscode', token1, anchor)).to.be.true;
            expect(history.getSummary('vscode').cursor).to.equal(1);
            expect(history.isNavigatingProgrammatically('vscode')).to.be.false;

            // Echo suppression should NOT be active for ws-1:p1 -> genuine snapshot switch right after must record normally
            const recordedAfterAbort = history.observeSnapshotFocus({
                sessionName: 'vscode',
                target: 'ws-1:p1',
                isAgent: true,
                displayLabel: 'Worker 1',
                workspaceId: 'ws-1'
            }, 350);
            expect(recordedAfterAbort).to.be.true;
            expect(history.getEntries('vscode')).to.have.lengthOf(3);

            // Superseded double-navigation: tokenA loses to newer tokenB, so aborting tokenA does NOT revert tokenB's cursor
            const anchorB = history.getEntries('vscode')[2];
            const targetA = history.navigate('back', 'vscode')!;
            const tokenA = history.beginProgrammaticNavigation('vscode', targetA, 400);
            const targetB = history.navigate('back', 'vscode')!;
            const tokenB = history.beginProgrammaticNavigation('vscode', targetB, 410);
            expect(history.getSummary('vscode').cursor).to.equal(0);

            expect(history.abortProgrammaticNavigation('vscode', tokenA, anchorB)).to.be.false;
            expect(history.getSummary('vscode').cursor).to.equal(0);
            expect(history.isNavigatingProgrammatically('vscode')).to.be.true;
            history.endProgrammaticNavigation('vscode', 420);
            expect(history.isNavigatingProgrammatically('vscode')).to.be.false;
        });
    });
});
