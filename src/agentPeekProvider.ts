/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import { execHerdr, getErrorMessage } from './executors';
import { getEffectiveAgentBadgeIcon, stripTerminalControlSequences } from './formatters';
import { isAgentBlocked, ParsedAgent } from './parsers';
import { isSafeCliTargetId, validateSessionName } from './socketClient';

export const AGENT_PEEK_SCHEME = 'herdr-peek';
export const PEEK_LINE_COUNTS = [50, 200, 500] as const;
export type PeekLineCount = typeof PEEK_LINE_COUNTS[number];

export interface PeekDocumentState {
    sessionName: string;
    agentId: string;
    lines: PeekLineCount;
    rawOutput: string;
    fetchedAt: number;
    errorMessage?: string;
    isLoading: boolean;
    fetchSeq: number;
    agentSnapshot?: ParsedAgent;
}

export interface AgentPeekProviderOptions {
    resolveAgentMetadata?: (sessionName: string, agentId: string) => ParsedAgent | undefined;
    execHerdrFn?: typeof execHerdr;
    now?: () => number;
}

const SEPARATOR_LINE = '-'.repeat(80);
const DEFAULT_DEFERRED_REFRESH_MS = 400;

export function isSafePeekTargetId(id: unknown): id is string {
    if (!isSafeCliTargetId(id)) {
        return false;
    }
    const trimmed = id.trim();
    if (trimmed !== id) {
        return false;
    }
    return trimmed !== '.'
        && trimmed !== '..'
        && !trimmed.includes('..')
        && !trimmed.includes('/')
        && !trimmed.includes('\\')
        && !trimmed.includes('%');
}

function normalizePeekLineCount(lines?: number, fallback: PeekLineCount = 50): PeekLineCount {
    if (lines === 50 || lines === 200 || lines === 500) {
        return lines;
    }
    return fallback;
}

/**
 * Cycles through Peek line-count presets: 50 -> 200 -> 500 -> 50.
 */
export function getNextPeekLineCount(current: PeekLineCount): PeekLineCount {
    if (current === 50) return 200;
    if (current === 200) return 500;
    return 50;
}

/**
 * Builds the canonical read-only virtual document URI (`herdr-peek:///<session>/<agentId>.log`).
 */
export function buildAgentPeekUri(sessionName: string, agentId: string): vscode.Uri {
    const trimmedSession = typeof sessionName === 'string' ? sessionName.trim() : '';
    if (validateSessionName(trimmedSession) !== null) {
        throw new Error(`Invalid Herdr session name: "${sessionName}"`);
    }
    if (!isSafePeekTargetId(agentId)) {
        throw new Error(`Invalid Herdr agent target ID: "${agentId}"`);
    }
    return vscode.Uri.from({
        scheme: AGENT_PEEK_SCHEME,
        path: `/${trimmedSession}/${agentId}.log`
    });
}

/**
 * Parses and validates a `herdr-peek:///<session>/<agentId>.log` URI.
 * Rejects traversal segments, `-flag` IDs, wrong schemes, missing `.log` suffix, and malformed encoding.
 */
export function parseAgentPeekUri(uri: vscode.Uri | null | undefined): { sessionName: string; agentId: string } | null {
    if (!uri || uri.scheme !== AGENT_PEEK_SCHEME) {
        return null;
    }
    if (uri.authority || uri.query || uri.fragment) {
        return null;
    }
    if (typeof uri.path !== 'string' || !uri.path.startsWith('/')) {
        return null;
    }

    const segments = uri.path.slice(1).split('/');
    if (segments.length !== 2) {
        return null;
    }

    const [rawSession, rawFile] = segments;
    if (!rawSession || !rawFile || !rawFile.endsWith('.log')) {
        return null;
    }

    const rawAgent = rawFile.slice(0, -'.log'.length);
    if (!rawAgent) {
        return null;
    }

    let sessionName: string;
    let agentId: string;
    try {
        sessionName = decodeURIComponent(rawSession);
        agentId = decodeURIComponent(rawAgent);
    } catch {
        return null;
    }

    if (!sessionName || sessionName !== sessionName.trim() || validateSessionName(sessionName) !== null) {
        return null;
    }
    if (!isSafePeekTargetId(agentId)) {
        return null;
    }

    return { sessionName, agentId };
}

