/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { ParsedAgent } from './parsers';
import { HerdrSessionSnapshot, isSafeCliTargetId, sanitizeSessionName } from './socketClient';

export const MAX_HISTORY_ENTRIES = 50;
export const FOCUS_SETTLE_DELAY_MS = 250;
export const WORKSPACE_AFFINITY_MS = 1000;
export const ECHO_SUPPRESSION_MS = 800;

export type FocusSource = 'collie' | 'snapshot';

export interface FocusHistoryTarget {
    sessionName: string;
    target: string;
    isAgent: boolean;
    displayLabel: string;
    workspaceId?: string;
    tabId?: string;
}

export interface FocusHistoryEntry extends FocusHistoryTarget {
    recordedAt: number;
    source: FocusSource;
    coalescedFromWorkspaceId?: string;
}

export interface FocusHistoryStateSummary {
    canGoBack: boolean;
    canGoForward: boolean;
    length: number;
    cursor: number;
}

export interface FocusHistoryCoordinatorOptions {
    onSettled?: (sessionName: string, changed: boolean) => void;
    now?: () => number;
}

interface SessionStackState {
    entries: FocusHistoryEntry[];
    cursor: number;
}

interface NavigationTargetDescriptor {
    target: string;
    isAgent?: boolean;
    workspaceId?: string;
    coalescedFromWorkspaceId?: string;
    tabId?: string;
}

interface ProgrammaticLockState {
    depth: number;
    token: number;
    targetInfo: NavigationTargetDescriptor;
}

interface EchoSuppressionWindow extends NavigationTargetDescriptor {
    endedAt: number;
    untilMs: number;
}

function normalizeSessionKey(sessionName?: string): string {
    return sanitizeSessionName(sessionName) || 'default';
}

function isValidHistoryTargetId(id: unknown): id is string {
    if (!isSafeCliTargetId(id)) {
        return false;
    }
    const trimmed = id.trim();
    return trimmed !== '.'
        && trimmed !== '..'
        && !trimmed.includes('..')
        && !trimmed.includes('/')
        && !trimmed.includes('\\');
}

function inferWorkspaceIdFromTarget(target: string): string | undefined {
    const colonIdx = target.indexOf(':');
    if (colonIdx <= 0) {
        return undefined;
    }
    const candidate = target.slice(0, colonIdx).trim();
    return isValidHistoryTargetId(candidate) ? candidate : undefined;
}

function normalizeTarget(raw: FocusHistoryTarget): FocusHistoryTarget | null {
    if (!raw || !isValidHistoryTargetId(raw.target)) {
        return null;
    }
    const trimmedTarget = raw.target.trim();

    let normalizedWorkspaceId: string | undefined;
    if (raw.workspaceId !== undefined && raw.workspaceId !== '') {
        if (!isValidHistoryTargetId(raw.workspaceId)) {
            return null;
        }
        normalizedWorkspaceId = raw.workspaceId.trim();
    }

    let normalizedTabId: string | undefined;
    if (raw.tabId !== undefined && raw.tabId !== '') {
        if (!isValidHistoryTargetId(raw.tabId)) {
            return null;
        }
        normalizedTabId = raw.tabId.trim();
    }

    const sessionName = normalizeSessionKey(raw.sessionName);
    const displayLabel = typeof raw.displayLabel === 'string' && raw.displayLabel.trim()
        ? raw.displayLabel.trim()
        : trimmedTarget;

    return {
        sessionName,
        target: trimmedTarget,
        isAgent: Boolean(raw.isAgent),
        displayLabel,
        ...(normalizedWorkspaceId ? { workspaceId: normalizedWorkspaceId } : {}),
        ...(normalizedTabId ? { tabId: normalizedTabId } : {})
    };
}

function isSameFocusTarget(a: FocusHistoryTarget, b: FocusHistoryTarget): boolean {
    return a.sessionName === b.sessionName
        && a.isAgent === b.isAgent
        && a.target === b.target
        && (a.tabId ?? '') === (b.tabId ?? '');
}

