/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as path from 'path';

export interface MockStatusBarItem {
    id: string;
    alignment: any;
    priority: number;
    text: string;
    tooltip: any;
    command: string | undefined;
    name: string | undefined;
    backgroundColor: any;
    visible: boolean;
    show(): void;
    hide(): void;
    dispose(): void;
}

export interface MockTreeView {
    badge?: { value: number; tooltip: string };
    visible: boolean;
    selection: any[];
    onDidChangeSelection: any;
    onDidChangeVisibility: any;
    dispose(): void;
}

export interface MockOpenedTextDocumentRecord {
    uri: any;
    content: string;
    lineCount: number;
}

export interface MockVscodeState {
    lastWarningMessage?: { message: string; items: string[] };
    lastInformationMessage?: { message: string; items: string[] };
    warningMessageResponse?: string;
    informationMessageResponse?: string;
    inputBoxResponse?: string;
    workspaceTrustRequestResponse?: boolean | undefined;
    requestWorkspaceTrustCalls: any[];
    grantWorkspaceTrustListeners: Array<() => any>;
    configurationChangeListeners: Array<(e: { affectsConfiguration: (section: string) => boolean }) => any>;
    statusBarItems: MockStatusBarItem[];
    treeViews: Map<string, MockTreeView>;
    configurations: Map<string, any>;
    executedCommands: { command: string; args: any[] }[];
    workspaceDiagnostics: [any, any[]][];
    registeredTextDocumentContentProviders: Map<string, any>;
    openedTextDocuments: MockOpenedTextDocumentRecord[];
    openTextDocuments: any[];
    shownDocuments: any[];
    closeTextDocumentListeners: Array<(doc: any) => void>;
    activeTextEditor: any;
}

export const mockState: MockVscodeState = {
    requestWorkspaceTrustCalls: [],
    grantWorkspaceTrustListeners: [],
    configurationChangeListeners: [],
    statusBarItems: [],
    treeViews: new Map(),
    configurations: new Map(),
    executedCommands: [],
    workspaceDiagnostics: [],
    registeredTextDocumentContentProviders: new Map(),
    openedTextDocuments: [],
    openTextDocuments: [],
    shownDocuments: [],
    closeTextDocumentListeners: [],
    activeTextEditor: undefined
};

export function defaultGetDiagnostics(uri?: any): any[] {
    if (!uri) {
        return mockState.workspaceDiagnostics;
    }
    const targetPath = typeof uri === 'string' ? uri : (uri?.fsPath || uri?.path || '');
    const found = mockState.workspaceDiagnostics.find(([u]) => {
        const uPath = typeof u === 'string' ? u : (u?.fsPath || u?.path || '');
        return uPath === targetPath;
    });
    return found ? found[1] : [];
}

export function resetMockState(): void {
    mockState.lastWarningMessage = undefined;
    mockState.lastInformationMessage = undefined;
    mockState.warningMessageResponse = undefined;
    mockState.informationMessageResponse = undefined;
    mockState.inputBoxResponse = undefined;
    mockState.workspaceTrustRequestResponse = undefined;
    mockState.requestWorkspaceTrustCalls = [];
    mockState.grantWorkspaceTrustListeners = [];
    mockState.configurationChangeListeners = [];
    mockState.statusBarItems = [];
    mockState.treeViews = new Map();
    mockState.configurations.clear();
    mockState.executedCommands = [];
    mockState.workspaceDiagnostics = [];
    mockState.registeredTextDocumentContentProviders = new Map();
    mockState.openedTextDocuments = [];
    mockState.openTextDocuments = [];
    mockState.shownDocuments = [];
    mockState.closeTextDocumentListeners = [];
    mockState.activeTextEditor = undefined;
    if (typeof mockVscode !== 'undefined' && mockVscode.languages) {
        mockVscode.languages.getDiagnostics = defaultGetDiagnostics;
    }
    if (typeof mockVscode !== 'undefined' && mockVscode.workspace) {
        mockVscode.workspace.isTrusted = true;
    }
    if (typeof mockVscode !== 'undefined' && mockVscode.window) {
        const desc = Object.getOwnPropertyDescriptor(mockVscode.window, 'activeTextEditor');
        if (!desc || !desc.get) {
            Object.defineProperty(mockVscode.window, 'activeTextEditor', {
                configurable: true,
                enumerable: true,
                get: () => mockState.activeTextEditor,
                set: (editor: any) => {
                    mockState.activeTextEditor = editor;
                }
            });
        }
    }
}

