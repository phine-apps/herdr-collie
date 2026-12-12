/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isHerdrTerminalName } from './herdrBridge';
import { parseSnapshotPanes, parseSnapshotWorkspaces } from './parsers';
import { HerdrSessionSnapshot, HerdrSocketClient } from './socketClient';
import { isWorkspaceTrusted } from './workspaceTrust';

const MAX_LINE_LENGTH = 2000;
const MAX_CANDIDATES_PER_LINE = 24;
const SNAPSHOT_CACHE_MAX_AGE_MS = 500;

export interface PathCandidate {
    startIndex: number;
    length: number;
    rawPath: string;
    line?: number;
    column?: number;
}

export interface HerdrTerminalLink extends vscode.TerminalLink {
    filePath: string;
    line?: number;
    column?: number;
}

export interface HerdrTerminalLinkProviderDeps {
    getSocketClient: () => HerdrSocketClient | undefined;
    getActiveSession: () => string;
    isManagedTerminal?: (terminal: vscode.Terminal) => boolean;
    homedir?: string;
}

const WRAPPER_PAIRS: ReadonlyArray<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['`', '`'],
    ['<', '>'],
    ['(', ')'],
    ['[', ']']
];

const TRAILING_PUNCTUATION = new Set([',', ';', '.', ':', '!', '?']);
const QUOTE_CHARS = new Set(['"', "'", '`']);
const VERSION_LIKE_PATTERN = /^v?\d+(?:\.\d+)+$/i;
const PATH_EXTENSION_PATTERN = /\.[A-Za-z0-9_-]{1,16}$/;
const LINE_FRAGMENT_PATTERN = /^(.*?)(?:(:(\d+)(?::(\d+))?)(?::.*)?|(#L(\d+)(?:C(\d+)|-L\d+)?))?$/;

function expandHomeDir(targetPath: string, homedir: string): string {
    if (targetPath === '~') {
        return homedir;
    }
    if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
        return path.join(homedir, targetPath.slice(2));
    }
    return targetPath;
}

function countChar(str: string, target: string): number {
    let count = 0;
    for (let i = 0; i < str.length; i++) {
        if (str[i] === target) {
            count++;
        }
    }
    return count;
}

function stripOuterDelimiters(token: string, rawStart: number): { text: string; startIndex: number } {
    let text = token;
    let startIndex = rawStart;

    let changed = true;
    while (changed && text.length > 1) {
        changed = false;
        for (const [open, close] of WRAPPER_PAIRS) {
            if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length) {
                text = text.slice(open.length, -close.length);
                startIndex += open.length;
                changed = true;
                break;
            }
        }
        if (changed) {
            continue;
        }
        if (QUOTE_CHARS.has(text[0])) {
            text = text.slice(1);
            startIndex += 1;
            changed = true;
            continue;
        }
        if (QUOTE_CHARS.has(text[text.length - 1]) || TRAILING_PUNCTUATION.has(text[text.length - 1])) {
            text = text.slice(0, -1);
            changed = true;
            continue;
        }
        // Strip unmatched opening/closing brackets (e.g. `(see docs/spec.md)`) while preserving `[id].tsx` / `(group)`.
        if (text.endsWith(')') && countChar(text, ')') > countChar(text, '(')) {
            text = text.slice(0, -1);
            changed = true;
            continue;
        }
        if (text.startsWith('(') && countChar(text, '(') > countChar(text, ')')) {
            text = text.slice(1);
            startIndex += 1;
            changed = true;
            continue;
        }
        if (text.endsWith(']') && countChar(text, ']') > countChar(text, '[')) {
            text = text.slice(0, -1);
            changed = true;
            continue;
        }
        if (text.startsWith('[') && countChar(text, '[') > countChar(text, ']') && !text.includes('](')) {
            text = text.slice(1);
            startIndex += 1;
            changed = true;
        }
    }

    return { text, startIndex };
}

function splitMarkdownLinkSegment(
    segment: string,
    segmentStart: number
): Array<{ text: string; startIndex: number }> {
    const mdSeparator = segment.indexOf('](');
    if (mdSeparator >= 0 && segment.endsWith(')')) {
        const target = segment.slice(mdSeparator + 2, -1);
        if (segment.startsWith('[') && mdSeparator > 0) {
            const label = segment.slice(1, mdSeparator);
            return [
                { text: label, startIndex: segmentStart + 1 },
                { text: target, startIndex: segmentStart + mdSeparator + 2 }
            ];
        }
        return [{ text: target, startIndex: segmentStart + mdSeparator + 2 }];
    }
    return [{ text: segment, startIndex: segmentStart }];
}