function isPlaceholderLabel(label: string, target: string): boolean {
    return !label || label === target || label === `Workspace ${target}`;
}

function enrichEntryMetadata(entry: FocusHistoryEntry, incoming: FocusHistoryTarget): void {
    if (
        incoming.displayLabel
        && (
            (isPlaceholderLabel(entry.displayLabel, entry.target) && !isPlaceholderLabel(incoming.displayLabel, incoming.target))
            || incoming.displayLabel.startsWith(`${entry.displayLabel} [`)
        )
    ) {
        entry.displayLabel = incoming.displayLabel;
    }
    if (!entry.workspaceId && incoming.workspaceId) {
        entry.workspaceId = incoming.workspaceId;
    }
}

function matchesEchoTarget(echo: NavigationTargetDescriptor, incoming: FocusHistoryTarget): boolean {
    if (!echo.target) {
        return false;
    }
    if (incoming.target === echo.target) {
        if (echo.isAgent === undefined) {
            return !echo.tabId || !incoming.tabId || incoming.tabId === echo.tabId;
        }
        if (incoming.isAgent === echo.isAgent || !incoming.isAgent) {
            return !echo.tabId || !incoming.tabId || incoming.tabId === echo.tabId;
        }
    }
    if (echo.isAgent === true && !incoming.isAgent) {
        if (incoming.target === echo.workspaceId || incoming.target === echo.coalescedFromWorkspaceId) {
            return true;
        }
    }
    if (echo.isAgent === false) {
        if (
            incoming.workspaceId !== undefined
            && (incoming.workspaceId === echo.target || incoming.workspaceId === echo.coalescedFromWorkspaceId)
        ) {
            return true;
        }
    }
    if (echo.isAgent === undefined) {
        const inferredEchoWs = inferWorkspaceIdFromTarget(echo.target);
        if (!incoming.isAgent && inferredEchoWs && incoming.target === inferredEchoWs) {
            return true;
        }
        if (incoming.workspaceId === echo.target) {
            return true;
        }
    }
    return false;
}

/**
 * Extracts a validated FocusHistoryTarget from a settled Herdr session snapshot and parsed agent list.
 * Prefers an active ParsedAgent matching `focused_pane_id` and falls back to the focused workspace/tab.
 */
export function extractSnapshotFocusTarget(
    snapshot: HerdrSessionSnapshot | null | undefined,
    agents: readonly ParsedAgent[],
    sessionName: string
): FocusHistoryTarget | null {
    if (!snapshot) {
        return null;
    }

    const normalizedSession = normalizeSessionKey(sessionName);
    const rawPaneId = typeof snapshot.focused_pane_id === 'string' ? snapshot.focused_pane_id.trim() : '';
    const rawWorkspaceId = typeof snapshot.focused_workspace_id === 'string' ? snapshot.focused_workspace_id.trim() : '';
    const rawTabId = typeof snapshot.focused_tab_id === 'string' ? snapshot.focused_tab_id.trim() : '';

    if (!rawPaneId && !rawWorkspaceId) {
        return null;
    }
    if (rawPaneId && !isValidHistoryTargetId(rawPaneId)) {
        return null;
    }
    if (rawTabId && !isValidHistoryTargetId(rawTabId)) {
        return null;
    }
    if (rawWorkspaceId && !isValidHistoryTargetId(rawWorkspaceId)) {
        return null;
    }

    const matchedAgent = rawPaneId ? agents.find(agent => agent.id === rawPaneId) : undefined;
    if (matchedAgent) {
        if (!isValidHistoryTargetId(matchedAgent.id)) {
            return null;
        }
        const resolvedWsId = matchedAgent.workspaceId?.trim()
            || (rawWorkspaceId || undefined)
            || inferWorkspaceIdFromTarget(matchedAgent.id);
        if (resolvedWsId && !isValidHistoryTargetId(resolvedWsId)) {
            return null;
        }

        const wsLabel = matchedAgent.workspaceLabel
            || (resolvedWsId ? snapshot.workspaces?.find(ws => ws.workspace_id === resolvedWsId)?.label : undefined);
        const agentName = matchedAgent.name?.trim() || matchedAgent.id;
        const displayLabel = wsLabel ? `${agentName} [${wsLabel}]` : agentName;

        return {
            sessionName: normalizedSession,
            target: matchedAgent.id,
            isAgent: true,
            displayLabel,
            ...(resolvedWsId ? { workspaceId: resolvedWsId } : {})
        };
    }

    const paneWorkspaceId = rawPaneId
        ? snapshot.panes?.find(pane => pane.pane_id === rawPaneId)?.workspace_id?.trim()
        : undefined;
    const fallbackWorkspaceId = rawWorkspaceId || paneWorkspaceId || '';
    if (!fallbackWorkspaceId || !isValidHistoryTargetId(fallbackWorkspaceId)) {
        return null;
    }

    const matchedWs = snapshot.workspaces?.find(ws => ws.workspace_id === fallbackWorkspaceId);
    const displayLabel = matchedWs?.label?.trim()
        || (matchedWs?.number !== undefined ? `Workspace ${matchedWs.number}` : fallbackWorkspaceId);

    return {
        sessionName: normalizedSession,
        target: fallbackWorkspaceId,
        isAgent: false,
        displayLabel,
        workspaceId: fallbackWorkspaceId,
        ...(rawTabId ? { tabId: rawTabId } : {})
    };
}

