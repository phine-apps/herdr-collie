/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as path from 'path';
import { AgentStatusType, isAgentBlocked, ParsedAgent } from './parsers';

export type AttentionReason = 'blocked' | 'error' | 'unreadDone';

export interface AttentionSummary {
    blockedCount: number;
    errorCount: number;
    urgentCount: number;
    unreadDoneCount: number;
    totalAttentionCount: number;
}

export interface AttentionQueueEntry {
    agent: ParsedAgent;
    reason: AttentionReason;
}

export interface AttentionJumpResult {
    agent: ParsedAgent;
    reason: AttentionReason;
    index: number;
    total: number;
}

export interface ReconcileResult {
    newlyBlocked: ParsedAgent[];
    newlyErrored: ParsedAgent[];
    newlyDone: ParsedAgent[];
}

interface TrackedAgentSnapshot {
    statusType: AgentStatusType;
    isWorking: boolean;
    isBlocked: boolean;
}

const TIER_ORDER: Record<AttentionReason, number> = {
    blocked: 0,
    error: 1,
    unreadDone: 2
};

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : (a > b ? 1 : 0);
}

function normalizeCwd(p?: string): string {
    if (!p) return '';
    let normalized = path.normalize(p).replace(/[\/\\]+$/, '');
    if (process.platform === 'win32' || process.platform === 'darwin') {
        normalized = normalized.toLowerCase();
    }
    return normalized;
}

/**
 * Pure, VS Code-independent state machine tracking unacknowledged agent completions,
 * persistent errors, prioritized attention queue ordering, and cyclic jump cursor state.
 */
export class AttentionTracker {
    private readonly unacknowledgedDone = new Set<string>();
    private readonly unacknowledgedError = new Set<string>();
    private readonly acknowledgedActiveErrors = new Set<string>();
    private readonly lastKnownAgents = new Map<string, TrackedAgentSnapshot>();
    private lastJumpedAgentId: string | null = null;
    private nextCandidateAgentId: string | null = null;

    /**
     * Reconciles the latest agent snapshot against previously observed states,
     * detecting live transitions and pruning agents removed from the session.
     */
    public reconcile(
        agents: ParsedAgent[],
        options?: { isVisibleActive?: (agent: ParsedAgent) => boolean }
    ): ReconcileResult {
        const isVisibleActive = options?.isVisibleActive;
        const currentIds = new Set<string>();
        const newlyBlocked: ParsedAgent[] = [];
        const newlyErrored: ParsedAgent[] = [];
        const newlyDone: ParsedAgent[] = [];

        for (const curr of agents) {
            currentIds.add(curr.id);
            const prev = this.lastKnownAgents.get(curr.id);
            const currBlocked = isAgentBlocked(curr);

            if (!prev ? currBlocked : (!prev.isBlocked && currBlocked)) {
                newlyBlocked.push(curr);
            }

            if (curr.statusType === 'working') {
                this.unacknowledgedDone.delete(curr.id);
                this.unacknowledgedError.delete(curr.id);
                this.acknowledgedActiveErrors.delete(curr.id);
            } else if (curr.statusType !== 'error') {
                this.acknowledgedActiveErrors.delete(curr.id);
            }

            if (prev !== undefined && prev.statusType !== 'error' && curr.statusType === 'error') {
                this.unacknowledgedDone.delete(curr.id);
                this.acknowledgedActiveErrors.delete(curr.id);
                newlyErrored.push(curr);
                if (!isVisibleActive?.(curr)) {
                    this.unacknowledgedError.add(curr.id);
                }
            }

            if (prev !== undefined && prev.isWorking && curr.statusType === 'done') {
                newlyDone.push(curr);
            }

            this.lastKnownAgents.set(curr.id, {
                statusType: curr.statusType,
                isWorking: curr.isWorking,
                isBlocked: currBlocked
            });
        }

        this.pruneMissingAgents(currentIds);

        return { newlyBlocked, newlyErrored, newlyDone };
    }

    /**
     * Marks an agent as having an unacknowledged completion (`done`).
     * Returns true if the agent was newly added to the unread done set.
     */
    public markUnreadDone(agentId: string): boolean {
        if (this.unacknowledgedDone.has(agentId)) {
            return false;
        }
        this.unacknowledgedDone.add(agentId);
        return true;
    }

