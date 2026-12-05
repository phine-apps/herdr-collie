/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import { AgentStatusType, ParsedAgent } from '../../parsers';
import { AttentionTracker } from '../../attentionTracker';

function makeAgent(
    id: string,
    statusType: AgentStatusType,
    overrides: Partial<ParsedAgent> = {}
): ParsedAgent {
    const iconMap: Record<AgentStatusType, ParsedAgent['statusIcon']> = {
        working: '🟢',
        blocked: '🔴',
        error: '❌',
        idle: '🟡',
        done: '⚪',
        unknown: '⚪'
    };

    return {
        id,
        name: `Agent ${id}`,
        status: statusType,
        statusType,
        statusIcon: iconMap[statusType],
        isWorking: statusType === 'working',
        isBlocked: statusType === 'blocked',
        isError: statusType === 'error',
        ...overrides
    };
}

describe('AttentionTracker Unit Tests', () => {
    let tracker: AttentionTracker;

    beforeEach(() => {
        tracker = new AttentionTracker();
    });

    describe('reconcile transition detection', () => {
        it('detects newlyBlocked on initial blocked agent and non-blocked -> blocked transitions', () => {
            const initial = tracker.reconcile([
                makeAgent('a1', 'blocked'),
                makeAgent('a2', 'working')
            ]);
            expect(initial.newlyBlocked.map(a => a.id)).to.deep.equal(['a1']);
            expect(initial.newlyErrored).to.deep.equal([]);
            expect(initial.newlyDone).to.deep.equal([]);

            const second = tracker.reconcile([
                makeAgent('a1', 'blocked'),
                makeAgent('a2', 'blocked')
            ]);
            expect(second.newlyBlocked.map(a => a.id)).to.deep.equal(['a2']);
        });

        it('detects newlyDone only on working -> done and does not auto-mark unreadDone', () => {
            tracker.reconcile([
                makeAgent('a1', 'working'),
                makeAgent('a2', 'idle'),
                makeAgent('a3', 'done')
            ]);

            const res = tracker.reconcile([
                makeAgent('a1', 'done'),
                makeAgent('a2', 'done'),
                makeAgent('a3', 'done')
            ]);

            expect(res.newlyDone.map(a => a.id)).to.deep.equal(['a1']);
            expect(tracker.getSummary([makeAgent('a1', 'done')]).unreadDoneCount).to.equal(0);
        });

        it('detects newlyErrored only on live transitions (prev exists and prev.statusType !== error)', () => {
            tracker.reconcile([
                makeAgent('a1', 'working'),
                makeAgent('a2', 'error') // pre-existing error
            ]);

            const res = tracker.reconcile([
                makeAgent('a1', 'error'),
                makeAgent('a2', 'error')
            ]);

            expect(res.newlyErrored.map(a => a.id)).to.deep.equal(['a1']);
        });

        it('does not add to unacknowledgedError when live error occurs while visible and active', () => {
            tracker.reconcile([makeAgent('a1', 'working')]);

            const res = tracker.reconcile(
                [makeAgent('a1', 'error')],
                { isVisibleActive: a => a.id === 'a1' }
            );
            expect(res.newlyErrored.map(a => a.id)).to.deep.equal(['a1']);

            // Later transitions error -> idle: since it was visible active, no persistent unacknowledgedError
            const idleAgents = [makeAgent('a1', 'idle')];
            tracker.reconcile(idleAgents);
            expect(tracker.getSummary(idleAgents).errorCount).to.equal(0);
            expect(tracker.enrichAgents(idleAgents)[0].unacknowledged).to.equal(false);
        });
    });

    describe('pre-existing vs live error persistence', () => {
        it('does not trigger newlyErrored or unacknowledgedError for pre-existing error, yet counts it in summary until idle or ack', () => {
            const initialAgents = [makeAgent('e1', 'error')];
            const res = tracker.reconcile(initialAgents);

            expect(res.newlyErrored).to.deep.equal([]);
            expect(tracker.getSummary(initialAgents)).to.deep.equal({
                blockedCount: 0,
                errorCount: 1,
                urgentCount: 1,
                unreadDoneCount: 0,
                totalAttentionCount: 1
            });
            expect(tracker.enrichAgents(initialAgents)[0]).to.include({
                unacknowledged: true,
                unacknowledgedReason: 'error'
            });

            // Transitioning error -> idle clears pre-existing error because it was not in unacknowledgedError
            const idleAgents = [makeAgent('e1', 'idle')];
            tracker.reconcile(idleAgents);
            expect(tracker.getSummary(idleAgents).errorCount).to.equal(0);
            expect(tracker.getSummary(idleAgents).urgentCount).to.equal(0);
            const enrichedIdle = tracker.enrichAgents(idleAgents)[0];
            expect(enrichedIdle.unacknowledged).to.equal(false);
            expect(enrichedIdle.unacknowledgedReason).to.equal(undefined);
        });

        it('persists live unfocused error across error -> idle until acknowledged or working', () => {
            tracker.reconcile([makeAgent('e1', 'working')]);
            tracker.markUnreadDone('e1'); // cleared when entering error

            const errored = [makeAgent('e1', 'error')];
            const res = tracker.reconcile(errored, { isVisibleActive: () => false });
            expect(res.newlyErrored.map(a => a.id)).to.deep.equal(['e1']);

            // Transitions error -> idle: persistent unread error remains
            const idle = [makeAgent('e1', 'idle')];
            tracker.reconcile(idle);

            expect(tracker.getSummary(idle)).to.deep.equal({
                blockedCount: 0,
                errorCount: 1,
                urgentCount: 1,
                unreadDoneCount: 0,
                totalAttentionCount: 1
            });
            const enrichedIdle = tracker.enrichAgents(idle)[0];
            expect(enrichedIdle.unacknowledged).to.equal(true);
            expect(enrichedIdle.unacknowledgedReason).to.equal('error');
            expect(enrichedIdle.errorAcknowledged).to.equal(undefined);

            // Acknowledge clears persistent unread error
            expect(tracker.acknowledge('e1', idle)).to.equal(true);
            expect(tracker.getSummary(idle).errorCount).to.equal(0);
            expect(tracker.enrichAgents(idle)[0].unacknowledged).to.equal(false);

            // Another live error -> idle cleared by resuming working
            tracker.reconcile([makeAgent('e1', 'error')]);
            tracker.reconcile(idle);
            expect(tracker.getSummary(idle).errorCount).to.equal(1);

            const working = [makeAgent('e1', 'working')];
            tracker.reconcile(working);
            expect(tracker.getSummary(working).errorCount).to.equal(0);
            expect(tracker.enrichAgents(working)[0].unacknowledged).to.equal(false);
        });
    });

    describe('acknowledge rules', () => {
        it('acknowledging an active error sets errorAcknowledged and suppresses urgentCount until leaving error', () => {
            tracker.reconcile([makeAgent('e1', 'working')]);
            const errAgents = [makeAgent('e1', 'error')];
            tracker.reconcile(errAgents);

            expect(tracker.acknowledge('e1', errAgents)).to.equal(true);
            expect(tracker.acknowledge('e1', errAgents)).to.equal(false);

            expect(tracker.getSummary(errAgents)).to.deep.equal({
                blockedCount: 0,
                errorCount: 0,
                urgentCount: 0,
                unreadDoneCount: 0,
                totalAttentionCount: 0
            });

            const enrichedAcked = tracker.enrichAgents(errAgents)[0];
            expect(enrichedAcked.unacknowledged).to.equal(false);
            expect(enrichedAcked.errorAcknowledged).to.equal(true);
            expect(enrichedAcked.unacknowledgedReason).to.equal(undefined);

            // Leaving error clears acknowledgedActiveErrors
            const idleAgents = [makeAgent('e1', 'idle')];
            tracker.reconcile(idleAgents);
            expect(tracker.enrichAgents(idleAgents)[0].errorAcknowledged).to.equal(undefined);

            // Entering a subsequent error alerts again
            const secondErr = tracker.reconcile(errAgents);
            expect(secondErr.newlyErrored.map(a => a.id)).to.deep.equal(['e1']);
            expect(tracker.getSummary(errAgents).urgentCount).to.equal(1);
            expect(tracker.enrichAgents(errAgents)[0].errorAcknowledged).to.equal(undefined);
            expect(tracker.enrichAgents(errAgents)[0].unacknowledged).to.equal(true);
        });

        it('acknowledges active error even when currentAgents is omitted using lastKnownAgents', () => {
            const errAgents = [makeAgent('e1', 'error')];
            tracker.reconcile(errAgents);
            expect(tracker.acknowledge('e1')).to.equal(true);
            expect(tracker.getSummary(errAgents).errorCount).to.equal(0);
            expect(tracker.enrichAgents(errAgents)[0].errorAcknowledged).to.equal(true);
        });

        it('acknowledgeWorkspace clears unread done, unread error, and active errors only for matching workspace', () => {
            tracker.reconcile([
                makeAgent('a1', 'working', { workspaceId: 'ws-1' }),
                makeAgent('a2', 'working', { workspaceId: 'ws-1' }),
                makeAgent('b1', 'working', { workspaceId: 'ws-2' })
            ]);
            const agents = [
                makeAgent('a1', 'done', { workspaceId: 'ws-1' }),
                makeAgent('a2', 'error', { workspaceId: 'ws-1' }),
                makeAgent('b1', 'error', { workspaceId: 'ws-2' })
            ];
            tracker.reconcile(agents);
            tracker.markUnreadDone('a1');

            expect(tracker.acknowledgeWorkspace('ws-1', agents)).to.equal(true);
            expect(tracker.acknowledgeWorkspace('ws-1', agents)).to.equal(false);

            const summary = tracker.getSummary(agents);
            expect(summary).to.deep.equal({
                blockedCount: 0,
                errorCount: 1,
                urgentCount: 1,
                unreadDoneCount: 0,
                totalAttentionCount: 1
            });
            expect(tracker.getAttentionQueue(agents).map(e => e.agent.id)).to.deep.equal(['b1']);
        });

        it('acknowledgeAll clears all unread done, unread error, and active errors', () => {
            tracker.reconcile([
                makeAgent('a1', 'working'),
                makeAgent('a2', 'working'),
                makeAgent('a3', 'error')
            ]);
            const agents = [
                makeAgent('a1', 'done'),
                makeAgent('a2', 'error'),
                makeAgent('a3', 'error')
            ];
            tracker.reconcile(agents);
            tracker.markUnreadDone('a1');

            // Put a2 into persistent error->idle state
            const mixed = [
                makeAgent('a1', 'done'),
                makeAgent('a2', 'idle'),
                makeAgent('a3', 'error')
            ];
            tracker.reconcile(mixed);

            expect(tracker.acknowledgeAll(mixed)).to.equal(true);
            expect(tracker.acknowledgeAll(mixed)).to.equal(false);
            expect(tracker.getSummary(mixed)).to.deep.equal({
                blockedCount: 0,
                errorCount: 0,
                urgentCount: 0,
                unreadDoneCount: 0,
                totalAttentionCount: 0
            });
        });
    });

    describe('getAttentionQueue, getSummary, and pickNextAttentionAgent', () => {
        it('orders Tier 0 (blocked) -> Tier 1 (error) -> Tier 2 (unreadDone), oldest statusChangedAt first', () => {
            const bOld = makeAgent('B-old', 'blocked', { statusChangedAt: 100, workspaceLabel: 'ws-b' });
            const bNew = makeAgent('B-new', 'blocked', { statusChangedAt: 200, workspaceLabel: 'ws-a' });
            const eOld = makeAgent('E-old', 'error', { statusChangedAt: 50, workspaceLabel: 'ws-b' });
            const eTieA = makeAgent('E-tie-a', 'error', { statusChangedAt: 150, workspaceLabel: 'alpha' });
            const eTieB = makeAgent('E-tie-b', 'error', { statusChangedAt: 150, workspaceLabel: 'beta' });
            const d1 = makeAgent('D1', 'done', { statusChangedAt: 10, workspaceLabel: 'ws-a' });
            const w1 = makeAgent('W1', 'working', { statusChangedAt: 1 });

            const agents = [d1, eTieB, bNew, w1, eOld, bOld, eTieA];
            tracker.reconcile(agents);
            tracker.markUnreadDone('D1');

            const queue = tracker.getAttentionQueue(agents);
            expect(queue.map(q => [q.agent.id, q.reason])).to.deep.equal([
                ['B-old', 'blocked'],
                ['B-new', 'blocked'],
                ['E-old', 'error'],
                ['E-tie-a', 'error'],
                ['E-tie-b', 'error'],
                ['D1', 'unreadDone']
            ]);

            expect(tracker.getSummary(agents)).to.deep.equal({
                blockedCount: 2,
                errorCount: 3,
                urgentCount: 5,
                unreadDoneCount: 1,
                totalAttentionCount: 6
            });
        });

        it('traverses [B1, E1, E2, D1] linearly across auto-acked jumps using nextCandidateAgentId', () => {
            const b1 = makeAgent('B1', 'blocked', { statusChangedAt: 10 });
            const e1 = makeAgent('E1', 'error', { statusChangedAt: 20 });
            const e2 = makeAgent('E2', 'error', { statusChangedAt: 30 });
            const d1 = makeAgent('D1', 'done', { statusChangedAt: 40 });
            const agents = [b1, e1, e2, d1];

            tracker.reconcile(agents);
            tracker.markUnreadDone('D1');

            // 1. B1 (blocked - stays in queue)
            const jump1 = tracker.pickNextAttentionAgent(agents);
            expect(jump1?.agent.id).to.equal('B1');
            expect(jump1?.reason).to.equal('blocked');
            expect(jump1?.index).to.equal(0);
            expect(jump1?.total).to.equal(4);

            // 2. E1 (error - auto-acked after jump)
            const jump2 = tracker.pickNextAttentionAgent(agents);
            expect(jump2?.agent.id).to.equal('E1');
            expect(jump2?.reason).to.equal('error');
            expect(jump2?.index).to.equal(1);
            expect(jump2?.total).to.equal(4);
            tracker.acknowledge('E1', agents);

            // 3. E2 (picked via nextCandidateAgentId despite E1 leaving queue; auto-acked)
            const jump3 = tracker.pickNextAttentionAgent(agents);
            expect(jump3?.agent.id).to.equal('E2');
            expect(jump3?.reason).to.equal('error');
            expect(jump3?.index).to.equal(1);
            expect(jump3?.total).to.equal(3);
            tracker.acknowledge('E2', agents);

            // 4. D1 (picked via nextCandidateAgentId despite E2 leaving queue; auto-acked)
            const jump4 = tracker.pickNextAttentionAgent(agents);
            expect(jump4?.agent.id).to.equal('D1');
            expect(jump4?.reason).to.equal('unreadDone');
            expect(jump4?.index).to.equal(1);
            expect(jump4?.total).to.equal(2);
            tracker.acknowledge('D1', agents);

            // 5. Wraps back to B1
            const jump5 = tracker.pickNextAttentionAgent(agents);
            expect(jump5?.agent.id).to.equal('B1');
            expect(jump5?.reason).to.equal('blocked');
            expect(jump5?.index).to.equal(0);
            expect(jump5?.total).to.equal(1);
        });

        it('returns undefined when queue is empty and resets cursor state', () => {
            const idle = [makeAgent('a1', 'idle')];
            tracker.reconcile(idle);
            expect(tracker.pickNextAttentionAgent(idle)).to.equal(undefined);
        });

        it('deduplicates agents matching higher tiers and handles undefined statusChangedAt tie-breakers', () => {
            const b1 = makeAgent('B1', 'blocked', { statusChangedAt: 100 });
            const bNoTs = makeAgent('B-no-ts', 'blocked', { workspaceId: 'ws-2' });
            const bNoTsWs1 = makeAgent('B-no-ts-1', 'blocked', { workspaceId: 'ws-1' });
            const e1 = makeAgent('E1', 'error', { statusChangedAt: 50 });

            const agents = [bNoTs, b1, bNoTsWs1, e1];
            tracker.reconcile(agents);
            tracker.markUnreadDone('B1');
            tracker.markUnreadDone('E1');

            const queue = tracker.getAttentionQueue(agents);
            expect(queue.map(q => [q.agent.id, q.reason])).to.deep.equal([
                ['B1', 'blocked'],
                ['B-no-ts-1', 'blocked'],
                ['B-no-ts', 'blocked'],
                ['E1', 'error']
            ]);
            expect(tracker.getSummary(agents)).to.deep.equal({
                blockedCount: 3,
                errorCount: 1,
                urgentCount: 4,
                unreadDoneCount: 0,
                totalAttentionCount: 4
            });
        });

        it('falls back to queue[0] when both cursor targets leave and preserves nextCandidate when lastJumped is pruned', () => {
            const b1 = makeAgent('B1', 'blocked', { statusChangedAt: 10 });
            const b2 = makeAgent('B2', 'blocked', { statusChangedAt: 20 });
            const b3 = makeAgent('B3', 'blocked', { statusChangedAt: 30 });
            const all = [b1, b2, b3];
            tracker.reconcile(all);

            // Jump to B1 -> lastJumped=B1, nextCandidate=B2
            expect(tracker.pickNextAttentionAgent(all)?.agent.id).to.equal('B1');

            // Remove B1 from session (pruned); nextCandidate=B2 still exists
            const remaining = [b2, b3];
            tracker.reconcile(remaining);
            expect(tracker.pickNextAttentionAgent(remaining)?.agent.id).to.equal('B2');

            // Jump when both B2 and B3 disappear -> falls back to new queue[0]
            const b4 = makeAgent('B4', 'blocked', { statusChangedAt: 40 });
            tracker.reconcile([b4]);
            const jumpFallback = tracker.pickNextAttentionAgent([b4]);
            expect(jumpFallback?.agent.id).to.equal('B4');
            expect(jumpFallback?.total).to.equal(1);
            expect(tracker.pickNextAttentionAgent([b4])?.agent.id).to.equal('B4');
        });
    });

    describe('reset, pruning, and enrichAgents immutability', () => {
        it('prunes removed agents from all tracked sets and cursor state', () => {
            tracker.reconcile([makeAgent('a1', 'working'), makeAgent('a2', 'working')]);
            const twoAgents = [makeAgent('a1', 'error'), makeAgent('a2', 'done')];
            tracker.reconcile(twoAgents);
            tracker.markUnreadDone('a2');

            tracker.pickNextAttentionAgent(twoAgents); // cursor at a1, next a2

            // Remove a1 and a2 from session
            tracker.reconcile([]);

            // Re-adding a1 as error is treated as pre-existing (no newlyErrored, no stale unacknowledgedError)
            const readded = [makeAgent('a1', 'error')];
            const res = tracker.reconcile(readded);
            expect(res.newlyErrored).to.deep.equal([]);

            // Going idle proves stale unacknowledgedError from before removal was pruned
            tracker.reconcile([makeAgent('a1', 'idle')]);
            expect(tracker.getSummary([makeAgent('a1', 'idle')]).errorCount).to.equal(0);
        });

        it('reset() clears all state and cursor', () => {
            tracker.reconcile([makeAgent('a1', 'working')]);
            const err = [makeAgent('a1', 'error')];
            tracker.reconcile(err);
            tracker.markUnreadDone('a2');
            tracker.pickNextAttentionAgent(err);

            tracker.reset();

            const idle = [makeAgent('a1', 'idle'), makeAgent('a2', 'done')];
            tracker.reconcile(idle);
            expect(tracker.getSummary(idle)).to.deep.equal({
                blockedCount: 0,
                errorCount: 0,
                urgentCount: 0,
                unreadDoneCount: 0,
                totalAttentionCount: 0
            });
            expect(tracker.pickNextAttentionAgent(idle)).to.equal(undefined);
        });

        it('enrichAgents shallow-clones without mutating inputs and sets clean flags', () => {
            const doneAgent = makeAgent('d1', 'done');
            tracker.reconcile([doneAgent]);
            tracker.markUnreadDone('d1');

            const enriched = tracker.enrichAgents([doneAgent]);
            expect(enriched[0]).to.not.equal(doneAgent);
            expect(doneAgent.unacknowledged).to.equal(undefined);
            expect(enriched[0].unacknowledged).to.equal(true);
            expect(enriched[0].unacknowledgedReason).to.equal('done');
            expect(enriched[0].errorAcknowledged).to.equal(undefined);
        });

        it('reconcile treats statusType="blocked" with isBlocked=false as blocked via isAgentBlocked', () => {
            const blockedByStatusOnly: ParsedAgent = {
                ...makeAgent('b-status', 'blocked'),
                isBlocked: false,
            };
            const res = tracker.reconcile([blockedByStatusOnly]);
            expect(res.newlyBlocked).to.have.lengthOf(1);
            const queue = tracker.getAttentionQueue([blockedByStatusOnly]);
            expect(queue).to.have.lengthOf(1);
            expect(queue[0].reason).to.equal('blocked');
            expect(tracker.getSummary([blockedByStatusOnly]).blockedCount).to.equal(1);
        });

        it('acknowledgeWorkspace matches by workspaceLabel or normalized workspaceCwd when workspaceId is missing', () => {
            const agentByLabel: ParsedAgent = {
                ...makeAgent('wl-1', 'done'),
                workspaceLabel: 'feat-auth',
            };
            const agentByCwd: ParsedAgent = {
                ...makeAgent('wc-1', 'error'),
                workspaceCwd: '/tmp/repo/worktrees/fix-bug/',
            };
            const unrelated: ParsedAgent = {
                ...makeAgent('other-1', 'done'),
                workspaceLabel: 'other-ws',
                workspaceCwd: '/tmp/repo/worktrees/other',
            };

            tracker.reconcile([agentByLabel, agentByCwd, unrelated]);
            tracker.markUnreadDone('wl-1');
            tracker.markUnreadDone('other-1');

            const acked = tracker.acknowledgeWorkspace('ws-id-absent', [agentByLabel, agentByCwd, unrelated], {
                workspaceLabel: 'feat-auth',
                workspaceCwd: '/tmp/repo/worktrees/fix-bug',
            });

            expect(acked).to.be.true;
            const enriched = tracker.enrichAgents([agentByLabel, agentByCwd, unrelated]);
            expect(enriched[0].unacknowledged).to.be.false;
            expect(enriched[1].errorAcknowledged).to.be.true;
            expect(enriched[2].unacknowledged).to.be.true;
            expect(enriched[2].unacknowledgedReason).to.equal('done');
        });
    });
});