function parsePathAndLocation(
    token: string
): { rawPath: string; displayLength: number; line?: number; column?: number } | null {
    if (!token || token.includes('://') || /[\x00-\x1f\x7f]/.test(token)) {
        return null;
    }

    const match = LINE_FRAGMENT_PATTERN.exec(token);
    if (!match) {
        return null;
    }

    const rawPath = match[1];
    if (!rawPath || VERSION_LIKE_PATTERN.test(rawPath)) {
        return null;
    }

    const hasPathSeparator = rawPath.includes('/') || rawPath.includes('\\') || rawPath.startsWith('~/');
    const hasFileExtension = PATH_EXTENSION_PATTERN.test(path.basename(rawPath));
    if (!hasPathSeparator && !hasFileExtension) {
        return null;
    }

    const suffix = match[2] ?? match[5] ?? '';
    const lineStr = match[3] ?? match[6];
    const colStr = match[4] ?? match[7];
    const line = lineStr ? Number.parseInt(lineStr, 10) : undefined;
    const column = colStr ? Number.parseInt(colStr, 10) : undefined;

    return {
        rawPath,
        displayLength: rawPath.length + suffix.length,
        line: line !== undefined && Number.isFinite(line) && line > 0 ? line : undefined,
        column: column !== undefined && Number.isFinite(column) && column > 0 ? column : undefined
    };
}

/**
 * Extracts potential file path candidates (with optional :line:col or #Lline fragments)
 * from a single rendered terminal line.
 */
export function extractPathCandidatesFromLine(line: string): PathCandidate[] {
    if (!line || line.length > MAX_LINE_LENGTH) {
        return [];
    }

    const candidates: PathCandidate[] = [];
    const tokenRegex = /\S+/g;
    let match: RegExpExecArray | null;

    while ((match = tokenRegex.exec(line)) !== null) {
        if (candidates.length >= MAX_CANDIDATES_PER_LINE) {
            break;
        }
        const outerStripped = stripOuterDelimiters(match[0], match.index);
        const segments = splitMarkdownLinkSegment(outerStripped.text, outerStripped.startIndex);
        for (const segment of segments) {
            const stripped = stripOuterDelimiters(segment.text, segment.startIndex);
            const parsed = parsePathAndLocation(stripped.text);
            if (!parsed) {
                continue;
            }
            candidates.push({
                startIndex: stripped.startIndex,
                length: parsed.displayLength,
                rawPath: parsed.rawPath,
                line: parsed.line,
                column: parsed.column
            });
            if (candidates.length >= MAX_CANDIDATES_PER_LINE) {
                break;
            }
        }
    }

    return candidates;
}

/**
 * Extracts the session name encoded in a Herdr terminal title, if any.
 */
export function extractSessionFromTerminalName(terminalName: string): string | undefined {
    const trimmed = (terminalName || '').trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed === 'Herdr' || /^Herdr\s+(?:Workspace|Agent):/.test(trimmed)) {
        return 'default';
    }
    const parenMatch = trimmed.match(/^Herdr(?:\s+(?:Workspace|Agent))?\s*\(([^)]+)\)/);
    if (parenMatch && parenMatch[1]) {
        return parenMatch[1].trim();
    }
    return undefined;
}

function collectOrderedPaneCwds(snapshot: HerdrSessionSnapshot, homedir: string): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const addCwd = (raw?: string) => {
        if (!raw || !raw.trim()) {
            return;
        }
        const normalized = path.resolve(expandHomeDir(raw.trim(), homedir));
        if (!seen.has(normalized)) {
            seen.add(normalized);
            ordered.push(normalized);
        }
    };

    const rawPanes = Array.isArray(snapshot.panes) ? snapshot.panes : [];
    const parsedPanes = parseSnapshotPanes(snapshot);
    const focusedRawPane = rawPanes.find(p =>
        (snapshot.focused_pane_id && p.pane_id === snapshot.focused_pane_id) || Boolean(p.focused)
    );
    const focusedPaneId = focusedRawPane?.pane_id || snapshot.focused_pane_id;
    const focusedTabId = focusedRawPane?.tab_id || snapshot.focused_tab_id;

    if (focusedPaneId) {
        const focusedParsed = parsedPanes.find(p => p.id === focusedPaneId);
        addCwd(focusedParsed?.cwd);
    }

    if (focusedTabId) {
        for (const pane of parsedPanes) {
            if (pane.tabId === focusedTabId) {
                addCwd(pane.cwd);
            }
        }
    }

    if (snapshot.focused_workspace_id) {
        for (const pane of parsedPanes) {
            if (pane.workspaceId === snapshot.focused_workspace_id) {
                addCwd(pane.cwd);
            }
        }
    }

    for (const pane of parsedPanes) {
        addCwd(pane.cwd);
    }

    const parsedWorkspaces = parseSnapshotWorkspaces(snapshot, homedir);
    const focusedWs = parsedWorkspaces.find(w => w.focused);
    if (focusedWs) {
        addCwd(focusedWs.cwd);
    }
    for (const ws of parsedWorkspaces) {
        addCwd(ws.cwd);
    }

    return ordered;
}