    /**
     * Acknowledges unread done/error markers for a single agent, and suppresses active
     * error urgency if the agent is currently reporting `statusType === 'error'`.
     */
    public acknowledge(agentId: string, currentAgents?: ParsedAgent[]): boolean {
        let changed = false;

        if (this.unacknowledgedDone.delete(agentId)) {
            changed = true;
        }
        if (this.unacknowledgedError.delete(agentId)) {
            changed = true;
        }

        if (this.isAgentCurrentlyInError(agentId, currentAgents) && !this.acknowledgedActiveErrors.has(agentId)) {
            this.acknowledgedActiveErrors.add(agentId);
            changed = true;
        }

        return changed;
    }

    /**
     * Acknowledges all unread or active-error agents belonging to the given workspace
     * (matching by workspaceId, or fallback label/cwd when workspaceId is missing).
     */
    public acknowledgeWorkspace(
        workspaceId: string,
        currentAgents: ParsedAgent[],
        options?: { workspaceLabel?: string; workspaceCwd?: string }
    ): boolean {
        if (!workspaceId) {
            return false;
        }
        const targetCwdNorm = normalizeCwd(options?.workspaceCwd);
        let changed = false;
        for (const agent of currentAgents) {
            const matchesId = agent.workspaceId === workspaceId;
            const matchesFallback = !agent.workspaceId && (
                (Boolean(options?.workspaceLabel) && agent.workspaceLabel === options?.workspaceLabel) ||
                (Boolean(targetCwdNorm) && normalizeCwd(agent.workspaceCwd) === targetCwdNorm)
            );
            if ((matchesId || matchesFallback) && this.acknowledge(agent.id, currentAgents)) {
                changed = true;
            }
        }
        return changed;
    }

    /**
     * Acknowledges all unread done/error agents and active error states across the session.
     */
    public acknowledgeAll(currentAgents?: ParsedAgent[]): boolean {
        let changed = false;

        if (this.unacknowledgedDone.size > 0) {
            this.unacknowledgedDone.clear();
            changed = true;
        }
        if (this.unacknowledgedError.size > 0) {
            this.unacknowledgedError.clear();
            changed = true;
        }

        if (currentAgents) {
            for (const agent of currentAgents) {
                if (agent.statusType === 'error' && !this.acknowledgedActiveErrors.has(agent.id)) {
                    this.acknowledgedActiveErrors.add(agent.id);
                    changed = true;
                }
            }
        } else {
            for (const [id, snapshot] of this.lastKnownAgents.entries()) {
                if (snapshot.statusType === 'error' && !this.acknowledgedActiveErrors.has(id)) {
                    this.acknowledgedActiveErrors.add(id);
                    changed = true;
                }
            }
        }

        return changed;
    }

    /**
     * Clears all tracked agent states, unread/acknowledged sets, and jump cursor anchors.
     */
    public reset(): void {
        this.unacknowledgedDone.clear();
        this.unacknowledgedError.clear();
        this.acknowledgedActiveErrors.clear();
        this.lastKnownAgents.clear();
        this.lastJumpedAgentId = null;
        this.nextCandidateAgentId = null;
    }

    /**
     * Returns shallow-cloned agents annotated with `unacknowledged`, `unacknowledgedReason`,
     * and `errorAcknowledged` metadata based on current tracker state.
     */
    public enrichAgents(agents: ParsedAgent[]): ParsedAgent[] {
        return agents.map((agent) => {
            const clone: ParsedAgent = { ...agent };
            delete clone.unacknowledgedReason;
            delete clone.errorAcknowledged;

            if (this.isUrgentError(agent)) {
                clone.unacknowledged = true;
                clone.unacknowledgedReason = 'error';
            } else if (agent.statusType === 'error' && this.acknowledgedActiveErrors.has(agent.id)) {
                clone.unacknowledged = false;
                clone.errorAcknowledged = true;
            } else if (this.unacknowledgedDone.has(agent.id)) {
                clone.unacknowledged = true;
                clone.unacknowledgedReason = 'done';
            } else {
                clone.unacknowledged = false;
            }

            return clone;
        });
    }

