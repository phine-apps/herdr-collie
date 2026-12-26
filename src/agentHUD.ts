/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import { HerdrSocketClient, HerdrSessionSnapshot, isSafeCliTargetId, validateSessionName } from './socketClient';
import {
    ParsedAgent,
    AgentStatusType,
    BlockedKind,
    isAgentBlocked,
    classifyAgentStatus,
    parseSnapshotAgents,
    parseWorkspaces,
    parsePanes,
    parseAgents,
    extractCleanOutputSummary
} from './parsers';
import { execHerdr } from './executors';
import {
    formatWorkspaceProblems,
    formatDurationCompact,
    sortAgents,
    formatAgentDisplay,
    getEffectiveAgentBadgeIcon,
    safeRealPath,
    isSameOrSubPath,
    isRelativePathWithinRoot
} from './formatters';
import { AttentionTracker, AttentionSummary, AttentionJumpResult } from './attentionTracker';
import { isWorkspaceTrusted } from './workspaceTrust';

export type AutoVerifyMode = 'prompt' | 'auto' | 'off';

export interface AgentDoneEvent {
    agent: ParsedAgent;
    sessionName: string;
    diagnosticErrors: number;
    autoVerifyPassed: boolean;
}

export interface AgentHUDSnapshotEvent {
    snapshot: HerdrSessionSnapshot | null;
    agents: ParsedAgent[];
    sessionName: string;
}