export class MockMarkdownString {
    public value: string = '';
    public isTrusted: boolean = false;
    public supportThemeIcons?: boolean;
    constructor(value: string = '') {
        this.value = value;
    }
    appendMarkdown(str: string): this {
        this.value += str;
        return this;
    }
}

export class MockThemeIcon {
    constructor(public readonly id: string, public readonly color?: any) {}
}

export class MockThemeColor {
    constructor(public readonly id: string) {}
}

export class MockFileDecoration {
    public propagate?: boolean;
    constructor(
        public badge?: string,
        public tooltip?: string,
        public color?: any
    ) {}
}

export class MockTreeItem {
    public id?: string;
    public description?: string;
    public tooltip?: any;
    public iconPath?: any;
    public command?: any;
    constructor(public label: string, public collapsibleState?: any) {}
}

export class MockDataTransferItem {
    constructor(public readonly value: any) {}
    async asString(): Promise<string> {
        return typeof this.value === 'string' ? this.value : JSON.stringify(this.value);
    }
}

export class MockDataTransfer {
    private items = new Map<string, any>();
    get(mimeType: string): any {
        return this.items.get(mimeType);
    }
    set(mimeType: string, item: any): void {
        this.items.set(mimeType, item);
    }
    forEach(callback: (item: any, mimeType: string) => void): void {
        this.items.forEach(callback);
    }
}