    /**
     * Builds the prioritized attention queue ordered by Tier 0 (`blocked`),
     * Tier 1 (`error`), and Tier 2 (`unreadDone`), oldest `statusChangedAt` first within each tier.
     */
    public getAttentionQueue(agents: ParsedAgent[]): AttentionQueueEntry[] {
        const entries: AttentionQueueEntry[] = [];

        for (const agent of agents) {
            const reason = this.classifyAttentionReason(agent);
            if (reason) {
                entries.push({ agent, reason });
            }
        }

        entries.sort((a, b) => {
            const tierDiff = TIER_ORDER[a.reason] - TIER_ORDER[b.reason];
            if (tierDiff !== 0) {
                return tierDiff;
            }

            const timeA = a.agent.statusChangedAt ?? Number.POSITIVE_INFINITY;
            const timeB = b.agent.statusChangedAt ?? Number.POSITIVE_INFINITY;
            if (timeA !== timeB) {
                return timeA - timeB;
            }

            const wsA = a.agent.workspaceLabel || a.agent.workspaceId || '';
            const wsB = b.agent.workspaceLabel || b.agent.workspaceId || '';
            const wsDiff = compareStrings(wsA, wsB);
            if (wsDiff !== 0) {
                return wsDiff;
            }

            return compareStrings(a.agent.id, b.agent.id);
        });

        return entries;
    }

    /**
     * Computes urgent and unread attention counts consistent with `getAttentionQueue`.
     */
    public getSummary(agents: ParsedAgent[]): AttentionSummary {
        let blockedCount = 0;
        let errorCount = 0;
        let unreadDoneCount = 0;

        for (const agent of agents) {
            const reason = this.classifyAttentionReason(agent);
            if (reason === 'blocked') {
                blockedCount++;
            } else if (reason === 'error') {
                errorCount++;
            } else if (reason === 'unreadDone') {
                unreadDoneCount++;
            }
        }

        const urgentCount = blockedCount + errorCount;
        return {
            blockedCount,
            errorCount,
            urgentCount,
            unreadDoneCount,
            totalAttentionCount: urgentCount + unreadDoneCount
        };
    }

    /**
     * Selects the next agent in the cyclic attention queue while preserving linear
     * progression when the previously jumped item is auto-acknowledged and leaves the queue.
     */
    public pickNextAttentionAgent(agents: ParsedAgent[]): AttentionJumpResult | undefined {
        const queue = this.getAttentionQueue(agents);
        if (queue.length === 0) {
            this.lastJumpedAgentId = null;
            this.nextCandidateAgentId = null;
            return undefined;
        }

        let chosenIdx = 0;
        const lastIdx = this.lastJumpedAgentId !== null
            ? queue.findIndex(entry => entry.agent.id === this.lastJumpedAgentId)
            : -1;
        if (lastIdx !== -1) {
            chosenIdx = (lastIdx + 1) % queue.length;
        } else if (this.nextCandidateAgentId !== null) {
            const candidateIdx = queue.findIndex(entry => entry.agent.id === this.nextCandidateAgentId);
            if (candidateIdx !== -1) {
                chosenIdx = candidateIdx;
            }
        }

        const chosen = queue[chosenIdx];
        this.lastJumpedAgentId = chosen.agent.id;
        this.nextCandidateAgentId = queue.length > 1
            ? queue[(chosenIdx + 1) % queue.length].agent.id
            : null;

        return {
            agent: chosen.agent,
            reason: chosen.reason,
            index: chosenIdx,
            total: queue.length
        };
    }

    private isUrgentError(agent: ParsedAgent): boolean {
        return (agent.statusType === 'error' && !this.acknowledgedActiveErrors.has(agent.id))
            || this.unacknowledgedError.has(agent.id);
    }

    private classifyAttentionReason(agent: ParsedAgent): AttentionReason | undefined {
        if (isAgentBlocked(agent)) {
            return 'blocked';
        }
        if (this.isUrgentError(agent)) {
            return 'error';
        }
        if (this.unacknowledgedDone.has(agent.id)) {
            return 'unreadDone';
        }
        return undefined;
    }

    private isAgentCurrentlyInError(agentId: string, currentAgents?: ParsedAgent[]): boolean {
        if (currentAgents) {
            return currentAgents.some(agent => agent.id === agentId && agent.statusType === 'error');
        }
        return this.lastKnownAgents.get(agentId)?.statusType === 'error';
    }

    private pruneMissingAgents(currentIds: Set<string>): void {
        const collections: Array<{ keys(): IterableIterator<string>; delete(key: string): boolean }> = [
            this.lastKnownAgents,
            this.unacknowledgedDone,
            this.unacknowledgedError,
            this.acknowledgedActiveErrors
        ];
        for (const collection of collections) {
            for (const id of collection.keys()) {
                if (!currentIds.has(id)) {
                    collection.delete(id);
                }
            }
        }
        if (this.lastJumpedAgentId !== null && !currentIds.has(this.lastJumpedAgentId)) {
            this.lastJumpedAgentId = null;
        }
        if (this.nextCandidateAgentId !== null && !currentIds.has(this.nextCandidateAgentId)) {
            this.nextCandidateAgentId = null;
        }
    }
}