async function isExistingRegularFile(filePath: string): Promise<boolean> {
    try {
        const stat = await fs.promises.stat(filePath);
        return stat.isFile();
    } catch {
        return false;
    }
}

async function resolveExistingFilePath(
    rawPath: string,
    orderedCwds: string[],
    homedir: string
): Promise<string | undefined> {
    const expanded = expandHomeDir(rawPath, homedir);
    if (path.isAbsolute(expanded)) {
        const resolved = path.resolve(expanded);
        return (await isExistingRegularFile(resolved)) ? resolved : undefined;
    }

    for (const cwd of orderedCwds) {
        const resolved = path.resolve(cwd, expanded);
        if (await isExistingRegularFile(resolved)) {
            return resolved;
        }
    }
    return undefined;
}

/**
 * Provides clickable file links in Herdr terminals resolved against the active Herdr pane CWD.
 */
export class HerdrTerminalLinkProvider implements vscode.TerminalLinkProvider<HerdrTerminalLink> {
    private readonly homedir: string;

    constructor(private readonly deps: HerdrTerminalLinkProviderDeps) {
        this.homedir = deps.homedir ?? os.homedir();
    }

    public async provideTerminalLinks(
        context: vscode.TerminalLinkContext,
        token?: vscode.CancellationToken
    ): Promise<HerdrTerminalLink[]> {
        if (!isWorkspaceTrusted(vscode) || token?.isCancellationRequested) {
            return [];
        }

        const terminal = context.terminal;
        if (!terminal || !this.isMatchingHerdrTerminal(terminal)) {
            return [];
        }

        const candidates = extractPathCandidatesFromLine(context.line);
        if (candidates.length === 0) {
            return [];
        }

        const socketClient = this.deps.getSocketClient();
        if (!socketClient || socketClient.isConnected === false) {
            return [];
        }

        let snapshot: HerdrSessionSnapshot | null = null;
        try {
            snapshot = await socketClient.getSnapshot(SNAPSHOT_CACHE_MAX_AGE_MS);
        } catch {
            return [];
        }

        if (!snapshot || token?.isCancellationRequested) {
            return [];
        }

        const orderedCwds = collectOrderedPaneCwds(snapshot, this.homedir);
        if (orderedCwds.length === 0) {
            return [];
        }

        const resolvedEntries = await Promise.all(
            candidates.map(async (candidate) => {
                if (token?.isCancellationRequested) {
                    return undefined;
                }
                const resolvedPath = await resolveExistingFilePath(candidate.rawPath, orderedCwds, this.homedir);
                return resolvedPath ? { candidate, resolvedPath } : undefined;
            })
        );

        if (token?.isCancellationRequested) {
            return [];
        }

        const links: HerdrTerminalLink[] = [];
        for (const entry of resolvedEntries) {
            if (!entry) {
                continue;
            }
            links.push({
                startIndex: entry.candidate.startIndex,
                length: entry.candidate.length,
                tooltip: l10n.t('Open {0}', entry.resolvedPath),
                filePath: entry.resolvedPath,
                line: entry.candidate.line,
                column: entry.candidate.column
            });
        }

        return links;
    }

    public async handleTerminalLink(link: HerdrTerminalLink): Promise<void> {
        if (!isWorkspaceTrusted(vscode) || !link.filePath) {
            return;
        }

        if (!(await isExistingRegularFile(link.filePath))) {
            void vscode.window.showWarningMessage(l10n.t('File not found: {0}', link.filePath));
            return;
        }

        const uri = vscode.Uri.file(link.filePath);
        const selection = link.line !== undefined
            ? (() => {
                const zeroLine = Math.max(0, link.line - 1);
                const zeroCol = Math.max(0, (link.column ?? 1) - 1);
                return new vscode.Range(zeroLine, zeroCol, zeroLine, zeroCol);
            })()
            : undefined;

        try {
            const doc = await vscode.workspace.openTextDocument(uri);
            await vscode.window.showTextDocument(doc, {
                preview: true,
                preserveFocus: false,
                ...(selection ? { selection } : {})
            });
        } catch {
            try {
                await vscode.commands.executeCommand('vscode.open', uri, {
                    preview: true,
                    preserveFocus: false
                });
            } catch {
                void vscode.window.showWarningMessage(l10n.t('Failed to open file: {0}', link.filePath));
            }
        }
    }

    private isMatchingHerdrTerminal(terminal: vscode.Terminal): boolean {
        const isManaged = this.deps.isManagedTerminal ? this.deps.isManagedTerminal(terminal) : false;
        if (!isManaged && !isHerdrTerminalName(terminal.name)) {
            return false;
        }
        const terminalSession = extractSessionFromTerminalName(terminal.name);
        if (terminalSession !== undefined && terminalSession !== this.deps.getActiveSession()) {
            return false;
        }
        return true;
    }
}