/**
 * Pure, VS Code-independent per-session Back/Forward focus history state machine
 * with workspace-to-first-agent coalescing, stale target pruning, and echo suppression.
 */
export class FocusHistory {
    private readonly stacks = new Map<string, SessionStackState>();
    private readonly programmaticLocks = new Map<string, ProgrammaticLockState>();
    private readonly echoWindows = new Map<string, EchoSuppressionWindow>();
    private readonly cancelListeners = new Set<(sessionName?: string) => void>();
    private nextLockToken = 1;

    /**
     * Subscribes to navigation lock / session clear events that must cancel pending snapshot timers.
     * @internal
     */
    public onDidCancelPending(listener: (sessionName?: string) => void): () => void {
        this.cancelListeners.add(listener);
        return () => {
            this.cancelListeners.delete(listener);
        };
    }

    /**
     * Records a Collie-initiated focus/attach action for the target's session.
     * Returns true if a new entry was pushed.
     */
    public recordCollieAttach(target: FocusHistoryTarget, nowMs: number = Date.now()): boolean {
        const normalized = normalizeTarget(target);
        if (!normalized) {
            return false;
        }
        const sessionKey = normalized.sessionName;
        if (this.isSuppressedByNavigation(sessionKey, normalized, nowMs)) {
            return false;
        }

        const stack = this.getOrCreateStack(sessionKey);
        const current = stack.cursor >= 0 ? stack.entries[stack.cursor] : undefined;

        if (current) {
            if (isSameFocusTarget(current, normalized)) {
                enrichEntryMetadata(current, normalized);
                return false;
            }
            // Re-clicking the same workspace that already coalesced to its active agent must not duplicate.
            if (
                !normalized.isAgent
                && !normalized.tabId
                && current.coalescedFromWorkspaceId
                && current.coalescedFromWorkspaceId === normalized.target
            ) {
                return false;
            }
        }

        const coalescedFromWorkspaceId = (
            !normalized.isAgent
            && !normalized.tabId
            && (!normalized.workspaceId || normalized.workspaceId === normalized.target)
        )
            ? normalized.target
            : undefined;

        const entry: FocusHistoryEntry = {
            ...normalized,
            recordedAt: nowMs,
            source: 'collie',
            ...(coalescedFromWorkspaceId ? { coalescedFromWorkspaceId } : {})
        };

        this.pushEntry(stack, entry);
        return true;
    }