function isValidDispatchTargetId(id: unknown): id is string {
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

export interface AutoVerifyDiagnosticsSummary {
    totalErrors: number;
    fileCount: number;
    problemsByFile: { [file: string]: { line: number; severity: 'Error' | 'Warning'; message: string }[] };
}



/**
 * Collects Error-severity diagnostics from VS Code Language Server, optionally scoped to an agent's workspace CWD
 */
export function collectWorkspaceErrorsForAgent(agentCwd?: string): AutoVerifyDiagnosticsSummary {
    const problemsByFile: { [file: string]: { line: number; severity: 'Error' | 'Warning'; message: string }[] } = {};
    let totalErrors = 0;
    let fileCount = 0;

    if (!vscode || !vscode.languages || typeof vscode.languages.getDiagnostics !== 'function') {
        return { totalErrors: 0, fileCount: 0, problemsByFile };
    }

    let allDiagnostics: Array<[vscode.Uri | string, readonly vscode.Diagnostic[]]>;
    try {
        allDiagnostics = vscode.languages.getDiagnostics();
    } catch {
        return { totalErrors: 0, fileCount: 0, problemsByFile };
    }

    if (!Array.isArray(allDiagnostics)) {
        return { totalErrors: 0, fileCount: 0, problemsByFile };
    }

    const hasAbsoluteCwd = Boolean(agentCwd && path.isAbsolute(agentCwd));
    const cwdReal = hasAbsoluteCwd && agentCwd ? safeRealPath(agentCwd) : '';

    for (const entry of allDiagnostics) {
        if (!Array.isArray(entry) || entry.length < 2 || !entry[0] || !Array.isArray(entry[1])) {
            continue;
        }
        const [uri, fileDiagnostics] = entry;
        if (fileDiagnostics.length === 0) continue;

        const scheme = typeof uri === 'object' && uri !== null ? uri.scheme : undefined;
        const fsPath: string = typeof uri === 'string' ? uri : (uri.fsPath || uri.path || '');
        if ((scheme && scheme !== 'file') || !fsPath || !path.isAbsolute(fsPath)) {
            continue;
        }
        const fileReal = hasAbsoluteCwd ? safeRealPath(fsPath) : fsPath;
        if (hasAbsoluteCwd && !isSameOrSubPath(fileReal, cwdReal)) {
            continue;
        }

        const errorSeverity = vscode.DiagnosticSeverity ? vscode.DiagnosticSeverity.Error : 0;
        const errors = fileDiagnostics.filter((d) => d && (d.severity === errorSeverity || d.severity === 0));
        if (errors.length === 0) continue;

        let relPath = '';
        if (hasAbsoluteCwd && cwdReal && fileReal && path.isAbsolute(fileReal)) {
            const candidate = path.relative(cwdReal, fileReal).replace(/\\/g, '/');
            if (isRelativePathWithinRoot(candidate)) {
                relPath = candidate;
            }
        }
        if (!relPath) {
            relPath = (vscode.workspace && typeof vscode.workspace.asRelativePath === 'function')
                ? vscode.workspace.asRelativePath(uri)
                : (fsPath ? path.basename(fsPath) : 'unknown');
        }

        problemsByFile[relPath] = errors.map((d) => ({
            line: (d.range?.start?.line ?? 0) + 1,
            severity: 'Error' as const,
            message: String(d.message || '')
        }));

        totalErrors += errors.length;
        fileCount++;
    }

    return { totalErrors, fileCount, problemsByFile };
}

/**
 * Formats collected workspace error diagnostics into a closed-loop verification prompt for the agent
 */
export function formatAutoVerifyDiagnosticsPrompt(
    summary: AutoVerifyDiagnosticsSummary,
    attempt?: number,
    maxRetries?: number
): string {
    if (!summary || summary.totalErrors === 0) {
        return '';
    }
    const basePrompt = formatWorkspaceProblems(summary.problemsByFile);
    if (!basePrompt) {
        return '';
    }
    if (attempt !== undefined && maxRetries !== undefined) {
        return `[Auto-Verify Loop ${attempt}/${maxRetries}] ${basePrompt}`;
    }
    return basePrompt;
}

/**
 * Safely escapes markdown characters and eliminates newlines for markdown table cells
 */
export function escapeMarkdownTableCell(str: string): string {
    if (!str) return '-';
    return str
        .replace(/[\r\n]+/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/`/g, "'")
        .replace(/[\[\]]/g, '')
        .trim() || '-';
}

export class AgentHUD implements vscode.Disposable {
    private statusBarItem: vscode.StatusBarItem;
    private previousAgentStates: Map<string, { status: string; statusType: AgentStatusType; name: string; isWorking: boolean; isBlocked: boolean; workspaceId?: string; statusChangedAt: number; latestOutput?: string }> = new Map();
    private autoVerifyRetryCounts: Map<string, number> = new Map();
    private isDisposed = false;
    private notifiedBlockedAgents: Set<string> = new Set();
    private notifiedErrorAgents: Set<string> = new Set();
    private pendingSocketErrorAgents: Map<string, ParsedAgent> = new Map();
    private pendingAcknowledgedErrors: Map<string, number> = new Map();
    private attentionTracker = new AttentionTracker();
    private latestSnapshot: HerdrSessionSnapshot | null = null;
    private latestRawAgents: ParsedAgent[] = [];
    private latestEnrichedAgents: ParsedAgent[] = [];
    private refreshSequence = 0;
    private refreshCompletedSeq = 0;
    private _onDidChangeBlockedCount = new vscode.EventEmitter<number>();
    public readonly onDidChangeBlockedCount = this._onDidChangeBlockedCount.event;
    private _onDidChangeUrgentCount = new vscode.EventEmitter<number>();
    public readonly onDidChangeUrgentCount = this._onDidChangeUrgentCount.event;
    private _onDidChangeAttentionState = new vscode.EventEmitter<void>();
    public readonly onDidChangeAttentionState = this._onDidChangeAttentionState.event;
    private _onDidAgentDone = new vscode.EventEmitter<AgentDoneEvent>();
    public readonly onDidAgentDone = this._onDidAgentDone.event;
    private _onDidUpdateSnapshot = new vscode.EventEmitter<AgentHUDSnapshotEvent>();
    public readonly onDidUpdateSnapshot = this._onDidUpdateSnapshot.event;
    private currentBlockedCount = 0;
    private currentUrgentCount = 0;
    private currentAttentionSummary: AttentionSummary = {
        blockedCount: 0,
        errorCount: 0,
        urgentCount: 0,
        unreadDoneCount: 0,
        totalAttentionCount: 0
    };
    private connectListener?: () => void;
    private eventListener?: (event: unknown) => void;
    private disconnectListener?: () => void;
    private errorListener?: () => void;
    private eventRefreshTimer: NodeJS.Timeout | null = null;
    private eventRefreshFirstScheduledAt: number | null = null;
    private readonly eventRefreshMaxWaitMs = 500;

    constructor(
        private socketClient: HerdrSocketClient,
        private getSessionName: () => string
    ) {
        this.statusBarItem = vscode.window.createStatusBarItem(
            'herdr-collie.statusBarHUD',
            vscode.StatusBarAlignment.Right,
            100
        );
        this.statusBarItem.command = 'herdr-collie.showAgentHUD';
        this.statusBarItem.name = 'Herdr Collie Agent HUD';
        this.updateHUDText([]);
        this.statusBarItem.show();

        this.setupSocketEvents(this.socketClient);
    }

    public updateSocketClient(newSocketClient: HerdrSocketClient, options?: { refresh?: boolean }): void {
        this.refreshSequence++;
        this.refreshCompletedSeq = this.refreshSequence;
        this.cleanupSocketEvents();
        this.previousAgentStates.clear();
        this.notifiedBlockedAgents.clear();
        this.notifiedErrorAgents.clear();
        this.pendingSocketErrorAgents.clear();
        this.pendingAcknowledgedErrors.clear();
        this.autoVerifyRetryCounts.clear();
        this.attentionTracker.reset();
        this.latestSnapshot = null;
        this.latestRawAgents = [];
        this.latestEnrichedAgents = [];
        this.updateHUDText([]);
        this.socketClient = newSocketClient;
        this.setupSocketEvents(this.socketClient);
        if (options?.refresh !== false) {
            this.refresh();
        }
    }

    private scheduleEventRefresh(delayMs: number = 30): void {
        if (this.isDisposed) return;
        const now = Date.now();
        if (this.eventRefreshFirstScheduledAt === null) {
            this.eventRefreshFirstScheduledAt = now;
        }
        const remainingMaxWait = Math.max(0, this.eventRefreshMaxWaitMs - (now - this.eventRefreshFirstScheduledAt));
        const effectiveDelayMs = Math.min(delayMs, remainingMaxWait);
        if (this.eventRefreshTimer) {
            clearTimeout(this.eventRefreshTimer);
        }
        this.eventRefreshTimer = setTimeout(() => {
            this.eventRefreshTimer = null;
            this.eventRefreshFirstScheduledAt = null;
            if (this.isDisposed) return;
            const maxAgeMs = (this.pendingSocketErrorAgents.size > 0 || this.pendingAcknowledgedErrors.size > 0) ? 0 : 150;
            void this.refresh({ maxAgeMs });
        }, effectiveDelayMs);
    }

    private setupSocketEvents(client: HerdrSocketClient): void {
        this.connectListener = () => this.refresh();
        this.eventListener = (event: unknown) => {
            this.handleSocketEvent(event);
            this.scheduleEventRefresh(30);
        };
        this.disconnectListener = () => {
            this.refreshSequence++;
            this.refreshCompletedSeq = this.refreshSequence;
            if (this.eventRefreshTimer) {
                clearTimeout(this.eventRefreshTimer);
                this.eventRefreshTimer = null;
            }
            this.eventRefreshFirstScheduledAt = null;
            this.previousAgentStates.clear();
            this.notifiedBlockedAgents.clear();
            this.notifiedErrorAgents.clear();
            this.pendingSocketErrorAgents.clear();
            this.pendingAcknowledgedErrors.clear();
            this.autoVerifyRetryCounts.clear();
            this.attentionTracker.reset();
            this.latestSnapshot = null;
            this.latestRawAgents = [];
            this.latestEnrichedAgents = [];
            this.updateHUDText([]);
            this._onDidUpdateSnapshot.fire({
                snapshot: null,
                agents: [],
                sessionName: this.getSessionName()
            });
        };

        this.errorListener = () => {};

        client.on('connect', this.connectListener);
        client.on('event', this.eventListener);
        client.on('disconnect', this.disconnectListener);
        client.on('error', this.errorListener);
    }

    private cleanupSocketEvents(): void {
        if (this.eventRefreshTimer) {
            clearTimeout(this.eventRefreshTimer);
            this.eventRefreshTimer = null;
        }
        this.eventRefreshFirstScheduledAt = null;
        if (this.socketClient && typeof this.socketClient.off === 'function') {
            if (this.connectListener) {
                this.socketClient.off('connect', this.connectListener);
                this.connectListener = undefined;
            }
            if (this.eventListener) {
                this.socketClient.off('event', this.eventListener);
                this.eventListener = undefined;
            }
            if (this.disconnectListener) {
                this.socketClient.off('disconnect', this.disconnectListener);
                this.disconnectListener = undefined;
            }
            if (this.errorListener) {
                this.socketClient.off('error', this.errorListener);
                this.errorListener = undefined;
            }
        }
    }

    private parseSocketBlockedKind(event: Record<string, unknown>): BlockedKind | undefined {
        const raw = event.blocked_kind ?? event.kind;
        if (typeof raw !== 'string') {
            return undefined;
        }
        const normalized = raw.trim().toLowerCase();
        if (normalized === 'permission' || normalized === 'question' || normalized === 'auth') {
            return normalized;
        }
        return undefined;
    }

    private parseSocketStatusMessage(event: Record<string, unknown>): string | undefined {
        const raw = event.status_message ?? event.msg;
        if (typeof raw !== 'string') {
            return undefined;
        }
        return extractCleanOutputSummary(raw.replace(/[\r\n]+/g, ' '), 120);
    }

    private firstNonEmptyString(...candidates: unknown[]): string | undefined {
        for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate.trim().length > 0) {
                return candidate.trim();
            }
        }
        return undefined;
    }

    private handleSocketEvent(rawEvent: unknown): void {
        if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return;
        const envelope = rawEvent as Record<string, unknown>;
        const nestedData = envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : undefined;
        const event: Record<string, unknown> = nestedData ? { ...envelope, ...nestedData } : envelope;
        const eventKind = this.firstNonEmptyString(envelope.event, envelope.type, nestedData?.type);
        const isAgentEventKind = Boolean(eventKind && /^(?:agent[._]|pane[._]agent[._])/i.test(eventKind));
        const explicitAgentStatus = this.firstNonEmptyString(nestedData?.agent_status, envelope.agent_status);
        const agentStatus = explicitAgentStatus
            ?? (isAgentEventKind ? this.firstNonEmptyString(nestedData?.status, envelope.status) : undefined);
        const classified = agentStatus ? classifyAgentStatus(agentStatus) : undefined;
        const isBlockedEvent = eventKind === 'agent.blocked' || classified?.statusType === 'blocked';
        const isErrorEvent = !isBlockedEvent && (eventKind === 'agent.error' || classified?.statusType === 'error');
        if (!isBlockedEvent && !isErrorEvent) {
            return;
        }

        const agentId = nestedData
            ? this.firstNonEmptyString(nestedData.pane_id, nestedData.agent_id, nestedData.id, nestedData.agent, envelope.pane_id, envelope.agent)
            : this.firstNonEmptyString(envelope.pane_id, envelope.agent_id, envelope.id, envelope.agent);
        if (!agentId) return;

        const agentName = this.firstNonEmptyString(
            nestedData?.name,
            envelope.name,
            nestedData?.display_agent,
            envelope.display_agent,
            nestedData?.agent,
            envelope.agent
        ) ?? agentId;
        const prev = this.previousAgentStates.get(agentId);
        const workspaceId = this.firstNonEmptyString(
            nestedData?.workspace_id,
            nestedData?.workspaceId,
            nestedData?.workspace,
            envelope.workspace_id,
            envelope.workspaceId,
            envelope.workspace
        ) ?? prev?.workspaceId;
        const rawOut = event.last_output ?? event.latest_output ?? event.summary ?? event.last_line ?? event.message;
        const latestOutput = typeof rawOut === 'string' ? extractCleanOutputSummary(rawOut) : prev?.latestOutput;
        const statusMessage = this.parseSocketStatusMessage(event);
        const config = vscode.workspace.getConfiguration('herdr-collie');
        const enableNotifications = config.get<boolean>('agentHUD.enableNotifications', true);

        if (isBlockedEvent) {
            if (this.notifiedBlockedAgents.has(agentId)) return;
            if (!enableNotifications) return;

            this.notifiedBlockedAgents.add(agentId);
            const blockedKind = this.parseSocketBlockedKind(event);
            void this.triggerBlockedNotification({
                id: agentId,
                name: agentName,
                status: agentStatus || 'blocked',
                statusType: 'blocked',
                statusIcon: '🔴',
                isWorking: false,
                isBlocked: true,
                ...(blockedKind !== undefined ? { blockedKind } : {}),
                ...(statusMessage !== undefined ? { statusMessage } : {}),
                workspaceId,
                statusChangedAt: prev?.statusType === 'blocked' ? prev.statusChangedAt : Date.now(),
                ...(latestOutput !== undefined ? { latestOutput } : {})
            }).catch(() => {});
            return;
        }

        if (prev?.statusType === 'error' || this.notifiedErrorAgents.has(agentId)) return;
        const errorAgent: ParsedAgent = {
            id: agentId,
            name: agentName,
            status: agentStatus || 'error',
            statusType: 'error',
            statusIcon: '❌',
            isWorking: false,
            isBlocked: false,
            isError: true,
            ...(statusMessage !== undefined ? { statusMessage } : {}),
            workspaceId,
            statusChangedAt: Date.now(),
            ...(latestOutput !== undefined ? { latestOutput } : {})
        };
        this.pendingSocketErrorAgents.set(agentId, errorAgent);
        if (enableNotifications && !this.isAgentActivelyFocused(errorAgent, this.getSessionName(), this.latestSnapshot)) {
            this.notifiedErrorAgents.add(agentId);
            void this.triggerErrorNotification(errorAgent).catch(() => {});
        }
    }

    /**
     * Enriches parsed agents with tracked state transition timestamps, latest output summaries,
     * and AttentionTracker unacknowledged/acknowledged flags
     */
    public enrichAgentsWithStateMetadata(agents: ParsedAgent[], nowMs: number = Date.now()): ParsedAgent[] {
        const enrichedMeta = agents.map(agent => {
            const prev = this.previousAgentStates.get(agent.id);
            const statusChangedAt = typeof agent.statusChangedAt === 'number'
                ? agent.statusChangedAt
                : (prev && prev.statusType === agent.statusType ? prev.statusChangedAt : nowMs);
            const latestOutput = agent.latestOutput ?? prev?.latestOutput;
            return {
                ...agent,
                statusChangedAt,
                ...(latestOutput !== undefined ? { latestOutput } : {})
            };
        });
        return this.attentionTracker.enrichAgents(enrichedMeta);
    }

    /**
     * Refreshes agents list and updates HUD & notifications
     */
    public async refresh(options?: { maxAgeMs?: number }): Promise<void> {
        if (this.isDisposed) return;

        const seq = ++this.refreshSequence;
        let fetchedSnapshot: HerdrSessionSnapshot | null = null;
        const sessionName = this.getSessionName();
        const agents = await this.fetchAgentsWithCliFallback(
            options?.maxAgeMs ?? 0,
            this.socketClient,
            sessionName,
            (snap) => { fetchedSnapshot = snap; }
        );
        if (this.isDisposed || seq !== this.refreshSequence) return;

        this.latestSnapshot = fetchedSnapshot;
        this.processAgentStateTransitions(agents, Date.now(), fetchedSnapshot);
        this.refreshCompletedSeq = seq;
        this._onDidUpdateSnapshot.fire({
            snapshot: this.latestSnapshot,
            agents: [...this.latestEnrichedAgents],
            sessionName
        });
    }

    /**
     * Returns a shallow copy of the latest parsed agents for the active session.
     */
    public getLatestRawAgents(): ParsedAgent[] {
        return [...this.latestRawAgents];
    }

    /**
     * Returns a shallow copy of the latest enriched agents (including AttentionTracker flags).
     */
    public getLatestEnrichedAgents(): ParsedAgent[] {
        return [...this.latestEnrichedAgents];
    }

    /**
     * Returns the latest Herdr session snapshot observed by the HUD (or null if unavailable).
     */
    public getLatestSnapshot(): HerdrSessionSnapshot | null {
        return this.latestSnapshot;
    }

    /**
     * Resolves active agents from the given socket client, falling back to `herdr agent list` CLI
     * when the socket is disconnected and the workspace is trusted.
     */
    private async fetchAgentsWithCliFallback(
        maxAgeMs: number = 0,
        client: HerdrSocketClient = this.socketClient,
        sessionName: string = this.getSessionName(),
        onSnapshot?: (snapshot: HerdrSessionSnapshot | null) => void
    ): Promise<ParsedAgent[]> {
        if (client.isConnected) {
            const snapshot = await client.getSnapshot(maxAgeMs);
            if (this.isDisposed) return [];
            if (snapshot) {
                onSnapshot?.(snapshot);
                return parseSnapshotAgents(snapshot);
            }
        }
        onSnapshot?.(null);

        if (!client.isConnected && isWorkspaceTrusted(vscode)) {
            return await new Promise<ParsedAgent[]>((resolve) => {
                const sessionArgs = ['--session', sessionName];
                let rawWorkspaces = '';
                let rawPanes = '';
                let rawAgents = '';
                let pending = 3;

                const checkDone = () => {
                    pending--;
                    if (pending > 0) return;

                    if (!rawAgents) {
                        resolve([]);
                        return;
                    }
                    const parsedPanes = rawPanes ? parsePanes(rawPanes) : [];
                    const parsedWorkspaces = rawWorkspaces ? parseWorkspaces(rawWorkspaces, parsedPanes, os.homedir()) : [];
                    resolve(parseAgents(rawAgents, parsedWorkspaces));
                };

                execHerdr([...sessionArgs, 'workspace', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) rawWorkspaces = stdout;
                    checkDone();
                });

                execHerdr([...sessionArgs, 'pane', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) rawPanes = stdout;
                    checkDone();
                });

                execHerdr([...sessionArgs, 'agent', 'list'], { skipAutoStart: true }, (err, stdout) => {
                    if (!err && stdout) rawAgents = stdout;
                    checkDone();
                });
            });
        }

        return [];
    }

    /**
     * Checks whether the active VS Code terminal is a live Herdr terminal currently focused on `agent`
     */
    private isAgentActivelyFocused(
        agent: ParsedAgent,
        sessionName: string,
        snapshot?: HerdrSessionSnapshot | null
    ): boolean {
        const activeTerminal = vscode.window?.activeTerminal;
        if (!activeTerminal || activeTerminal.exitStatus !== undefined) {
            return false;
        }
        const termName = activeTerminal.name || '';
        const matchesBase =
            (sessionName === 'default' && (termName === 'Herdr' || termName === 'Herdr (default)')) ||
            termName === `Herdr (${sessionName})`;
        const matchesWorkspaceTerm =
            (sessionName === 'default' && (termName.startsWith('Herdr Workspace:') || termName.startsWith('Herdr Workspace (default):'))) ||
            termName.startsWith(`Herdr Workspace (${sessionName}):`);
        const matchesAgentTerm =
            (sessionName === 'default' && (termName.startsWith('Herdr Agent:') || termName.startsWith('Herdr Agent (default):'))) ||
            termName.startsWith(`Herdr Agent (${sessionName}):`);

        if (!matchesBase && !matchesWorkspaceTerm && !matchesAgentTerm) {
            return false;
        }

        const focusedPaneId = snapshot
            ? (snapshot.focused_pane_id ||
                (Array.isArray(snapshot.panes) ? snapshot.panes.find(p => p?.focused)?.pane_id : undefined))
            : undefined;
        const focusedWorkspaceId = snapshot
            ? (snapshot.focused_workspace_id ||
                (Array.isArray(snapshot.workspaces) ? snapshot.workspaces.find(w => w?.focused)?.workspace_id : undefined))
            : undefined;

        const hasPositiveSnapshotFocus = (): boolean => {
            if (!focusedPaneId && !focusedWorkspaceId) {
                return false;
            }
            if (focusedPaneId) {
                if (focusedPaneId !== agent.id) {
                    return false;
                }
                if (focusedWorkspaceId && agent.workspaceId && agent.workspaceId !== focusedWorkspaceId) {
                    return false;
                }
                return true;
            }
            return Boolean(focusedWorkspaceId && agent.workspaceId === focusedWorkspaceId);
        };

        if (matchesBase) {
            return hasPositiveSnapshotFocus();
        }

        const colonIdx = termName.indexOf(':');
        const suffix = colonIdx >= 0 ? termName.slice(colonIdx + 1).trim() : '';

        if (matchesWorkspaceTerm) {
            if (focusedPaneId || focusedWorkspaceId) {
                return hasPositiveSnapshotFocus();
            }
            return Boolean(suffix && (suffix === agent.workspaceLabel || suffix === agent.workspaceId));
        }

        const matchesAgentSuffix = Boolean(
            suffix && (
                suffix === agent.id ||
                (Boolean(agent.name) && (suffix === agent.name || suffix.startsWith(`${agent.name} [`)))
            )
        );
        if (!matchesAgentSuffix) {
            return false;
        }
        if (focusedPaneId && focusedPaneId !== agent.id) {
            return false;
        }
        if (focusedWorkspaceId && agent.workspaceId !== focusedWorkspaceId) {
            if (!(focusedPaneId && focusedPaneId === agent.id && !agent.workspaceId)) {
                return false;
            }
        }

        return true;
    }

    private refreshFromCachedState(emitAttentionStateChange: boolean = false): void {
        if (this.isDisposed) {
            return;
        }
        this.latestEnrichedAgents = this.attentionTracker.enrichAgents(this.latestRawAgents);
        this.updateHUDText(this.latestEnrichedAgents);
        if (emitAttentionStateChange) {
            this._onDidChangeAttentionState.fire();
        }
    }

    /**
     * Detects status changes and triggers interactive notifications
     */
    private processAgentStateTransitions(
        currentAgents: ParsedAgent[],
        nowMs: number = Date.now(),
        snapshot: HerdrSessionSnapshot | null = this.latestSnapshot,
        options?: { suppressPopups?: boolean }
    ): void {
        const config = vscode.workspace.getConfiguration('herdr-collie');
        const enableNotifications = config.get<boolean>('agentHUD.enableNotifications', true);
        const allowPopups = !options?.suppressPopups && enableNotifications;
        const sessionName = this.getSessionName();
        const capturedSocketClient = this.socketClient;
        const previousIds = new Set(this.previousAgentStates.keys());

        for (const agent of currentAgents) {
            const prev = this.previousAgentStates.get(agent.id);
            const statusChangedAt = typeof agent.statusChangedAt === 'number'
                ? agent.statusChangedAt
                : (prev && prev.statusType === agent.statusType ? prev.statusChangedAt : nowMs);
            const latestOutput = agent.latestOutput ?? prev?.latestOutput;

            agent.statusChangedAt = statusChangedAt;
            if (latestOutput !== undefined) {
                agent.latestOutput = latestOutput;
            }
        }

        const reconcileResult = this.attentionTracker.reconcile(currentAgents, {
            isVisibleActive: (agent) => this.isAgentActivelyFocused(agent, sessionName, snapshot)
        });

        const currentIds = new Set<string>();
        for (const agent of currentAgents) {
            currentIds.add(agent.id);
            const wasPreviouslySeen = previousIds.has(agent.id);
            if (!isAgentBlocked(agent)) {
                this.notifiedBlockedAgents.delete(agent.id);
            }
            if (agent.statusType === 'error') {
                this.pendingSocketErrorAgents.delete(agent.id);
                if (this.pendingAcknowledgedErrors.has(agent.id)) {
                    this.attentionTracker.acknowledge(agent.id, currentAgents);
                    this.pendingAcknowledgedErrors.delete(agent.id);
                    this.notifiedErrorAgents.add(agent.id);
                } else if (!wasPreviouslySeen) {
                    // Pre-existing error on initial connect or session switch: keep silent on future socket events
                    this.notifiedErrorAgents.add(agent.id);
                }
            } else {
                this.notifiedErrorAgents.delete(agent.id);
                this.pendingSocketErrorAgents.delete(agent.id);
                if (agent.statusType === 'working') {
                    this.pendingAcknowledgedErrors.delete(agent.id);
                } else {
                    const pendingAckAt = this.pendingAcknowledgedErrors.get(agent.id);
                    if (pendingAckAt !== undefined && nowMs - pendingAckAt > 2000) {
                        this.pendingAcknowledgedErrors.delete(agent.id);
                    }
                }
            }
            this.previousAgentStates.set(agent.id, {
                status: agent.status,
                statusType: agent.statusType,
                name: agent.name,
                isWorking: agent.isWorking,
                isBlocked: agent.isBlocked,
                workspaceId: agent.workspaceId,
                statusChangedAt: agent.statusChangedAt!,
                latestOutput: agent.latestOutput
            });
        }

        // Clean up removed agents (including short-lived panes only seen via socket events)
        const trackedCollections: Array<{ keys(): IterableIterator<string>; delete(key: string): boolean }> = [
            this.previousAgentStates,
            this.notifiedBlockedAgents,
            this.notifiedErrorAgents,
            this.pendingSocketErrorAgents,
            this.pendingAcknowledgedErrors,
            this.autoVerifyRetryCounts
        ];
        for (const collection of trackedCollections) {
            for (const id of Array.from(collection.keys())) {
                if (!currentIds.has(id)) {
                    collection.delete(id);
                }
            }
        }

        this.latestRawAgents = currentAgents;
        this.latestEnrichedAgents = this.attentionTracker.enrichAgents(currentAgents);
        this.updateHUDText(this.latestEnrichedAgents, nowMs);

        for (const agent of reconcileResult.newlyBlocked) {
            if (!this.notifiedBlockedAgents.has(agent.id) && allowPopups) {
                this.notifiedBlockedAgents.add(agent.id);
                void this.triggerBlockedNotification(agent).catch(() => {});
            }
        }

        for (const agent of reconcileResult.newlyErrored) {
            if (!this.notifiedErrorAgents.has(agent.id) && allowPopups && !this.isAgentActivelyFocused(agent, sessionName, snapshot)) {
                this.notifiedErrorAgents.add(agent.id);
                void this.triggerErrorNotification(agent).catch(() => {});
            }
        }

        for (const agent of reconcileResult.newlyDone) {
            const isFocusedActive = this.isAgentActivelyFocused(agent, sessionName, snapshot);
            void this.handleAgentDoneTransition(
                agent,
                enableNotifications,
                sessionName,
                capturedSocketClient,
                isFocusedActive,
                Boolean(options?.suppressPopups)
            ).catch(() => {});
        }
    }

    private isNotificationContextValid(
        agentName: string,
        capturedSession: string,
        capturedSocketClient: HerdrSocketClient,
        warnOnSessionMismatch: boolean
    ): boolean {
        if (this.isDisposed) {
            return false;
        }
        if (this.socketClient !== capturedSocketClient || this.getSessionName() !== capturedSession) {
            if (warnOnSessionMismatch) {
                vscode.window.showWarningMessage(
                    l10n.t("Ignored action for '{0}': active Herdr session changed while the notification was open.", agentName)
                );
            }
            return false;
        }
        return true;
    }

    /**
     * Displays interactive notification tailored by `blockedKind` when agent requires user input / approval
     */
    private async triggerBlockedNotification(agent: ParsedAgent): Promise<void> {
        const sessionName = this.getSessionName();
        const capturedSocketClient = this.socketClient;
        const approveBtn = l10n.t('Approve (y)');
        const denyBtn = l10n.t('Deny (n)');
        const replyBtn = l10n.t('Quick Reply...');
        const focusBtn = l10n.t('Focus Terminal');

        const detailSnippet = agent.statusMessage || agent.latestOutput;
        let baseMessage: string;
        let buttons: string[];
        if (agent.blockedKind === 'question') {
            baseMessage = l10n.t("❓ Agent '{0}' has a question:", agent.name);
            buttons = [replyBtn, focusBtn];
        } else if (agent.blockedKind === 'auth') {
            baseMessage = l10n.t("🔐 Agent '{0}' requires authentication:", agent.name);
            buttons = [focusBtn, replyBtn];
        } else {
            baseMessage = l10n.t("🤖 Agent '{0}' requires input / confirmation:", agent.name);
            buttons = [approveBtn, denyBtn, replyBtn, focusBtn];
        }
        const warningText = detailSnippet
            ? `${baseMessage} "${detailSnippet}"`
            : baseMessage;

        const action = await vscode.window.showWarningMessage(warningText, ...buttons);

        if (!action || !this.isNotificationContextValid(agent.name, sessionName, capturedSocketClient, true)) {
            return;
        }

        if (action === approveBtn) {
            const sent = await this.sendKeysToAgent(agent.id, ['y', 'enter'], sessionName, capturedSocketClient);
            if (sent) {
                vscode.window.showInformationMessage(l10n.t("Approved tool execution for '{0}' (Sent 'y')", agent.name));
            } else {
                vscode.window.showErrorMessage(l10n.t("Failed to send input to '{0}'.", agent.name));
            }
        } else if (action === denyBtn) {
            const sent = await this.sendKeysToAgent(agent.id, ['n', 'enter'], sessionName, capturedSocketClient);
            if (sent) {
                vscode.window.showInformationMessage(l10n.t("Denied tool execution for '{0}' (Sent 'n')", agent.name));
            } else {
                vscode.window.showErrorMessage(l10n.t("Failed to send input to '{0}'.", agent.name));
            }
        } else if (action === replyBtn) {
            const reply = await vscode.window.showInputBox({
                title: l10n.t('Reply to Agent: {0}', agent.name),
                prompt: l10n.t('Enter reply to send to the agent'),
                placeHolder: l10n.t('e.g. yes, proceed with tests')
            });
            if (reply !== undefined && reply.trim().length > 0) {
                if (!this.isNotificationContextValid(agent.name, sessionName, capturedSocketClient, true)) {
                    return;
                }
                const sent = await this.sendInputToAgent(agent.id, reply.trim(), ['enter'], sessionName, capturedSocketClient);
                if (sent) {
                    vscode.window.showInformationMessage(l10n.t("Sent reply to '{0}'", agent.name));
                } else {
                    vscode.window.showErrorMessage(l10n.t("Failed to send reply to '{0}'.", agent.name));
                }
            }
        } else if (action === focusBtn) {
            vscode.commands.executeCommand('herdr-collie.attachWorkspace', agent.id, true, this.getAgentDisplayName(agent), sessionName, agent.workspaceId);
        }
    }

    /**
     * Displays interactive error notification when an agent transitions into an error state
     */
    private async triggerErrorNotification(agent: ParsedAgent): Promise<void> {
        const sessionName = this.getSessionName();
        const capturedSocketClient = this.socketClient;
        const focusBtn = l10n.t('Focus Terminal');
        const peekBtn = l10n.t('Peek Output');
        const ackBtn = l10n.t('Acknowledge');

        const detailSnippet = agent.statusMessage || agent.latestOutput;
        const baseMessage = l10n.t("❌ Agent '{0}' encountered an error:", agent.name);
        const errorText = detailSnippet
            ? `${baseMessage} "${detailSnippet}"`
            : baseMessage;

        const action = await vscode.window.showErrorMessage(errorText, focusBtn, peekBtn, ackBtn);

        if (!action || !this.isNotificationContextValid(agent.name, sessionName, capturedSocketClient, true)) {
            return;
        }

        this.acknowledgeAgent(agent.id);
        if (action === focusBtn) {
            vscode.commands.executeCommand('herdr-collie.attachWorkspace', agent.id, true, this.getAgentDisplayName(agent), sessionName, agent.workspaceId);
        } else if (action === peekBtn) {
            vscode.commands.executeCommand('herdr-collie.peekAgentOutput', { targetId: agent.id });
        }
    }

    /**
     * Helper to compute consistent display label for agent
     */
    private getAgentDisplayName(agent: ParsedAgent): string {
        const wsBadge = agent.workspaceLabel || (agent.workspaceId ? l10n.t('Workspace {0}', agent.workspaceId) : '');
        const agentName = agent.name && agent.name !== agent.id ? agent.name : 'Agent';
        return wsBadge ? `${agentName} [${wsBadge}]` : agentName;
    }

    /**
     * Closed-loop verification gate when an agent transitions from working to done
     */
    private async handleAgentDoneTransition(
        agent: ParsedAgent,
        enableNotifications: boolean,
        sessionName: string = this.getSessionName(),
        capturedSocketClient: HerdrSocketClient = this.socketClient,
        isFocusedActive: boolean = false,
        suppressPopups: boolean = false
    ): Promise<void> {
        const config = vscode.workspace.getConfiguration('herdr-collie');
        const rawMode = config.get<string>('agentHUD.autoVerifyDiagnostics', 'prompt');
        const mode: AutoVerifyMode = (rawMode === 'auto' || rawMode === 'off' || rawMode === 'prompt') ? rawMode : 'prompt';

        const finalizeDone = async (
            diagnosticErrors: number,
            autoVerifyPassed: boolean,
            withErrorsSummary?: AutoVerifyDiagnosticsSummary,
            options?: { suppressToast?: boolean }
        ): Promise<void> => {
            const latest = this.latestRawAgents.find(a => a.id === agent.id);
            const stillMarkable = Boolean(latest && latest.statusType !== 'working');
            if (!isFocusedActive && stillMarkable && this.attentionTracker.markUnreadDone(agent.id)) {
                this.refreshFromCachedState(true);
            }
            const eventAgent = this.latestEnrichedAgents.find(a => a.id === agent.id) ?? agent;
            this._onDidAgentDone.fire({
                agent: eventAgent,
                sessionName,
                diagnosticErrors,
                autoVerifyPassed
            });
            if (enableNotifications && !isFocusedActive && !suppressPopups && !options?.suppressToast) {
                if (withErrorsSummary) {
                    await this.triggerDoneWithErrorsNotification(agent, withErrorsSummary, sessionName, capturedSocketClient);
                } else {
                    await this.triggerDoneNotification(agent, sessionName, capturedSocketClient);
                }
            }
        };

        if (mode === 'off' || !agent.workspaceCwd || !path.isAbsolute(agent.workspaceCwd)) {
            this.autoVerifyRetryCounts.delete(agent.id);
            await finalizeDone(0, true);
            return;
        }

        const summary = collectWorkspaceErrorsForAgent(agent.workspaceCwd);
        if (summary.totalErrors === 0) {
            this.autoVerifyRetryCounts.delete(agent.id);
            await finalizeDone(0, true);
            return;
        }

        if (mode === 'auto' && isWorkspaceTrusted(vscode)) {
            const rawMaxRetries = config.get<number>('agentHUD.autoVerifyMaxRetries', 2);
            const maxRetries = Math.max(1, Math.min(5, typeof rawMaxRetries === 'number' ? rawMaxRetries : 2));
            const currentRetries = this.autoVerifyRetryCounts.get(agent.id) || 0;

            if (currentRetries < maxRetries) {
                const attempt = currentRetries + 1;
                const prompt = formatAutoVerifyDiagnosticsPrompt(summary, attempt, maxRetries);
                const sent = await this.sendPromptToAgent(agent.id, prompt, agent.workspaceCwd, sessionName, capturedSocketClient);
                if (!this.isNotificationContextValid(agent.name, sessionName, capturedSocketClient, false)) {
                    return;
                }
                if (!sent) {
                    if (enableNotifications) {
                        vscode.window.showErrorMessage(l10n.t("Failed to send diagnostic error(s) back to '{0}'.", agent.name));
                    }
                    await finalizeDone(summary.totalErrors, false, undefined, { suppressToast: true });
                    return;
                }
                this.autoVerifyRetryCounts.set(agent.id, attempt);
                if (enableNotifications) {
                    vscode.window.showInformationMessage(
                        l10n.t("🔄 Auto-Verify ({0}/{1}): Sent {2} remaining error(s) back to '{3}'", attempt, maxRetries, summary.totalErrors, agent.name)
                    );
                }
                return;
            }

            // Circuit breaker reached: reset counter and escalate to human prompt
            this.autoVerifyRetryCounts.delete(agent.id);
        }

        await finalizeDone(summary.totalErrors, false, summary);
    }

    /**
     * Displays completion notification when no diagnostic errors remain (or verification is off)
     */
    private async triggerDoneNotification(
        agent: ParsedAgent,
        sessionName: string = this.getSessionName(),
        capturedSocketClient: HerdrSocketClient = this.socketClient
    ): Promise<void> {
        const focusBtn = l10n.t('Focus Terminal');
        const ackBtn = l10n.t('Acknowledge');

        const action = await vscode.window.showInformationMessage(
            l10n.t("✅ Agent '{0}' finished its task!", agent.name),
            focusBtn,
            ackBtn
        );

        if (!action || !this.isNotificationContextValid(agent.name, sessionName, capturedSocketClient, true)) {
            return;
        }
        if (action === focusBtn) {
            this.acknowledgeAgent(agent.id);
            vscode.commands.executeCommand('herdr-collie.attachWorkspace', agent.id, true, this.getAgentDisplayName(agent), sessionName, agent.workspaceId);
        } else if (action === ackBtn) {
            this.acknowledgeAgent(agent.id);
        }
    }

    /**
     * Displays interactive warning notification when agent finishes with remaining workspace errors
     */
    private async triggerDoneWithErrorsNotification(
        agent: ParsedAgent,
        summary: AutoVerifyDiagnosticsSummary,
        sessionName: string = this.getSessionName(),
        capturedSocketClient: HerdrSocketClient = this.socketClient
    ): Promise<void> {
        const sendErrorsBtn = l10n.t('Send Errors to Agent ({0})', summary.totalErrors);
        const focusBtn = l10n.t('Focus Terminal');
        const dismissBtn = l10n.t('Dismiss');

        const action = await vscode.window.showWarningMessage(
            l10n.t("⚠️ Agent '{0}' finished, but {1} error(s) remain in workspace.", agent.name, summary.totalErrors),
            sendErrorsBtn,
            focusBtn,
            dismissBtn
        );

        if (!action || action === dismissBtn || !this.isNotificationContextValid(agent.name, sessionName, capturedSocketClient, action === sendErrorsBtn || action === focusBtn)) {
            return;
        }

        this.acknowledgeAgent(agent.id);
        if (action === sendErrorsBtn) {
            const prompt = formatAutoVerifyDiagnosticsPrompt(summary);
            const sent = await this.sendPromptToAgent(agent.id, prompt, agent.workspaceCwd, sessionName, capturedSocketClient);
            if (sent) {
                vscode.window.showInformationMessage(
                    l10n.t("Sent {0} diagnostic error(s) back to '{1}'", summary.totalErrors, agent.name)
                );
            } else {
                vscode.window.showErrorMessage(l10n.t("Failed to send diagnostic error(s) back to '{0}'.", agent.name));
            }
        } else if (action === focusBtn) {
            vscode.commands.executeCommand('herdr-collie.attachWorkspace', agent.id, true, this.getAgentDisplayName(agent), sessionName, agent.workspaceId);
        }
    }

    private resolvePublicDispatchContext(
        agentId: string,
        sessionName?: string
    ): { safeAgentId: string; targetSession: string; socketOverride: HerdrSocketClient | null } | null {
        if (this.isDisposed || !isValidDispatchTargetId(agentId)) {
            return null;
        }
        const activeSession = this.getSessionName();
        let targetSession = activeSession;
        if (sessionName !== undefined) {
            const trimmedSession = sessionName.trim();
            if (validateSessionName(trimmedSession) !== null) {
                return null;
            }
            targetSession = trimmedSession;
        }
        const socketOverride = targetSession === activeSession ? this.socketClient : null;
        return {
            safeAgentId: agentId.trim(),
            targetSession,
            socketOverride
        };
    }

    /**
     * Sends key strokes (e.g. ['y', 'enter']) to an agent pane, routing non-active sessions via CLI `--session`.
     */
    public async sendKeyActionToAgent(agentId: string, keys: string[], sessionName?: string): Promise<boolean> {
        const dispatch = this.resolvePublicDispatchContext(agentId, sessionName);
        if (!dispatch || !Array.isArray(keys) || keys.length === 0 || keys.some(k => typeof k !== 'string' || k.length === 0)) {
            return false;
        }
        return await this.sendKeysToAgent(dispatch.safeAgentId, keys, dispatch.targetSession, dispatch.socketOverride);
    }

    /**
     * Sends text input (and optional trailing keys) to an agent pane, routing non-active sessions via CLI `--session`.
     */
    public async sendReplyInputToAgent(agentId: string, text: string, keys?: string[], sessionName?: string): Promise<boolean> {
        const dispatch = this.resolvePublicDispatchContext(agentId, sessionName);
        if (!dispatch || typeof text !== 'string') {
            return false;
        }
        if (keys !== undefined && (!Array.isArray(keys) || keys.some(k => typeof k !== 'string' || k.length === 0))) {
            return false;
        }
        return await this.sendInputToAgent(dispatch.safeAgentId, text, keys, dispatch.targetSession, dispatch.socketOverride);
    }

    /**
     * Sends a prompt string to an agent, routing non-active sessions via CLI `--session`.
     */
    public async sendPromptToAgentPublic(agentId: string, prompt: string, cwd?: string, sessionName?: string): Promise<boolean> {
        const dispatch = this.resolvePublicDispatchContext(agentId, sessionName);
        if (!dispatch || typeof prompt !== 'string' || !prompt.trim()) {
            return false;
        }
        return await this.sendPromptToAgent(dispatch.safeAgentId, prompt, cwd, dispatch.targetSession, dispatch.socketOverride);
    }

    /**
     * Sends a prompt string to an agent via socket or CLI fallback
     */
    private async sendPromptToAgent(
        agentId: string,
        prompt: string,
        cwd?: string,
        sessionOverride?: string,
        socketOverride?: HerdrSocketClient | null
    ): Promise<boolean> {
        if (!agentId || agentId.startsWith('-')) {
            return false;
        }
        const targetClient = socketOverride === undefined ? this.socketClient : socketOverride;
        if (targetClient?.isConnected) {
            try {
                await targetClient.sendAgentPrompt(agentId, prompt);
                return true;
            } catch {
                // Fallback to CLI if socket fails
            }
        }

        const session = sessionOverride ?? this.getSessionName();
        const sessionArgs = session ? ['--session', session] : [];
        return new Promise<boolean>((resolve) => {
            execHerdr([...sessionArgs, 'agent', 'prompt', '--', agentId, prompt], { cwd }, (err, _stdout, stderr) => {
                if (err) {
                    const errText = `${err.message || ''} ${stderr || ''}`;
                    if (!errText.includes('agent_not_found')) {
                        resolve(false);
                        return;
                    }
                    execHerdr([...sessionArgs, 'pane', 'send-text', '--', agentId, prompt], { cwd }, (fbErr) => {
                        if (fbErr) {
                            resolve(false);
                            return;
                        }
                        execHerdr([...sessionArgs, 'pane', 'send-keys', '--', agentId, 'enter'], { cwd }, (keyErr) => {
                            resolve(!keyErr);
                        });
                    });
                } else {
                    resolve(true);
                }
            });
        });
    }

    public getAutoVerifyRetryCount(agentId: string): number {
        return this.autoVerifyRetryCounts.get(agentId) || 0;
    }

    /**
     * Sends key strokes (e.g. ['y', 'enter']) to agent pane
     */
    private async sendKeysToAgent(
        agentId: string,
        keys: string[],
        sessionOverride?: string,
        socketOverride?: HerdrSocketClient | null
    ): Promise<boolean> {
        if (!agentId || agentId.startsWith('-')) return false;
        const targetClient = socketOverride === undefined ? this.socketClient : socketOverride;
        if (targetClient?.isConnected) {
            try {
                await targetClient.sendPaneKeys(agentId, keys);
                return true;
            } catch {
                // Fallback to CLI if socket fails
            }
        }

        const session = sessionOverride ?? this.getSessionName();
        const sessionArgs = session ? ['--session', session] : [];
        return await new Promise<boolean>((resolve) => {
            execHerdr([...sessionArgs, 'pane', 'send-keys', '--', agentId, ...keys], undefined, (err) => {
                resolve(!err);
            });
        });
    }

    /**
     * Sends text input string (and optional trailing keys like ['enter']) to agent pane
     */
    private async sendInputToAgent(
        agentId: string,
        text: string,
        keys?: string[],
        sessionOverride?: string,
        socketOverride?: HerdrSocketClient | null
    ): Promise<boolean> {
        if (!agentId || agentId.startsWith('-')) return false;
        const targetClient = socketOverride === undefined ? this.socketClient : socketOverride;
        if (targetClient?.isConnected) {
            try {
                await targetClient.sendPaneInput(agentId, text, keys);
                return true;
            } catch {
                // Fallback to CLI if socket fails
            }
        }

        const session = sessionOverride ?? this.getSessionName();
        const sessionArgs = session ? ['--session', session] : [];
        const keyArgs = keys && keys.length > 0 ? keys : [];
        return await new Promise<boolean>((resolve) => {
            execHerdr([...sessionArgs, 'pane', 'send-text', '--', agentId, text], (err) => {
                if (err) {
                    resolve(false);
                    return;
                }
                if (keyArgs.length > 0) {
                    execHerdr([...sessionArgs, 'pane', 'send-keys', '--', agentId, ...keyArgs], undefined, (keyErr) => {
                        resolve(!keyErr);
                    });
                } else {
                    resolve(true);
                }
            });
        });
    }

    public getBlockedCount(): number {
        return this.currentBlockedCount;
    }

    /**
     * Returns the current urgent attention count (`blocked + unacknowledged error`).
     */
    public getUrgentCount(): number {
        return this.currentUrgentCount;
    }

    /**
     * Returns a snapshot of the current attention summary counts (`blocked`, `error`, `urgent`, `unreadDone`, `total`).
     */
    public getAttentionSummary(): AttentionSummary {
        return { ...this.currentAttentionSummary };
    }

    /**
     * Returns all currently unacknowledged (`unreadDone` or unacknowledged `error`) agents sorted by priority.
     */
    public getUnacknowledgedAgents(): ParsedAgent[] {
        return sortAgents(
            this.latestEnrichedAgents.filter(a => Boolean(a.unacknowledged)),
            'priority'
        );
    }

    /**
     * Marks a single agent's unread done/error (or active error) state as acknowledged.
     */
    public acknowledgeAgent(agentId: string): boolean {
        let changed = this.attentionTracker.acknowledge(agentId, this.latestRawAgents);
        if (this.pendingSocketErrorAgents.delete(agentId)) {
            this.pendingAcknowledgedErrors.set(agentId, Date.now());
            changed = true;
        }
        if (changed) {
            this.refreshFromCachedState(true);
        }
        return changed;
    }

    /**
     * Marks all unread or active-error agents in the given workspace as acknowledged.
     */
    public acknowledgeWorkspace(workspaceId: string): boolean {
        if (!workspaceId) {
            return false;
        }
        const matchedSnapWs = Array.isArray(this.latestSnapshot?.workspaces)
            ? this.latestSnapshot!.workspaces.find(w => w && (w.workspace_id === workspaceId || w.label === workspaceId))
            : undefined;
        const resolvedWorkspaceId = matchedSnapWs?.workspace_id || workspaceId;
        const workspaceLabel = matchedSnapWs?.label;
        const matchedPane = Array.isArray(this.latestSnapshot?.panes)
            ? this.latestSnapshot!.panes.find(p => p && p.workspace_id === resolvedWorkspaceId)
            : undefined;
        const workspaceCwd = matchedPane?.foreground_cwd || matchedPane?.cwd;
        let changed = this.attentionTracker.acknowledgeWorkspace(resolvedWorkspaceId, this.latestRawAgents, {
            workspaceLabel,
            workspaceCwd
        });
        const now = Date.now();
        for (const [id, pendingAgent] of Array.from(this.pendingSocketErrorAgents.entries())) {
            const matchesId = pendingAgent.workspaceId === resolvedWorkspaceId;
            const matchesLabel = !pendingAgent.workspaceId && Boolean(workspaceLabel && pendingAgent.workspaceLabel === workspaceLabel);
            if (matchesId || matchesLabel) {
                this.pendingSocketErrorAgents.delete(id);
                this.pendingAcknowledgedErrors.set(id, now);
                changed = true;
            }
        }
        if (changed) {
            this.refreshFromCachedState(true);
        }
        return changed;
    }

    /**
     * Marks all unread done/error and active error states across the active session as acknowledged.
     */
    public acknowledgeAllAgents(): boolean {
        let changed = this.attentionTracker.acknowledgeAll(this.latestRawAgents);
        const now = Date.now();
        for (const id of Array.from(this.pendingSocketErrorAgents.keys())) {
            this.pendingSocketErrorAgents.delete(id);
            this.pendingAcknowledgedErrors.set(id, now);
            changed = true;
        }
        if (changed) {
            this.refreshFromCachedState(true);
        }
        return changed;
    }

    /**
     * Selects the next agent in the cyclic Attention Queue (`Blocked -> Error -> Unread Done`).
     */
    public async jumpToNextAttention(): Promise<AttentionJumpResult | undefined> {
        if (this.isDisposed) {
            return undefined;
        }
        if (this.latestRawAgents.length === 0) {
            await this.refresh();
            if (this.isDisposed) {
                return undefined;
            }
        }
        return this.attentionTracker.pickNextAttentionAgent(this.latestEnrichedAgents);
    }

    private formatTooltipStatus(a: ParsedAgent): string {
        if (isAgentBlocked(a) && a.blockedKind) {
            return `${a.status}:${a.blockedKind}`;
        }
        if (a.unacknowledgedReason === 'error' && a.statusType !== 'error') {
            return l10n.t('{0} (error unread)', a.status);
        }
        if (a.errorAcknowledged) {
            return l10n.t('{0} (ack)', a.status);
        }
        if (a.unacknowledgedReason === 'done') {
            return l10n.t('{0} (unread)', a.status);
        }
        if ((a.isWorking || a.statusType === 'working') && typeof a.progress === 'number' && Number.isFinite(a.progress)) {
            return `${a.status} ${a.progress}%`;
        }
        return a.status;
    }

    /**
     * Formats status bar item text and tooltip
     */
    private updateHUDText(agents: ParsedAgent[], nowMs: number = Date.now()): void {
        const blockedCount = agents.filter(a => isAgentBlocked(a)).length;
        if (this.currentBlockedCount !== blockedCount) {
            this.currentBlockedCount = blockedCount;
            this._onDidChangeBlockedCount.fire(blockedCount);
        }

        const prevSummary = this.currentAttentionSummary;
        const summary = this.attentionTracker.getSummary(agents);
        this.currentAttentionSummary = summary;
        const urgentCompositionChanged =
            prevSummary.blockedCount !== summary.blockedCount ||
            prevSummary.errorCount !== summary.errorCount;
        if (this.currentUrgentCount !== summary.urgentCount) {
            this.currentUrgentCount = summary.urgentCount;
            this._onDidChangeUrgentCount.fire(summary.urgentCount);
        } else if (urgentCompositionChanged) {
            this._onDidChangeAttentionState.fire();
        }

        if (agents.length === 0) {
            this.statusBarItem.text = `$(hubot) Herdr`;
            this.statusBarItem.tooltip = l10n.t('Herdr Collie: No active agents');
            this.statusBarItem.backgroundColor = undefined;
            (this.statusBarItem as any).accessibilityInformation = { label: l10n.t('Herdr Collie: No active agents') };
            return;
        }

        const workingCount = agents.filter(a => a.isWorking).length;
        const idleCount = agents.filter(
            a => !isAgentBlocked(a) && !a.isWorking && !a.errorAcknowledged && a.statusType !== 'error'
        ).length;

        if (summary.totalAttentionCount > 0) {
            const segments: string[] = [];
            const accessibleParts: string[] = [];
            if (summary.blockedCount > 0) {
                const label = l10n.t('{0} Waiting', summary.blockedCount);
                segments.push(`$(alert) ${label}`);
                accessibleParts.push(label);
            }
            if (summary.errorCount > 0) {
                const label = l10n.t('{0} Error', summary.errorCount);
                segments.push(`$(error) ${label}`);
                accessibleParts.push(label);
            }
            if (summary.unreadDoneCount > 0) {
                const label = l10n.t('{0} Done', summary.unreadDoneCount);
                segments.push(`$(pass-filled) ${label}`);
                accessibleParts.push(label);
            }
            this.statusBarItem.text = segments.join(' • ');
            if (summary.errorCount > 0) {
                this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
            } else if (summary.blockedCount > 0) {
                this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
            } else {
                this.statusBarItem.backgroundColor = undefined;
            }
            (this.statusBarItem as any).accessibilityInformation = {
                label: l10n.t('Herdr Agents: {0}', accessibleParts.join(', '))
            };
        } else if (workingCount > 0) {
            const label = l10n.t('{0} Working', workingCount);
            this.statusBarItem.text = `$(sync~spin) ${label}`;
            this.statusBarItem.backgroundColor = undefined;
            (this.statusBarItem as any).accessibilityInformation = { label: l10n.t('Herdr Agents: {0}', label) };
        } else if (idleCount > 0) {
            const label = l10n.t('{0} Idle', idleCount);
            this.statusBarItem.text = `$(hubot) ${label}`;
            this.statusBarItem.backgroundColor = undefined;
            (this.statusBarItem as any).accessibilityInformation = { label: l10n.t('Herdr Agents: {0}', label) };
        } else {
            const label = l10n.t('{0} Error (ack)', agents.length);
            this.statusBarItem.text = `$(hubot) ${label}`;
            this.statusBarItem.backgroundColor = undefined;
            (this.statusBarItem as any).accessibilityInformation = { label: l10n.t('Herdr Agents: {0}', label) };
        }

        // Build rich markdown tooltip
        const md = new vscode.MarkdownString();
        // Do not enable isTrusted to prevent command URI injection attacks
        md.appendMarkdown(`### ` + l10n.t('Herdr Agents ({0} active)', agents.length) + `\n\n`);
        md.appendMarkdown(`| ${l10n.t('Agent')} | ${l10n.t('Workspace')} | ${l10n.t('Status')} | ${l10n.t('Pane ID')} |\n`);
        md.appendMarkdown(`| :--- | :--- | :--- | :--- |\n`);
        for (const a of agents) {
            const wsBadge = a.workspaceLabel || (a.workspaceId ? l10n.t('Workspace {0}', a.workspaceId) : '-');
            const durationStr = (typeof a.statusChangedAt === 'number' && nowMs >= a.statusChangedAt)
                ? formatDurationCompact(nowMs - a.statusChangedAt)
                : '';
            const baseStatus = this.formatTooltipStatus(a);
            const statusText = durationStr ? `${baseStatus} (${durationStr})` : baseStatus;
            const badgeIcon = getEffectiveAgentBadgeIcon(a);
            const safeName = escapeMarkdownTableCell(a.name);
            const safeWs = escapeMarkdownTableCell(wsBadge);
            const safeStatus = escapeMarkdownTableCell(statusText);
            const safeId = escapeMarkdownTableCell(a.id);
            md.appendMarkdown(`| ${badgeIcon} **${safeName}** | \`${safeWs}\` | \`${safeStatus}\` | \`${safeId}\` |\n`);
        }
        md.appendMarkdown(`\n*` + l10n.t('Click to open Agent Command Palette') + `*`);
        this.statusBarItem.tooltip = md;
    }

    private getQuickPickItemDetail(agent: ParsedAgent): string {
        let baseDetail: string;
        if (isAgentBlocked(agent)) {
            if (agent.blockedKind === 'question') {
                baseDetail = l10n.t('❓ Agent has a question. Click to respond or focus.');
            } else if (agent.blockedKind === 'auth') {
                baseDetail = l10n.t('🔐 Agent requires authentication. Click to focus or reply.');
            } else {
                baseDetail = l10n.t('⚠️ Waiting for confirmation! Click to respond or focus.');
            }
        } else if (agent.unacknowledgedReason === 'error' || (agent.statusType === 'error' && !agent.errorAcknowledged)) {
            baseDetail = l10n.t('❌ Agent encountered an error. Click to focus and acknowledge.');
        } else if (agent.unacknowledgedReason === 'done') {
            baseDetail = l10n.t('✅ Agent finished its task (unread). Click to focus and acknowledge.');
        } else if (agent.errorAcknowledged) {
            baseDetail = l10n.t('⚪ Error acknowledged.');
        } else if (agent.isWorking) {
            baseDetail = l10n.t('🟢 Agent is actively processing tasks...');
        } else if (agent.statusType === 'done') {
            baseDetail = l10n.t('⚪ Agent finished its task.');
        } else {
            baseDetail = l10n.t('🟡 Agent is idle and ready for instructions.');
        }
        const snippet = agent.statusMessage || agent.latestOutput;
        return snippet ? `${baseDetail} — "${snippet}"` : baseDetail;
    }

    /**
     * Shows HUD interactive popup menu
     */
    public async showHUDQuickPick(): Promise<void> {
        const sessionName = this.getSessionName();
        const capturedSocketClient = this.socketClient;
        const startSeq = this.refreshSequence;
        const startCompletedSeq = this.refreshCompletedSeq;
        let fetchedSnapshot: HerdrSessionSnapshot | null = null;
        const fetchedAgents = await this.fetchAgentsWithCliFallback(0, capturedSocketClient, sessionName, (snap) => {
            fetchedSnapshot = snap;
        });
        if (!this.isNotificationContextValid('HUD', sessionName, capturedSocketClient, false)) {
            return;
        }

        const nowMs = Date.now();
        const supersededByCompletedRefresh = this.refreshCompletedSeq > startCompletedSeq;
        if (!supersededByCompletedRefresh) {
            if (this.refreshSequence === startSeq) {
                this.refreshSequence++;
            }
            this.latestSnapshot = fetchedSnapshot;
            this.processAgentStateTransitions(fetchedAgents, nowMs, fetchedSnapshot, { suppressPopups: true });
        }

        let agents = sortAgents(this.latestEnrichedAgents, 'priority');

        if (agents.length === 0) {
            const pick = await vscode.window.showQuickPick([
                { label: `$(rocket) ` + l10n.t('Launch Agent in Git Worktree...'), action: 'worktree' },
                { label: `$(terminal) ` + l10n.t('Launch Herdr Terminal'), action: 'terminal' },
                { label: `$(refresh) ` + l10n.t('Refresh Agents'), action: 'refresh' }
            ], {
                title: l10n.t('Herdr Collie HUD'),
                placeHolder: l10n.t('No active AI agents detected in current session')
            });

            if (pick?.action === 'worktree') {
                vscode.commands.executeCommand('herdr-collie.launchWorktreeAgent');
            } else if (pick?.action === 'terminal') {
                vscode.commands.executeCommand('herdr-collie.attachWorkspace');
            } else if (pick?.action === 'refresh') {
                this.refresh();
            }
            return;
        }

        interface AgentQuickPickItem extends vscode.QuickPickItem {
            agent: ParsedAgent;
        }

        const attachTooltip = l10n.t('Attach / Focus Terminal');
        const sendPromptTooltip = l10n.t('Send Prompt to Agent');
        const quickApproveTooltip = l10n.t('Quick Approve (y)');
        const acknowledgeTooltip = l10n.t('Acknowledge');

        const items: AgentQuickPickItem[] = agents.map(a => {
            const displayInfo = formatAgentDisplay(a, [], nowMs);
            const description = displayInfo.wsBadge
                ? `${displayInfo.description} • (${a.id})`
                : displayInfo.description;
            const detail = this.getQuickPickItemDetail(a);
            const canQuickApprove = isAgentBlocked(a) && a.blockedKind !== 'question' && a.blockedKind !== 'auth';
            const canAcknowledge = Boolean(a.unacknowledged || (a.statusType === 'error' && !a.errorAcknowledged));

            const buttons: vscode.QuickInputButton[] = [
                {
                    iconPath: new vscode.ThemeIcon('terminal'),
                    tooltip: attachTooltip
                },
                {
                    iconPath: new vscode.ThemeIcon('comment'),
                    tooltip: sendPromptTooltip
                }
            ];
            if (canQuickApprove) {
                buttons.push({
                    iconPath: new vscode.ThemeIcon('check'),
                    tooltip: quickApproveTooltip
                });
            }
            if (canAcknowledge) {
                buttons.push({
                    iconPath: new vscode.ThemeIcon('eye-closed'),
                    tooltip: acknowledgeTooltip
                });
            }

            return {
                label: displayInfo.label,
                description,
                detail,
                agent: a,
                buttons
            };
        });

        const qp = vscode.window.createQuickPick<AgentQuickPickItem>();
        qp.title = l10n.t('Herdr Collie Agent HUD ({0})', sessionName);
        qp.placeholder = l10n.t('Select an agent to interact with');
        qp.items = items;

        qp.onDidTriggerItemButton(async (e) => {
            qp.hide();
            const targetAgent = e.item.agent;
            const tooltip = e.button.tooltip;
            if (!this.isNotificationContextValid(targetAgent.name, sessionName, capturedSocketClient, true)) {
                return;
            }

            if (tooltip === quickApproveTooltip) {
                const sent = await this.sendKeysToAgent(targetAgent.id, ['y', 'enter'], sessionName, capturedSocketClient);
                if (sent) {
                    vscode.window.showInformationMessage(l10n.t("Sent 'y' to '{0}'", targetAgent.name));
                    this.refresh();
                } else {
                    vscode.window.showErrorMessage(l10n.t("Failed to send input to '{0}'.", targetAgent.name));
                }
            } else if (tooltip === sendPromptTooltip) {
                const prompt = await vscode.window.showInputBox({
                    title: l10n.t('Prompt Agent: {0}', targetAgent.name),
                    prompt: l10n.t('Enter instructions for the agent')
                });
                if (prompt && prompt.trim()) {
                    if (!this.isNotificationContextValid(targetAgent.name, sessionName, capturedSocketClient, true)) {
                        return;
                    }
                    const sent = await this.sendPromptToAgent(
                        targetAgent.id,
                        prompt.trim(),
                        targetAgent.workspaceCwd,
                        sessionName,
                        capturedSocketClient
                    );
                    if (sent) {
                        vscode.window.showInformationMessage(l10n.t("Prompt sent to '{0}'", targetAgent.name));
                        this.refresh();
                    } else {
                        vscode.window.showErrorMessage(l10n.t("Failed to send input to '{0}'.", targetAgent.name));
                    }
                }
            } else if (tooltip === acknowledgeTooltip) {
                this.acknowledgeAgent(targetAgent.id);
            } else {
                this.acknowledgeAgent(targetAgent.id);
                vscode.commands.executeCommand('herdr-collie.attachWorkspace', targetAgent.id, true, this.getAgentDisplayName(targetAgent), sessionName, targetAgent.workspaceId);
            }
        });

        qp.onDidAccept(async () => {
            const selected = qp.selectedItems[0];
            qp.hide();
            if (!selected) return;

            const agent = selected.agent;
            if (!this.isNotificationContextValid(agent.name, sessionName, capturedSocketClient, true)) {
                return;
            }
            if (isAgentBlocked(agent)) {
                await this.triggerBlockedNotification(agent);
            } else {
                this.acknowledgeAgent(agent.id);
                vscode.commands.executeCommand('herdr-collie.attachWorkspace', agent.id, true, this.getAgentDisplayName(agent), sessionName, agent.workspaceId);
            }
        });

        qp.onDidHide(() => {
            qp.dispose();
        });

        qp.show();
    }

    public dispose(): void {
        this.isDisposed = true;
        this.cleanupSocketEvents();
        this.pendingSocketErrorAgents.clear();
        this.pendingAcknowledgedErrors.clear();
        this.attentionTracker.reset();
        this.latestSnapshot = null;
        this.latestRawAgents = [];
        this.latestEnrichedAgents = [];
        this._onDidChangeBlockedCount.dispose();
        this._onDidChangeUrgentCount.dispose();
        this._onDidChangeAttentionState.dispose();
        this._onDidAgentDone.dispose();
        this._onDidUpdateSnapshot.dispose();
        this.statusBarItem.dispose();
    }
}