function decodeUriComponentSafe(value: string): string {
    if (!value) return '';
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function encodeUriPath(rawPath: string, skipEncoding: boolean): string {
    if (!rawPath) return '';
    if (skipEncoding) {
        return rawPath.replace(/[#?]/g, (ch) => encodeURIComponent(ch));
    }
    return rawPath
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
}

function encodeUriAuthority(authority: string, skipEncoding: boolean): string {
    if (!authority) return '';
    if (skipEncoding) {
        return authority.replace(/[#?]/g, (ch) => encodeURIComponent(ch));
    }
    return authority.replace(/[^A-Za-z0-9\-_.!~*'():@]/g, (ch) => encodeURIComponent(ch));
}

function encodeUriQuery(query: string, skipEncoding: boolean): string {
    if (!query) return '';
    if (skipEncoding) {
        return query.replace(/#/g, (ch) => encodeURIComponent(ch));
    }
    return query.replace(/[^A-Za-z0-9\-_.!~*'()\/?:@&=+$,]/g, (ch) => encodeURIComponent(ch));
}

export class MockUri {
    public readonly scheme: string;
    public readonly authority: string;
    public readonly fsPath: string;
    public readonly path: string;
    public readonly query: string;
    public readonly fragment: string;

    constructor(
        fsPathOrPath: string,
        scheme: string = 'file',
        authority: string = '',
        query: string = '',
        fragment: string = ''
    ) {
        this.fsPath = fsPathOrPath;
        this.path = fsPathOrPath;
        this.scheme = scheme;
        this.authority = authority;
        this.query = query;
        this.fragment = fragment;
    }

    static file(fsPath: string): MockUri {
        return new MockUri(fsPath, 'file');
    }

    static from(components: {
        scheme: string;
        authority?: string;
        path?: string;
        query?: string;
        fragment?: string;
    }): MockUri {
        return new MockUri(
            components.path || '',
            components.scheme,
            components.authority || '',
            components.query || '',
            components.fragment || ''
        );
    }

    static parse(value: string, strict?: boolean): MockUri {
        const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(value);
        if (!match) {
            if (strict) {
                throw new Error(`Invalid URI: ${value}`);
            }
            return new MockUri(value, '');
        }
        return new MockUri(
            decodeUriComponentSafe(match[3] || ''),
            match[1],
            decodeUriComponentSafe(match[2] || ''),
            decodeUriComponentSafe(match[4] || ''),
            decodeUriComponentSafe(match[5] || '')
        );
    }

    static joinPath(base: MockUri, ...pathSegments: string[]): MockUri {
        const joined = base.scheme === 'file'
            ? path.join(base.fsPath, ...pathSegments)
            : path.posix.join(base.path, ...pathSegments);
        return new MockUri(joined, base.scheme, base.authority, base.query, base.fragment);
    }

    with(change: {
        scheme?: string | null;
        authority?: string | null;
        path?: string | null;
        query?: string | null;
        fragment?: string | null;
    }): MockUri {
        return new MockUri(
            change.path === undefined ? this.path : (change.path ?? ''),
            change.scheme === undefined ? this.scheme : (change.scheme ?? ''),
            change.authority === undefined ? this.authority : (change.authority ?? ''),
            change.query === undefined ? this.query : (change.query ?? ''),
            change.fragment === undefined ? this.fragment : (change.fragment ?? '')
        );
    }

    toString(skipEncoding: boolean = false): string {
        let result = this.scheme ? `${this.scheme}:` : '';
        if (this.authority || this.scheme === 'file' || this.scheme === 'herdr-peek') {
            result += `//${encodeUriAuthority(this.authority, skipEncoding)}`;
        }
        result += encodeUriPath(this.path, skipEncoding);
        if (this.query) {
            result += `?${encodeUriQuery(this.query, skipEncoding)}`;
        }
        if (this.fragment) {
            result += `#${skipEncoding ? this.fragment : encodeURIComponent(this.fragment)}`;
        }
        return result;
    }

    toJSON(): any {
        return {
            $mid: 1,
            scheme: this.scheme,
            authority: this.authority,
            path: this.path,
            query: this.query,
            fragment: this.fragment,
            fsPath: this.fsPath
        };
    }
}

export class MockPosition {
    constructor(public readonly line: number, public readonly character: number) {}
}

export class MockRange {
    public readonly start: MockPosition;
    public readonly end: MockPosition;

    constructor(
        startLineOrPos: number | MockPosition,
        startCharacterOrEndPos: number | MockPosition,
        endLine?: number,
        endCharacter?: number
    ) {
        if (typeof startLineOrPos === 'object' && typeof startCharacterOrEndPos === 'object') {
            this.start = startLineOrPos;
            this.end = startCharacterOrEndPos;
        } else {
            const sLine = typeof startLineOrPos === 'number' ? startLineOrPos : 0;
            const sChar = typeof startCharacterOrEndPos === 'number' ? startCharacterOrEndPos : 0;
            const eLine = endLine !== undefined ? endLine : sLine;
            const eChar = endCharacter !== undefined ? endCharacter : sChar;
            this.start = new MockPosition(sLine, sChar);
            this.end = new MockPosition(eLine, eChar);
        }
    }

    get startLine(): number { return this.start.line; }
    get startCharacter(): number { return this.start.character; }
    get endLine(): number { return this.end.line; }
    get endCharacter(): number { return this.end.character; }

    contains(positionOrRange: any): boolean {
        const line = positionOrRange.line !== undefined ? positionOrRange.line : positionOrRange.start?.line;
        return line >= this.start.line && line <= this.end.line;
    }
}

export class MockCodeAction {
    public command?: any;
    public isPreferred?: boolean;
    public diagnostics?: any[];
    constructor(public title: string, public kind?: any) {}
}

export class MockCodeLens {
    constructor(public range: MockRange, public command?: any) {}
}

export class MockDiagnostic {
    public code?: string | number;
    public source?: string;
    constructor(public range: MockRange, public message: string, public severity: number = 0) {}
}

export const MockDiagnosticSeverity = {
    Error: 0,
    Warning: 1,
    Information: 2,
    Hint: 3
};

export const MockCodeActionKind = {
    QuickFix: { value: 'quickfix' },
    Refactor: { value: 'refactor' },
    Source: { value: 'source' }
};

export class MockEventEmitter<T> {
    private listeners: ((e: T) => any)[] = [];
    public event = (listener: (e: T) => any) => {
        this.listeners.push(listener);
        return { dispose: () => {
            const idx = this.listeners.indexOf(listener);
            if (idx >= 0) this.listeners.splice(idx, 1);
        }};
    };
    public fire(data: T): void {
        this.listeners.forEach(l => l(data));
    }
    public dispose(): void {
        this.listeners = [];
    }
}

import * as l10n from '@vscode/l10n';

export const mockVscode = {
    l10n: {
        t: (message: any, ...args: any[]): string => {
            return (l10n.t as any)(message, ...args);
        },
        uri: undefined,
        bundle: undefined
    },
    StatusBarAlignment: {
        Left: 1,
        Right: 2
    },
    ThemeIcon: MockThemeIcon,
    ThemeColor: MockThemeColor,
    FileDecoration: MockFileDecoration,
    Uri: MockUri,
    MarkdownString: MockMarkdownString,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState: {
        None: 0,
        Collapsed: 1,
        Expanded: 2
    },
    ProgressLocation: {
        SourceControl: 1,
        Window: 10,
        Notification: 15
    },
    Position: MockPosition,
    Range: MockRange,
    CodeAction: MockCodeAction,
    CodeLens: MockCodeLens,
    Diagnostic: MockDiagnostic,
    DiagnosticSeverity: MockDiagnosticSeverity,
    CodeActionKind: MockCodeActionKind,
    EventEmitter: MockEventEmitter,
    languages: {
        registerCodeActionsProvider: (selector: any, provider: any, metadata?: any) => ({ dispose: () => {} }),
        registerCodeLensProvider: (selector: any, provider: any) => ({ dispose: () => {} }),
        getDiagnostics: defaultGetDiagnostics
    },
    comments: {
        createCommentController: (id: string, label: string) => {
            return {
                id,
                label,
                commentingRangeProvider: undefined,
                createCommentThread: (uri: any, range: any, comments: any[]) => {
                    return {
                        uri,
                        range,
                        comments,
                        dispose: () => {}
                    };
                },
                dispose: () => {}
            };
        }
    },
    DataTransfer: MockDataTransfer,
    DataTransferItem: MockDataTransferItem,
    window: {
        createStatusBarItem: (idOrAlignment?: any, alignmentOrPriority?: any, priority?: any): MockStatusBarItem => {
            const item: MockStatusBarItem = {
                id: typeof idOrAlignment === 'string' ? idOrAlignment : 'default',
                alignment: typeof idOrAlignment === 'number' ? idOrAlignment : alignmentOrPriority,
                priority: priority || 0,
                text: '',
                tooltip: undefined,
                command: undefined,
                name: undefined,
                backgroundColor: undefined,
                visible: false,
                show() { this.visible = true; },
                hide() { this.visible = false; },
                dispose() { this.visible = false; }
            };
            mockState.statusBarItems.push(item);
            return item;
        },
        showWarningMessage: async (message: string, ...items: any[]): Promise<string | undefined> => {
            mockState.lastWarningMessage = { message, items };
            return mockState.warningMessageResponse;
        },
        showErrorMessage: async (message: string, ...items: any[]): Promise<string | undefined> => {
            mockState.lastWarningMessage = { message, items };
            return mockState.warningMessageResponse;
        },
        showInformationMessage: async (message: string, ...items: any[]): Promise<string | undefined> => {
            mockState.lastInformationMessage = { message, items };
            return mockState.informationMessageResponse;
        },
        withProgress: async <R>(_options: any, task: (progress: { report: (value: any) => void }, token: any) => Promise<R>): Promise<R> => {
            return await task({ report: () => {} }, { isCancellationRequested: false });
        },
        showInputBox: async (options?: any): Promise<string | undefined> => {
            return mockState.inputBoxResponse;
        },
        showQuickPick: async (items: any[], options?: any): Promise<any> => {
            return Array.isArray(items) && items.length > 0 ? items[0] : undefined;
        },
        createQuickPick: () => {
            const hideListeners: Array<() => void> = [];
            return {
                title: '',
                placeholder: '',
                items: [],
                selectedItems: [],
                onDidTriggerItemButton: (cb: any) => ({ dispose: () => {} }),
                onDidAccept: (cb: any) => ({ dispose: () => {} }),
                onDidHide: (cb: () => void) => {
                    hideListeners.push(cb);
                    return { dispose: () => {} };
                },
                show: () => {},
                hide: () => {
                    for (const listener of [...hideListeners]) {
                        listener();
                    }
                },
                dispose: () => {}
            };
        },
        createTreeView: (viewId: string, _options?: any): MockTreeView => {
            const view: MockTreeView = {
                badge: undefined,
                visible: true,
                selection: [],
                onDidChangeSelection: () => ({ dispose: () => {} }),
                onDidChangeVisibility: () => ({ dispose: () => {} }),
                dispose: () => {}
            };
            mockState.treeViews.set(viewId, view);
            return view;
        },
        registerFileDecorationProvider: (_provider: any) => ({ dispose: () => {} }),
        registerTerminalLinkProvider: (_provider: any) => ({ dispose: () => {} }),
        get activeTextEditor() {
            return mockState.activeTextEditor;
        },
        set activeTextEditor(editor: any) {
            mockState.activeTextEditor = editor;
        },
        showTextDocument: async (docOrUri: any, options?: any): Promise<any> => {
            const doc = docOrUri && typeof docOrUri.getText === 'function'
                ? docOrUri
                : await mockVscode.workspace.openTextDocument(docOrUri);
            mockState.shownDocuments.push(doc);
            const viewColumn = typeof options === 'number' ? options : (options?.viewColumn ?? 1);
            const preserveFocus = typeof options === 'object' && options !== null ? Boolean(options.preserveFocus) : false;
            const editor = {
                document: doc,
                selection: (typeof options === 'object' && options?.selection) ? options.selection : new MockRange(0, 0, 0, 0),
                selections: [],
                viewColumn
            };
            if (!preserveFocus) {
                mockState.activeTextEditor = editor;
            }
            return editor;
        }
    },
    workspace: {
        isTrusted: true,
        get textDocuments() {
            return mockState.openTextDocuments;
        },
        registerTextDocumentContentProvider: (scheme: string, provider: any) => {
            mockState.registeredTextDocumentContentProviders.set(scheme, provider);
            return {
                dispose: () => {
                    if (mockState.registeredTextDocumentContentProviders.get(scheme) === provider) {
                        mockState.registeredTextDocumentContentProviders.delete(scheme);
                    }
                }
            };
        },
        openTextDocument: async (uriOrPathOrOptions?: any): Promise<any> => {
            let uri: any;
            let explicitContent: string | undefined;
            let explicitLanguage = 'plaintext';
            if (typeof uriOrPathOrOptions === 'string') {
                uri = MockUri.file(uriOrPathOrOptions);
            } else if (uriOrPathOrOptions && typeof uriOrPathOrOptions === 'object' && 'scheme' in uriOrPathOrOptions) {
                uri = uriOrPathOrOptions;
            } else {
                uri = MockUri.from({ scheme: 'untitled', path: 'Untitled-1' });
                if (uriOrPathOrOptions && typeof uriOrPathOrOptions === 'object') {
                    if (typeof uriOrPathOrOptions.content === 'string') {
                        explicitContent = uriOrPathOrOptions.content;
                    }
                    if (typeof uriOrPathOrOptions.language === 'string') {
                        explicitLanguage = uriOrPathOrOptions.language;
                    }
                }
            }
            const provider = mockState.registeredTextDocumentContentProviders.get(uri.scheme);
            let content = explicitContent ?? '';
            if (provider && typeof provider.provideTextDocumentContent === 'function') {
                const provided = await provider.provideTextDocumentContent(uri, { isCancellationRequested: false });
                if (typeof provided === 'string') {
                    content = provided;
                }
            }
            const lines = content ? content.split(/\r?\n/) : [''];
            const lineCount = lines.length;
            const doc = {
                uri,
                fileName: uri.fsPath || uri.path || '',
                languageId: explicitLanguage,
                version: 1,
                isDirty: false,
                isClosed: false,
                lineCount,
                getText: () => content,
                lineAt: (lineOrPos: number | any) => {
                    const idx = typeof lineOrPos === 'number' ? lineOrPos : (lineOrPos?.line ?? 0);
                    const text = lines[idx] ?? '';
                    return {
                        lineNumber: idx,
                        text,
                        range: new MockRange(idx, 0, idx, text.length),
                        rangeIncludingLineBreak: new MockRange(idx, 0, idx, text.length),
                        firstNonWhitespaceCharacterIndex: text.search(/\S|$/),
                        isEmptyOrWhitespace: text.trim().length === 0
                    };
                }
            };
            mockState.openedTextDocuments.push({ uri, content, lineCount });
            const uriKey = typeof uri.toString === 'function' ? uri.toString() : String(uri);
            const existingIdx = mockState.openTextDocuments.findIndex(
                (d) => (typeof d?.uri?.toString === 'function' ? d.uri.toString() : String(d?.uri)) === uriKey
            );
            if (existingIdx >= 0) {
                mockState.openTextDocuments[existingIdx] = doc;
            } else {
                mockState.openTextDocuments.push(doc);
            }
            return doc;
        },
        onDidCloseTextDocument: (listener: (doc: any) => void) => {
            mockState.closeTextDocumentListeners.push(listener);
            return {
                dispose: () => {
                    const idx = mockState.closeTextDocumentListeners.indexOf(listener);
                    if (idx >= 0) {
                        mockState.closeTextDocumentListeners.splice(idx, 1);
                    }
                }
            };
        },
        requestWorkspaceTrust: async (options?: any): Promise<boolean | undefined> => {
            mockState.requestWorkspaceTrustCalls.push(options);
            if (mockState.workspaceTrustRequestResponse === true) {
                mockVscode.workspace.isTrusted = true;
                for (const listener of [...mockState.grantWorkspaceTrustListeners]) {
                    listener();
                }
            }
            return mockState.workspaceTrustRequestResponse;
        },
        onDidGrantWorkspaceTrust: (listener: () => any) => {
            mockState.grantWorkspaceTrustListeners.push(listener);
            return {
                dispose: () => {
                    const idx = mockState.grantWorkspaceTrustListeners.indexOf(listener);
                    if (idx >= 0) {
                        mockState.grantWorkspaceTrustListeners.splice(idx, 1);
                    }
                }
            };
        },
        onDidChangeConfiguration: (listener: (e: { affectsConfiguration: (section: string) => boolean }) => any) => {
            mockState.configurationChangeListeners.push(listener);
            return {
                dispose: () => {
                    const idx = mockState.configurationChangeListeners.indexOf(listener);
                    if (idx >= 0) {
                        mockState.configurationChangeListeners.splice(idx, 1);
                    }
                }
            };
        },
        asRelativePath: (pathOrUri: any, _includeWorkspaceFolder?: boolean): string => {
            const p = typeof pathOrUri === 'string' ? pathOrUri : (pathOrUri?.fsPath || pathOrUri?.path || '');
            return path.basename(p);
        },
        getConfiguration: (section?: string) => {
            return {
                get: <T>(key: string, defaultValue?: T): T => {
                    const fullKey = section ? `${section}.${key}` : key;
                    if (mockState.configurations.has(fullKey)) {
                        return mockState.configurations.get(fullKey);
                    }
                    if (mockState.configurations.has(key)) {
                        return mockState.configurations.get(key);
                    }
                    return defaultValue as T;
                }
            };
        }
    },
    commands: {
        executeCommand: async (command: string, ...args: any[]): Promise<any> => {
            mockState.executedCommands.push({ command, args });
            return undefined;
        }
    },
    env: {
        clipboard: {
            readText: async (): Promise<string> => '',
            writeText: async (_value: string): Promise<void> => {}
        }
    }
};

// Install mock into require cache for 'vscode'
const Module = require('module');
const originalRequire = Module.prototype.require;
Module.prototype.require = function(id: string) {
    if (id === 'vscode') {
        return mockVscode;
    }
    return originalRequire.apply(this, arguments);
};