    /**
     * Records or coalesces a settled snapshot focus target observed from the Herdr daemon.
     * Returns true if the stack was seeded, upgraded, or advanced.
     */
    public observeSnapshotFocus(target: FocusHistoryTarget, nowMs: number = Date.now()): boolean {
        const normalized = normalizeTarget(target);
        if (!normalized) {
            return false;
        }
        const sessionKey = normalized.sessionName;
        if (this.isSuppressedByNavigation(sessionKey, normalized, nowMs)) {
            return false;
        }

        const stack = this.getOrCreateStack(sessionKey);
        if (stack.entries.length === 0) {
            this.pushEntry(stack, {
                ...normalized,
                recordedAt: nowMs,
                source: 'snapshot'
            });
            return true;
        }

        const current = stack.entries[stack.cursor];
        const coalesceOutcome = this.tryCoalesceWorkspaceEntry(stack, current, normalized, nowMs);
        if (coalesceOutcome === 'upgraded') {
            return true;
        }
        if (coalesceOutcome === 'collapsed') {
            return false;
        }

        // Initial shell-pane settle for an untabbed workspace attach enriches tabId without duplicating.
        if (
            current
            && stack.cursor === stack.entries.length - 1
            && !current.isAgent
            && !current.tabId
            && !normalized.isAgent
            && current.coalescedFromWorkspaceId === normalized.target
            && nowMs - current.recordedAt >= 0
            && nowMs - current.recordedAt <= WORKSPACE_AFFINITY_MS
        ) {
            if (normalized.tabId) {
                current.tabId = normalized.tabId;
            }
            enrichEntryMetadata(current, normalized);
            this.collapseDuplicateTopEntry(stack);
            return false;
        }

        if (current && isSameFocusTarget(current, normalized)) {
            enrichEntryMetadata(current, normalized);
            return false;
        }

        this.pushEntry(stack, {
            ...normalized,
            recordedAt: nowMs,
            source: 'snapshot'
        });
        return true;
    }

    /**
     * Acquires a programmatic navigation lock for the session and cancels any pending snapshot timer.
     */
    public beginProgrammaticNavigation(
        sessionName: string,
        target: FocusHistoryTarget | FocusHistoryEntry | string,
        _nowMs: number = Date.now()
    ): number {
        const sessionKey = normalizeSessionKey(sessionName);
        const token = this.nextLockToken++;
        const targetInfo = this.resolveNavigationDescriptor(sessionKey, target);
        const existing = this.programmaticLocks.get(sessionKey);
        const depth = (existing?.depth ?? 0) + 1;

        this.programmaticLocks.set(sessionKey, { depth, token, targetInfo });
        this.echoWindows.delete(sessionKey);
        this.notifyCancelPending(sessionKey);
        return token;
    }

    /**
     * Releases the programmatic navigation lock and activates the post-attach echo suppression window.
     */
    public endProgrammaticNavigation(sessionName: string, nowMs: number = Date.now()): void {
        const sessionKey = normalizeSessionKey(sessionName);
        const lock = this.programmaticLocks.get(sessionKey);
        if (!lock || lock.depth <= 0) {
            return;
        }

        lock.depth -= 1;
        if (lock.depth === 0) {
            this.programmaticLocks.delete(sessionKey);
            if (lock.targetInfo.target) {
                this.echoWindows.set(sessionKey, {
                    ...lock.targetInfo,
                    endedAt: nowMs,
                    untilMs: nowMs + ECHO_SUPPRESSION_MS
                });
            }
        }
    }