function sanitizeSingleLine(value?: string): string {
    if (!value) return '';
    return stripTerminalControlSequences(value)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatPeekStatus(agent?: ParsedAgent): string {
    if (!agent) {
        return l10n.t('Unknown');
    }
    const badgeIcon = getEffectiveAgentBadgeIcon(agent);
    let label: string;
    if (isAgentBlocked(agent)) {
        label = agent.blockedKind ? `${agent.status}:${agent.blockedKind}` : agent.status;
    } else if (agent.unacknowledgedReason === 'error' && agent.statusType !== 'error') {
        label = l10n.t('{0} (error unread)', agent.status);
    } else if (agent.errorAcknowledged) {
        label = l10n.t('{0} (ack)', agent.status);
    } else if (agent.unacknowledgedReason === 'done') {
        label = l10n.t('{0} (unread)', agent.status);
    } else if ((agent.isWorking || agent.statusType === 'working') && typeof agent.progress === 'number' && Number.isFinite(agent.progress)) {
        label = `${agent.status} ${agent.progress}%`;
    } else {
        label = agent.status;
    }
    return `${badgeIcon} ${sanitizeSingleLine(label)}`.trim();
}

function hasAgentMetadataChanged(prev?: ParsedAgent, next?: ParsedAgent): boolean {
    if (!prev && !next) return false;
    if (!prev || !next) return true;
    return prev.name !== next.name
        || prev.status !== next.status
        || prev.statusType !== next.statusType
        || prev.statusIcon !== next.statusIcon
        || prev.isWorking !== next.isWorking
        || prev.isBlocked !== next.isBlocked
        || prev.isError !== next.isError
        || prev.blockedKind !== next.blockedKind
        || prev.progress !== next.progress
        || prev.statusMessage !== next.statusMessage
        || prev.workspaceId !== next.workspaceId
        || prev.workspaceLabel !== next.workspaceLabel
        || prev.workspaceCwd !== next.workspaceCwd
        || prev.latestOutput !== next.latestOutput
        || prev.unacknowledged !== next.unacknowledged
        || prev.unacknowledgedReason !== next.unacknowledgedReason
        || prev.errorAcknowledged !== next.errorAcknowledged;
}

/**
 * Provides live-updating, ANSI-cleaned read-only Virtual Documents (`herdr-peek:`)
 * with conditional top-of-document CodeLens actions for interacting with Herdr agents.
 */
export class AgentPeekProvider implements vscode.TextDocumentContentProvider, vscode.CodeLensProvider, vscode.Disposable {
    private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
    public readonly onDidChange = this._onDidChange.event;

    private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
    public readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

    private readonly states = new Map<string, PeekDocumentState>();
    private readonly openedKeys = new Set<string>();
    private readonly refreshTimers = new Map<string, NodeJS.Timeout>();
    private readonly latestAgentsBySession = new Map<string, Map<string, ParsedAgent>>();
    private readonly resolveAgentMetadata?: (sessionName: string, agentId: string) => ParsedAgent | undefined;
    private readonly execHerdrFn: typeof execHerdr;
    private readonly now: () => number;

    private fetchSeqCounter = 0;
    private isDisposed = false;

    constructor(options: AgentPeekProviderOptions = {}) {
        this.resolveAgentMetadata = options.resolveAgentMetadata;
        this.execHerdrFn = options.execHerdrFn ?? execHerdr;
        this.now = options.now ?? (() => Date.now());
    }

    /**
     * Fetches sanitized agent output and opens (or focuses/updates) the canonical Virtual Document tab.
     * Returns `true` only when the current read succeeded without being superseded or disposed.
     */
    public async openPeek(agentId: string, sessionName: string, lines?: PeekLineCount): Promise<boolean> {
        if (this.isDisposed) {
            return false;
        }
        const trimmedSession = typeof sessionName === 'string' ? sessionName.trim() : '';
        if (validateSessionName(trimmedSession) !== null || !isSafePeekTargetId(agentId)) {
            return false;
        }

        const uri = buildAgentPeekUri(trimmedSession, agentId);
        const key = uri.toString();
        const { state, seq } = this.prepareFetchState(uri, trimmedSession, agentId, lines);

        const wasPreviouslyOpened = this.openedKeys.has(key);
        const ok = await this.fetchAndApplyOutput(uri, state, seq);
        if (this.isDisposed) {
            return false;
        }

        const current = this.states.get(key);
        if (!current) {
            return false;
        }

        if (ok && current.fetchSeq === seq) {
            try {
                const doc = await vscode.workspace.openTextDocument(uri);
                if (this.isDisposed || !this.states.has(key)) {
                    return false;
                }
                await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
                if (this.isDisposed || !this.states.has(key)) {
                    return false;
                }
                this.openedKeys.add(key);
                return true;
            } catch (err) {
                if (!wasPreviouslyOpened && this.states.get(key)?.fetchSeq === seq) {
                    this.states.delete(key);
                }
                throw err;
            }
        }

        if (!ok && current.fetchSeq === seq && this.openedKeys.has(key)) {
            const doc = await vscode.workspace.openTextDocument(uri);
            if (!this.isDisposed && this.states.has(key)) {
                await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
            }
        }
        return false;
    }

    /**
     * Re-reads the current line count for an open Peek document URI in-place.
     */
    public async refreshPeek(uri: vscode.Uri): Promise<boolean> {
        return this.refreshAndMarkOpened(uri);
    }

    /**
     * Updates the line count (`50 | 200 | 500`) for the canonical Peek URI and refreshes in-place.
     */
    public async setPeekLines(uri: vscode.Uri, lines: PeekLineCount): Promise<boolean> {
        if (lines !== 50 && lines !== 200 && lines !== 500) {
            return false;
        }
        return this.refreshAndMarkOpened(uri, lines);
    }

    private async refreshAndMarkOpened(uri: vscode.Uri, explicitLines?: PeekLineCount): Promise<boolean> {
        if (this.isDisposed) {
            return false;
        }
        const parsed = parseAgentPeekUri(uri);
        if (!parsed) {
            return false;
        }
        const { state, seq } = this.prepareFetchState(uri, parsed.sessionName, parsed.agentId, explicitLines);
        const ok = await this.fetchAndApplyOutput(uri, state, seq);
        const key = uri.toString();
        if (ok && !this.isDisposed && this.states.has(key)) {
            this.openedKeys.add(key);
        }
        return ok;
    }

    private prepareFetchState(
        uri: vscode.Uri,
        sessionName: string,
        agentId: string,
        explicitLines?: PeekLineCount
    ): { state: PeekDocumentState; seq: number } {
        const key = uri.toString();
        const existing = this.states.get(key);
        const targetLines = normalizePeekLineCount(explicitLines, existing?.lines ?? 50);
        const seq = ++this.fetchSeqCounter;
        const latestAgent = this.findLatestAgent(sessionName, agentId);
        const state: PeekDocumentState = existing ?? {
            sessionName,
            agentId,
            lines: targetLines,
            rawOutput: '',
            fetchedAt: 0,
            isLoading: true,
            fetchSeq: seq,
            agentSnapshot: latestAgent
        };
        state.lines = targetLines;
        state.isLoading = true;
        state.fetchSeq = seq;
        state.agentSnapshot = latestAgent ?? state.agentSnapshot;
        this.states.set(key, state);
        return { state, seq };
    }

    /**
     * Schedules a tracked deferred refresh (default 400ms), coalescing repeated requests
     * and skipping/cancelling cleanly if the tab is closed or the provider is disposed.
     */
    public scheduleDeferredRefresh(uri: vscode.Uri, delayMs: number = DEFAULT_DEFERRED_REFRESH_MS): void {
        if (this.isDisposed || !parseAgentPeekUri(uri)) {
            return;
        }
        const key = uri.toString();
        if (!this.states.has(key)) {
            return;
        }
        const existingTimer = this.refreshTimers.get(key);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }
        const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : DEFAULT_DEFERRED_REFRESH_MS;
        const timer = setTimeout(() => {
            this.refreshTimers.delete(key);
            if (this.isDisposed || !this.states.has(key)) {
                return;
            }
            void this.refreshPeek(uri);
        }, delay);
        this.refreshTimers.set(key, timer);
    }

    /**
     * Updates cached session agent metadata and refreshes headers & CodeLenses for open tabs live.
     */
    public syncAgentMetadata(sessionName: string, agents: ParsedAgent[]): void {
        if (this.isDisposed) {
            return;
        }
        const trimmedSession = typeof sessionName === 'string' ? sessionName.trim() : '';
        if (validateSessionName(trimmedSession) !== null) {
            return;
        }

        const agentMap = new Map<string, ParsedAgent>();
        for (const agent of agents) {
            if (agent && agent.id) {
                agentMap.set(agent.id, { ...agent });
            }
        }
        this.latestAgentsBySession.set(trimmedSession, agentMap);

        let anyCodeLensChanged = false;
        for (const [key, state] of this.states.entries()) {
            if (state.sessionName !== trimmedSession) {
                continue;
            }
            const matched = agentMap.get(state.agentId);
            const nextSnapshot = matched ? { ...matched } : undefined;
            if (!hasAgentMetadataChanged(state.agentSnapshot, nextSnapshot)) {
                continue;
            }
            state.agentSnapshot = nextSnapshot;
            if (this.openedKeys.has(key)) {
                this._onDidChange.fire(buildAgentPeekUri(state.sessionName, state.agentId));
                anyCodeLensChanged = true;
            }
        }

        if (anyCodeLensChanged) {
            this._onDidChangeCodeLenses.fire();
        }
    }

    /**
     * Cleans up cached state and pending refresh timers when the last editor/document for `uri` closes.
     */
    public handleDocumentClosed(uri: vscode.Uri, openDocumentUris?: readonly vscode.Uri[]): void {
        if (!parseAgentPeekUri(uri)) {
            return;
        }
        const key = uri.toString();
        if (openDocumentUris && openDocumentUris.some(u => Boolean(u) && u.toString() === key)) {
            return;
        }

        const timer = this.refreshTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            this.refreshTimers.delete(key);
        }
        this.states.delete(key);
        this.openedKeys.delete(key);
    }

    /**
     * Returns a shallow read-only snapshot of cached state for the given Peek URI, if present.
     */
    public getCachedState(uri: vscode.Uri): Readonly<PeekDocumentState> | undefined {
        if (!uri) {
            return undefined;
        }
        const state = this.states.get(uri.toString());
        if (!state) {
            return undefined;
        }
        return {
            ...state,
            ...(state.agentSnapshot ? { agentSnapshot: { ...state.agentSnapshot } } : {})
        };
    }

    public provideTextDocumentContent(uri: vscode.Uri): string {
        const parsed = parseAgentPeekUri(uri);
        if (!parsed) {
            return '';
        }

        const state = this.states.get(uri.toString());
        const sessionName = state?.sessionName ?? parsed.sessionName;
        const agentId = state?.agentId ?? parsed.agentId;
        const linesCount = state?.lines ?? 50;
        const fetchedAt = state?.fetchedAt ?? 0;
        const agent = state?.agentSnapshot ?? this.findLatestAgent(sessionName, agentId);

        const cleanName = sanitizeSingleLine(agent?.name);
        const headerTarget = cleanName && cleanName !== agentId ? `${cleanName} (${agentId})` : agentId;
        const cleanWorkspaceId = sanitizeSingleLine(agent?.workspaceId);
        const wsLabel = sanitizeSingleLine(agent?.workspaceLabel)
            || (cleanWorkspaceId ? l10n.t('Workspace {0}', cleanWorkspaceId) : l10n.t('Unknown'));
        const statusText = formatPeekStatus(agent);
        const updatedText = fetchedAt > 0 ? new Date(fetchedAt).toLocaleTimeString() : l10n.t('Pending');
        const messageText = sanitizeSingleLine(agent?.statusMessage);

        const headerLines: string[] = [
            `=== Herdr Agent Peek: ${headerTarget} ===`,
            `Session: ${sessionName} | Workspace: ${wsLabel} | Status: ${statusText} | Lines: ${linesCount} | Updated: ${updatedText}`
        ];
        if (messageText) {
            headerLines.push(`Message: ${messageText}`);
        }
        headerLines.push(SEPARATOR_LINE);

        if (state?.errorMessage) {
            const errorBanner = `⚠️ ${l10n.t('Failed to read agent output: {0}', sanitizeSingleLine(state.errorMessage))}`;
            if (state.rawOutput) {
                return [...headerLines, errorBanner, '', state.rawOutput].join('\n');
            }
            return [...headerLines, errorBanner].join('\n');
        }

        const body = state?.rawOutput ? state.rawOutput : l10n.t('(No output available)');
        return [...headerLines, body].join('\n');
    }

    public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
        const parsed = parseAgentPeekUri(document?.uri);
        if (!parsed) {
            return [];
        }

        const uri = document.uri;
        const state = this.states.get(uri.toString());
        const currentLines: PeekLineCount = state?.lines ?? 50;
        const nextLines = getNextPeekLineCount(currentLines);
        const agent = state?.agentSnapshot ?? this.findLatestAgent(parsed.sessionName, parsed.agentId);
        const anchor = new vscode.Range(0, 0, 0, 0);

        const lenses: vscode.CodeLens[] = [
            new vscode.CodeLens(anchor, {
                title: `$(refresh) ${l10n.t('Refresh')}`,
                command: 'herdr-collie.refreshPeekOutput',
                arguments: [uri]
            }),
            new vscode.CodeLens(anchor, {
                title: `$(list-flat) ${l10n.t('{0} -> {1} Lines', currentLines, nextLines)}`,
                command: 'herdr-collie.changePeekLines',
                arguments: [uri, nextLines]
            }),
            new vscode.CodeLens(anchor, {
                title: `$(comment) ${l10n.t('Reply...')}`,
                command: 'herdr-collie.replyFromPeek',
                arguments: [uri]
            })
        ];

        if (agent && isAgentBlocked(agent) && (agent.blockedKind === 'permission' || agent.blockedKind === undefined)) {
            lenses.push(
                new vscode.CodeLens(anchor, {
                    title: `$(check) ${l10n.t('Approve (y)')}`,
                    command: 'herdr-collie.approveFromPeek',
                    arguments: [uri]
                }),
                new vscode.CodeLens(anchor, {
                    title: `$(close) ${l10n.t('Deny (n)')}`,
                    command: 'herdr-collie.denyFromPeek',
                    arguments: [uri]
                })
            );
        }

        if (agent && (Boolean(agent.unacknowledged) || (agent.statusType === 'error' && !agent.errorAcknowledged))) {
            lenses.push(
                new vscode.CodeLens(anchor, {
                    title: `$(check-all) ${l10n.t('Acknowledge')}`,
                    command: 'herdr-collie.acknowledgeFromPeek',
                    arguments: [uri]
                })
            );
        }

        lenses.push(
            new vscode.CodeLens(anchor, {
                title: `$(terminal) ${l10n.t('Focus Terminal')}`,
                command: 'herdr-collie.focusFromPeek',
                arguments: [uri]
            })
        );

        return lenses;
    }

    public dispose(): void {
        this.isDisposed = true;
        for (const timer of this.refreshTimers.values()) {
            clearTimeout(timer);
        }
        this.refreshTimers.clear();
        this.states.clear();
        this.openedKeys.clear();
        this.latestAgentsBySession.clear();
        this._onDidChange.dispose();
        this._onDidChangeCodeLenses.dispose();
    }

    private findLatestAgent(sessionName: string, agentId: string): ParsedAgent | undefined {
        const cached = this.latestAgentsBySession.get(sessionName)?.get(agentId);
        if (cached) {
            return { ...cached };
        }
        const resolved = this.resolveAgentMetadata?.(sessionName, agentId);
        return resolved ? { ...resolved } : undefined;
    }

    private fetchAndApplyOutput(uri: vscode.Uri, state: PeekDocumentState, seq: number): Promise<boolean> {
        const key = uri.toString();
        return new Promise<boolean>((resolve) => {
            this.execHerdrFn(
                ['--session', state.sessionName, 'agent', 'read', state.agentId, '--source', 'recent-unwrapped', '--lines', String(state.lines)],
                { skipAutoStart: true },
                (err, stdout) => {
                    const current = this.states.get(key);
                    if (this.isDisposed || !current || current.fetchSeq !== seq) {
                        resolve(false);
                        return;
                    }

                    current.agentSnapshot = this.findLatestAgent(current.sessionName, current.agentId) ?? current.agentSnapshot;

                    if (err) {
                        const errMessage = getErrorMessage(err);
                        if (!this.openedKeys.has(key)) {
                            this.states.delete(key);
                            vscode.window.showErrorMessage(l10n.t('Failed to read agent output: {0}', errMessage));
                            resolve(false);
                            return;
                        }
                        current.isLoading = false;
                        current.errorMessage = errMessage;
                        current.fetchedAt = this.now();
                        this._onDidChange.fire(uri);
                        this._onDidChangeCodeLenses.fire();
                        resolve(false);
                        return;
                    }

                    current.isLoading = false;
                    current.errorMessage = undefined;
                    current.rawOutput = stripTerminalControlSequences(stdout || '');
                    current.fetchedAt = this.now();
                    this._onDidChange.fire(uri);
                    this._onDidChangeCodeLenses.fire();
                    resolve(true);
                }
            );
        });
    }
}