    /**
     * Aborts an in-flight programmatic navigation without installing an echo suppression window,
     * rolling back `stack.cursor` only if `token` is still the latest navigation lock.
     */
    public abortProgrammaticNavigation(
        sessionName: string,
        token?: number,
        restoreCursorOrAnchor?: number | Pick<FocusHistoryEntry, 'target' | 'isAgent' | 'tabId' | 'recordedAt'>
    ): boolean {
        const sessionKey = normalizeSessionKey(sessionName);
        const lock = this.programmaticLocks.get(sessionKey);
        if (!lock || lock.depth <= 0) {
            return false;
        }

        const matchesLatestToken = token === undefined || lock.token === token;
        lock.depth -= 1;
        if (lock.depth === 0) {
            this.programmaticLocks.delete(sessionKey);
        }

        if (!matchesLatestToken || restoreCursorOrAnchor === undefined) {
            return matchesLatestToken;
        }

        const stack = this.stacks.get(sessionKey);
        if (!stack || stack.entries.length === 0) {
            return matchesLatestToken;
        }

        if (typeof restoreCursorOrAnchor === 'number') {
            if (Number.isInteger(restoreCursorOrAnchor) && restoreCursorOrAnchor >= 0 && restoreCursorOrAnchor < stack.entries.length) {
                stack.cursor = restoreCursorOrAnchor;
            }
            return matchesLatestToken;
        }

        const restoredIdx = stack.entries.findIndex((entry) =>
            entry.target === restoreCursorOrAnchor.target
            && entry.isAgent === restoreCursorOrAnchor.isAgent
            && (entry.tabId ?? '') === (restoreCursorOrAnchor.tabId ?? '')
            && entry.recordedAt === restoreCursorOrAnchor.recordedAt
        );
        if (restoredIdx !== -1) {
            stack.cursor = restoredIdx;
        }
        return matchesLatestToken;
    }

    /**
     * Returns true while a programmatic Back/Forward/History attach is actively in flight for the session.
     */
    public isNavigatingProgrammatically(sessionName: string): boolean {
        const lock = this.programmaticLocks.get(normalizeSessionKey(sessionName));
        return Boolean(lock && lock.depth > 0);
    }

    /**
     * Moves the session cursor back or forward, skipping and pruning dead targets when `isTargetLive` is supplied.
     */
    public navigate(
        direction: 'back' | 'forward',
        sessionName: string,
        isTargetLive?: (entry: FocusHistoryEntry) => boolean
    ): FocusHistoryEntry | undefined {
        const stack = this.stacks.get(normalizeSessionKey(sessionName));
        if (!stack || stack.entries.length === 0 || stack.cursor < 0) {
            return undefined;
        }

        const liveCheck = isTargetLive ?? (() => true);
        const current = stack.entries[stack.cursor];
        if (direction === 'back') {
            if (stack.cursor === 0) {
                return undefined;
            }
            for (let i = stack.cursor - 1; i >= 0; i--) {
                const candidate = stack.entries[i];
                if (!liveCheck(candidate)) {
                    continue;
                }
                if (isSameFocusTarget(candidate, current)) {
                    this.mergeDuplicateEntryMetadata(current, candidate);
                    continue;
                }
                const removeCount = stack.cursor - 1 - i;
                if (removeCount > 0) {
                    stack.entries.splice(i + 1, removeCount);
                }
                stack.cursor = i;
                return { ...stack.entries[stack.cursor] };
            }
            // All prior entries are dead or collapsed duplicates; prune them while keeping cursor on the current entry.
            stack.entries.splice(0, stack.cursor);
            stack.cursor = 0;
            return undefined;
        }

        if (stack.cursor >= stack.entries.length - 1) {
            return undefined;
        }
        for (let i = stack.cursor + 1; i < stack.entries.length; i++) {
            const candidate = stack.entries[i];
            if (!liveCheck(candidate)) {
                continue;
            }
            if (isSameFocusTarget(candidate, current)) {
                this.mergeDuplicateEntryMetadata(current, candidate);
                continue;
            }
            const removeCount = i - stack.cursor - 1;
            if (removeCount > 0) {
                stack.entries.splice(stack.cursor + 1, removeCount);
            }
            stack.cursor += 1;
            return { ...stack.entries[stack.cursor] };
        }
        stack.entries.splice(stack.cursor + 1);
        return undefined;
    }

    /**
     * Jumps directly to a specific history index for the session, pruning the target if it is no longer live.
     */
    public navigateToIndex(
        sessionName: string,
        index: number,
        isTargetLive?: (entry: FocusHistoryEntry) => boolean
    ): FocusHistoryEntry | undefined {
        const stack = this.stacks.get(normalizeSessionKey(sessionName));
        if (!stack || !Number.isInteger(index) || index < 0 || index >= stack.entries.length) {
            return undefined;
        }

        const candidate = stack.entries[index];
        if (isTargetLive && !isTargetLive(candidate)) {
            stack.entries.splice(index, 1);
            if (stack.entries.length === 0) {
                stack.cursor = -1;
            } else if (index < stack.cursor) {
                stack.cursor -= 1;
            } else if (index === stack.cursor) {
                stack.cursor = Math.min(stack.cursor, stack.entries.length - 1);
            }
            this.deduplicateAdjacentEntries(stack);
            return undefined;
        }

        stack.cursor = index;
        return { ...stack.entries[stack.cursor] };
    }

    /**
     * Returns shallow clones of all recorded history entries for the session in oldest-to-newest order.
     */
    public getEntries(sessionName: string): FocusHistoryEntry[] {
        const stack = this.stacks.get(normalizeSessionKey(sessionName));
        return stack ? stack.entries.map(entry => ({ ...entry })) : [];
    }

    /**
     * Returns current Back/Forward availability and cursor metadata for the session.
     */
    public getSummary(sessionName: string): FocusHistoryStateSummary {
        const stack = this.stacks.get(normalizeSessionKey(sessionName));
        if (!stack || stack.entries.length === 0 || stack.cursor < 0) {
            return {
                canGoBack: false,
                canGoForward: false,
                length: 0,
                cursor: -1
            };
        }
        return {
            canGoBack: stack.cursor > 0,
            canGoForward: stack.cursor < stack.entries.length - 1,
            length: stack.entries.length,
            cursor: stack.cursor
        };
    }

    /**
     * Clears history, navigation lock, and echo suppression state for a single session.
     */
    public clearSession(sessionName: string): void {
        const sessionKey = normalizeSessionKey(sessionName);
        this.stacks.delete(sessionKey);
        this.programmaticLocks.delete(sessionKey);
        this.echoWindows.delete(sessionKey);
        this.notifyCancelPending(sessionKey);
    }

    /**
     * Clears all session histories, navigation locks, and echo windows.
     */
    public reset(): void {
        this.stacks.clear();
        this.programmaticLocks.clear();
        this.echoWindows.clear();
        this.notifyCancelPending(undefined);
    }

    private getOrCreateStack(sessionKey: string): SessionStackState {
        let stack = this.stacks.get(sessionKey);
        if (!stack) {
            stack = { entries: [], cursor: -1 };
            this.stacks.set(sessionKey, stack);
        }
        return stack;
    }

    private pushEntry(stack: SessionStackState, entry: FocusHistoryEntry): void {
        if (stack.cursor >= 0 && stack.cursor < stack.entries.length - 1) {
            stack.entries.splice(stack.cursor + 1);
        }
        stack.entries.push(entry);
        while (stack.entries.length > MAX_HISTORY_ENTRIES) {
            stack.entries.shift();
        }
        stack.cursor = stack.entries.length - 1;
    }

    private tryCoalesceWorkspaceEntry(
        stack: SessionStackState,
        current: FocusHistoryEntry | undefined,
        incoming: FocusHistoryTarget,
        nowMs: number
    ): 'none' | 'upgraded' | 'collapsed' {
        if (
            !current
            || stack.cursor !== stack.entries.length - 1
            || current.isAgent
            || !current.coalescedFromWorkspaceId
            || !incoming.isAgent
        ) {
            return 'none';
        }
        const elapsed = nowMs - current.recordedAt;
        if (elapsed < 0 || elapsed > WORKSPACE_AFFINITY_MS) {
            return 'none';
        }
        const incomingWorkspaceId = incoming.workspaceId || inferWorkspaceIdFromTarget(incoming.target);
        if (incomingWorkspaceId !== current.coalescedFromWorkspaceId) {
            return 'none';
        }

        stack.entries[stack.cursor] = {
            sessionName: current.sessionName,
            target: incoming.target,
            isAgent: true,
            displayLabel: incoming.displayLabel || current.displayLabel,
            workspaceId: incomingWorkspaceId,
            recordedAt: nowMs,
            source: current.source,
            coalescedFromWorkspaceId: current.coalescedFromWorkspaceId
        };
        return this.collapseDuplicateTopEntry(stack) ? 'collapsed' : 'upgraded';
    }

    private mergeDuplicateEntryMetadata(target: FocusHistoryEntry, source: FocusHistoryEntry): void {
        enrichEntryMetadata(target, source);
        if (!target.coalescedFromWorkspaceId && source.coalescedFromWorkspaceId) {
            target.coalescedFromWorkspaceId = source.coalescedFromWorkspaceId;
        }
    }

    private deduplicateAdjacentEntries(stack: SessionStackState): void {
        if (stack.entries.length <= 1) {
            return;
        }
        const deduped: FocusHistoryEntry[] = [];
        let newCursor = stack.cursor;
        for (let i = 0; i < stack.entries.length; i++) {
            const entry = stack.entries[i];
            const prev = deduped[deduped.length - 1];
            if (prev && isSameFocusTarget(prev, entry)) {
                this.mergeDuplicateEntryMetadata(prev, entry);
                if (i <= stack.cursor) {
                    newCursor -= 1;
                }
            } else {
                deduped.push(entry);
            }
        }
        stack.entries = deduped;
        if (deduped.length === 0) {
            stack.cursor = -1;
        } else if (stack.cursor >= 0) {
            stack.cursor = Math.max(0, Math.min(newCursor, deduped.length - 1));
        }
    }

    private collapseDuplicateTopEntry(stack: SessionStackState): boolean {
        if (stack.cursor <= 0 || stack.cursor !== stack.entries.length - 1) {
            return false;
        }
        const top = stack.entries[stack.cursor];
        const prev = stack.entries[stack.cursor - 1];
        if (!isSameFocusTarget(prev, top)) {
            return false;
        }
        this.mergeDuplicateEntryMetadata(prev, top);
        stack.entries.pop();
        stack.cursor = stack.entries.length - 1;
        return true;
    }

    private isSuppressedByNavigation(
        sessionKey: string,
        incoming: FocusHistoryTarget,
        nowMs: number
    ): boolean {
        if (this.isNavigatingProgrammatically(sessionKey)) {
            return true;
        }

        const echo = this.echoWindows.get(sessionKey);
        if (!echo) {
            return false;
        }
        if (nowMs < echo.endedAt || nowMs > echo.untilMs) {
            this.echoWindows.delete(sessionKey);
            return false;
        }
        if (matchesEchoTarget(echo, incoming)) {
            return true;
        }

        // User jumped to a distinct target inside the echo window; stop suppressing.
        this.echoWindows.delete(sessionKey);
        return false;
    }

    private resolveNavigationDescriptor(
        sessionKey: string,
        target: FocusHistoryTarget | FocusHistoryEntry | string
    ): NavigationTargetDescriptor {
        if (typeof target === 'string') {
            const trimmed = target.trim();
            const stack = this.stacks.get(sessionKey);
            const current = stack && stack.cursor >= 0 ? stack.entries[stack.cursor] : undefined;
            if (current && current.target === trimmed) {
                return {
                    target: current.target,
                    isAgent: current.isAgent,
                    workspaceId: current.workspaceId,
                    coalescedFromWorkspaceId: current.coalescedFromWorkspaceId,
                    tabId: current.tabId
                };
            }
            return {
                target: isValidHistoryTargetId(trimmed) ? trimmed : '',
                isAgent: undefined
            };
        }

        const coalescedFromWorkspaceId = 'coalescedFromWorkspaceId' in target
            ? target.coalescedFromWorkspaceId
            : undefined;
        return {
            target: target.target?.trim() || '',
            isAgent: Boolean(target.isAgent),
            workspaceId: target.workspaceId?.trim() || undefined,
            coalescedFromWorkspaceId,
            tabId: target.tabId?.trim() || undefined
        };
    }

    private notifyCancelPending(sessionKey?: string): void {
        for (const listener of this.cancelListeners) {
            listener(sessionKey);
        }
    }
}

/**
 * Debounced snapshot focus observer that waits for rapid Herdr TUI focus transitions
 * to settle before recording into FocusHistory, cancelling cleanly on navigation or disposal.
 */
export class FocusHistoryCoordinator {
    private readonly pendingBySession = new Map<string, NodeJS.Timeout>();
    private readonly delayMs: number;
    private readonly onSettled?: (sessionName: string, changed: boolean) => void;
    private readonly now: () => number;
    private unsubscribeCancelListener?: () => void;
    private disposed = false;

    constructor(
        private readonly history: FocusHistory,
        delayMs: number = FOCUS_SETTLE_DELAY_MS,
        options?: FocusHistoryCoordinatorOptions
    ) {
        this.delayMs = Math.max(0, delayMs);
        this.onSettled = options?.onSettled;
        this.now = options?.now ?? (() => Date.now());
        this.unsubscribeCancelListener = this.history.onDidCancelPending((sessionName) => {
            this.cancelPending(sessionName);
        });
    }

    /**
     * Schedules a debounced focus history update from the latest session snapshot and agent list.
     */
    public scheduleSnapshot(
        snapshot: HerdrSessionSnapshot | null | undefined,
        agents: readonly ParsedAgent[],
        sessionName: string
    ): void {
        if (this.disposed) {
            return;
        }
        const sessionKey = normalizeSessionKey(sessionName);
        if (this.history.isNavigatingProgrammatically(sessionKey)) {
            return;
        }
        if (!snapshot) {
            this.cancelPending(sessionKey);
            return;
        }
        const target = extractSnapshotFocusTarget(snapshot, agents, sessionKey);
        if (!target) {
            return;
        }
        this.scheduleTarget(target);
    }

    /**
     * Schedules a debounced `observeSnapshotFocus` call for a pre-extracted target.
     */
    public scheduleTarget(target: FocusHistoryTarget): void {
        if (this.disposed) {
            return;
        }
        const normalized = normalizeTarget(target);
        if (!normalized) {
            return;
        }
        const sessionKey = normalized.sessionName;
        if (this.history.isNavigatingProgrammatically(sessionKey)) {
            return;
        }

        this.cancelPending(sessionKey);
        const timer = setTimeout(() => {
            this.pendingBySession.delete(sessionKey);
            if (this.disposed) {
                return;
            }
            const changed = this.history.observeSnapshotFocus(normalized, this.now());
            this.onSettled?.(sessionKey, changed);
        }, this.delayMs);
        this.pendingBySession.set(sessionKey, timer);
    }

    /**
     * Cancels any pending snapshot debounce timer for the given session, or all sessions when omitted.
     */
    public cancelPending(sessionName?: string): void {
        if (sessionName !== undefined) {
            const sessionKey = normalizeSessionKey(sessionName);
            const timer = this.pendingBySession.get(sessionKey);
            if (timer) {
                clearTimeout(timer);
                this.pendingBySession.delete(sessionKey);
            }
            return;
        }
        for (const timer of this.pendingBySession.values()) {
            clearTimeout(timer);
        }
        this.pendingBySession.clear();
    }

    /**
     * Returns true if a debounced snapshot update is currently pending for the session (or any session).
     */
    public hasPending(sessionName?: string): boolean {
        if (sessionName !== undefined) {
            return this.pendingBySession.has(normalizeSessionKey(sessionName));
        }
        return this.pendingBySession.size > 0;
    }

    /**
     * Cancels all pending timers, detaches history listeners, and disables future scheduling.
     */
    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.cancelPending();
        this.unsubscribeCancelListener?.();
        this.unsubscribeCancelListener = undefined;
    }
}
