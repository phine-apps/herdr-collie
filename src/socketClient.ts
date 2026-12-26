/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as net from 'net';
import * as path from 'path';
import * as os from 'os';
import { EventEmitter } from 'events';
import { StringDecoder } from 'string_decoder';
import { normalizeIntegrationTargetForSocket } from './parsers';

export interface HerdrSnapshotWorkspace {
    workspace_id: string;
    number?: number;
    label?: string;
    focused?: boolean;
    pane_count?: number;
    tab_count?: number;
    active_tab_id?: string;
    agent_status?: string;
}

export interface HerdrSnapshotPane {
    pane_id: string;
    workspace_id: string;
    tab_id?: string;
    focused?: boolean;
    cwd?: string;
    foreground_cwd?: string;
    agent?: string;
    display_agent?: string;
    agent_status?: string;
    command?: string;
    name?: string;
    blocked_kind?: string;
    kind?: string;
    progress?: number;
    status_message?: string;
    msg?: string;
}

export interface HerdrSnapshotAgent {
    id?: string;
    name?: string;
    agent?: string;
    display_agent?: string;
    pane_id?: string;
    workspace_id?: string;
    status?: string;
    agent_status?: string;
    blocked_kind?: string;
    kind?: string;
    progress?: number;
    status_message?: string;
    msg?: string;
}

export interface HerdrIntegrationInfo {
    target: string;
    label: string;
    command: string;
    available: boolean;
    state: 'not_installed' | 'current' | 'outdated' | string;
}

export interface HerdrAgentManifestInfo {
    agent: string;
    source: string;
    source_kind: string;
    active_version?: string | null;
    warning?: string | null;
}

export interface HerdrWorktreeCreateParams {
    workspaceId?: string;
    cwd?: string;
    branch?: string;
    base?: string;
    path?: string;
    label?: string;
    focus?: boolean;
    trustRepository?: boolean;
}

export interface HerdrWorkspaceCreateParams {
    cwd?: string;
    label?: string;
    focus?: boolean;
    sourceWorkspaceId?: string;
}

export interface HerdrPaneSplitParams {
    direction: 'right' | 'down';
    targetPaneId?: string;
    workspaceId?: string;
    cwd?: string;
    ratio?: number;
    focus?: boolean;
}

export interface HerdrAgentStartParams {
    name: string;
    kind: string;
    paneId: string;
    args?: string[];
    timeoutMs?: number;
}

export interface HerdrSessionSnapshot {
    version?: string;
    protocol?: number;
    focused_workspace_id?: string;
    focused_tab_id?: string;
    focused_pane_id?: string;
    workspaces?: HerdrSnapshotWorkspace[];
    tabs?: any[];
    panes?: HerdrSnapshotPane[];
    layouts?: any[];
    agents?: HerdrSnapshotAgent[];
}

/**
 * Validates a session name for safe CLI usage and filesystem safety.
 */
export function validateSessionName(name: string): string | null {
    if (!name || !name.trim()) return 'Session name cannot be empty';
    const trimmed = name.trim();
    if (trimmed.startsWith('-')) return 'Session name cannot start with a hyphen (-)';
    if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
        return 'Session name can only contain alphanumeric characters, underscores, and hyphens';
    }
    return null;
}

/**
 * Sanitizes a session name for CLI arguments, stripping disallowed characters and leading hyphens.
 */
export function sanitizeSessionName(name?: string): string {
    if (!name) return '';
    return name.trim().replace(/[^a-zA-Z0-9_-]/g, '').replace(/^-+/, '');
}

/**
 * Normalizes a configured session name using validateSessionName(), falling back when invalid.
 */
export function normalizeConfiguredSessionName(name?: unknown, fallback: string = 'vscode'): string {
    if (typeof name !== 'string') return fallback;
    const trimmed = name.trim();
    if (!trimmed || validateSessionName(trimmed) !== null) {
        return fallback;
    }
    return trimmed;
}

/**
 * Validates that a CLI target/pane/workspace/tab ID is non-empty and safe from option injection or shell metacharacters.
 */
export function isSafeCliTargetId(id: unknown): id is string {
    if (typeof id !== 'string') return false;
    const trimmed = id.trim();
    if (!trimmed || trimmed.startsWith('-')) return false;
    return !/[\s\r\n\0;|&$`\\]/.test(trimmed);
}

/**
 * Resolves Herdr's base configuration directory across platforms:
 * - Windows: %APPDATA%\herdr (falling back to ~/AppData/Roaming/herdr)
 * - Unix: $XDG_CONFIG_HOME/herdr (falling back to ~/.config/herdr)
 */
export function getHerdrConfigDir(): string {
    if (process.platform === 'win32') {
        const appData = process.env['APPDATA']?.trim();
        if (appData && path.win32.isAbsolute(appData)) {
            return path.join(appData, 'herdr');
        }
        return path.join(os.homedir(), 'AppData', 'Roaming', 'herdr');
    }
    const xdgConfigHome = process.env['XDG_CONFIG_HOME']?.trim();
    if (xdgConfigHome && path.posix.isAbsolute(xdgConfigHome)) {
        return path.join(xdgConfigHome, 'herdr');
    }
    return path.join(os.homedir(), '.config', 'herdr');
}

/**
 * Resolves the socket path for a given session name.
 */
export function getSessionSocketPath(sessionName?: string): string {
    const envSocketPath = process.env['HERDR_SOCKET_PATH'];
    const envSession = process.env['HERDR_SESSION'];
    const configDir = getHerdrConfigDir();
    if (!sessionName || sessionName === 'default') {
        if (envSocketPath && (!sessionName || !envSession || envSession === 'default')) {
            return envSocketPath;
        }
        return path.join(configDir, 'herdr.sock');
    }
    if (envSession === sessionName && envSocketPath) {
        return envSocketPath;
    }
    // Sanitize sessionName to prevent path traversal
    const safeSessionName = path.basename(sessionName).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(configDir, 'sessions', safeSessionName || 'default', 'herdr.sock');
}

export interface HerdrSocketClientEvents {
    connect: () => void;
    disconnect: () => void;
    event: (message: unknown) => void;
    error: (err: Error) => void;
}

export declare interface HerdrSocketClient {
    on<K extends keyof HerdrSocketClientEvents>(event: K, listener: HerdrSocketClientEvents[K]): this;
    once<K extends keyof HerdrSocketClientEvents>(event: K, listener: HerdrSocketClientEvents[K]): this;
    off<K extends keyof HerdrSocketClientEvents>(event: K, listener: HerdrSocketClientEvents[K]): this;
}

export const DEFAULT_HERDR_SUBSCRIPTIONS = [
    { type: 'workspace.created' },
    { type: 'workspace.updated' },
    { type: 'workspace.metadata_updated' },
    { type: 'workspace.renamed' },
    { type: 'workspace.moved' },
    { type: 'workspace.reordered' },
    { type: 'workspace.closed' },
    { type: 'workspace.focused' },
    { type: 'worktree.created' },
    { type: 'worktree.opened' },
    { type: 'worktree.removed' },
    { type: 'tab.created' },
    { type: 'tab.closed' },
    { type: 'tab.focused' },
    { type: 'tab.renamed' },
    { type: 'tab.moved' },
    { type: 'pane.created' },
    { type: 'pane.closed' },
    { type: 'pane.updated' },
    { type: 'pane.focused' },
    { type: 'pane.moved' },
    { type: 'pane.exited' },
    { type: 'pane.agent_detected' },
    { type: 'pane.agent_status_changed' },
    { type: 'layout.updated' }
];

export const LEGACY_HERDR_SUBSCRIPTIONS = DEFAULT_HERDR_SUBSCRIPTIONS.filter(
    (sub) => sub.type !== 'pane.agent_status_changed'
);

export class HerdrSocketClient extends EventEmitter {
    private static readonly MAX_INITIAL_RETRIES = 3;
    private static readonly MAX_DISCONNECT_RETRIES = 8;

    private socket: net.Socket | null = null;
    private socketPath: string;
    private buffer = '';
    private requestIdCounter = 1;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private isDisposed = false;
    private _isConnected = false;
    private wasConnected = false;
    private recoveringFromDisconnect = false;
    private subscribeFallbackAttempted = false;
    private lastErrorCode: string | undefined;
    private activeRequestCleanups: Set<() => void> = new Set();
    private inFlightSnapshotPromise: Promise<HerdrSessionSnapshot | null> | null = null;
    private snapshotGeneration = 0;
    private lastSnapshot: { value: HerdrSessionSnapshot; timestamp: number; generation: number } | null = null;

    /**
     * Creates a client bound directly to an explicit Unix socket path (for testing or custom socket paths).
     */
    public static fromSocketPath(socketPath: string): HerdrSocketClient {
        if (!socketPath || !socketPath.trim()) {
            throw new Error('Invalid Herdr socket path: path cannot be empty');
        }
        return new HerdrSocketClient(undefined, socketPath);
    }

    constructor(sessionName?: string, directSocketPath?: string) {
        super();
        if (directSocketPath) {
            this.socketPath = directSocketPath;
        } else if (sessionName !== undefined) {
            const trimmed = sessionName.trim();
            if (trimmed.includes('/') || trimmed.includes('\\') || validateSessionName(trimmed) !== null) {
                throw new Error(`Invalid Herdr session name: "${sessionName}"`);
            }
            this.socketPath = getSessionSocketPath(trimmed);
        } else {
            this.socketPath = getSessionSocketPath();
        }

        // Register default no-op error handler to prevent Node.js unhandled 'error' event crash
        this.on('error', () => {});
    }

    public get isConnected(): boolean {
        return this._isConnected;
    }

    /**
     * Immediately triggers a reconnection attempt if disconnected and not disposed (e.g. on window focus).
     */
    public retryNow(): void {
        if (this.isDisposed || this._isConnected || this.socket) return;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.reconnectAttempts = 0;
        this.recoveringFromDisconnect = false;
        this.connect();
    }

    public connect(): void {
        if (this.isDisposed || this.socket) return;

        try {
            const sock = net.createConnection(this.socketPath);
            this.socket = sock;
            const decoder = new StringDecoder('utf8');
            this.buffer = '';

            sock.on('connect', () => {
                if (this.isDisposed || this.socket !== sock) return;
                this._isConnected = true;
                this.wasConnected = true;
                this.recoveringFromDisconnect = false;
                this.subscribeFallbackAttempted = false;
                this.reconnectAttempts = 0;
                this.lastErrorCode = undefined;
                this.emit('connect');
                // Subscribe to events automatically upon connection
                const payload = JSON.stringify({
                    id: 'collie_sub',
                    method: 'events.subscribe',
                    params: { subscriptions: DEFAULT_HERDR_SUBSCRIPTIONS }
                }) + '\n';
                sock.write(payload, (err) => {
                    if (err && !this.isDisposed && this.socket === sock) {
                        this.emit('error', err);
                    }
                });
            });

            sock.on('data', (data: Buffer) => {
                if (this.isDisposed || this.socket !== sock) return;
                this.handleData(decoder.write(data));
            });

            sock.on('error', (err: Error) => {
                if (this.isDisposed || this.socket !== sock) return;
                this._isConnected = false;
                this.lastErrorCode = (err as NodeJS.ErrnoException)?.code;
                this.emit('error', err);
            });

            sock.on('close', () => {
                const trailing = decoder.end();
                if (!this.isDisposed && this.socket === sock && trailing) {
                    this.handleData(trailing);
                }
                this.buffer = '';
                if (this.isDisposed || this.socket !== sock) return;
                const hadConnected = this.wasConnected;
                this.wasConnected = false;
                if (hadConnected) {
                    this.recoveringFromDisconnect = true;
                }
                this._isConnected = false;
                this.socket = null;
                this.invalidateSnapshotCache();
                if (hadConnected) {
                    this.emit('disconnect');
                }
                this.scheduleReconnect(undefined, hadConnected || this.recoveringFromDisconnect);
            });
        } catch (e: any) {
            if (this.isDisposed) return;
            const hadConnected = this.wasConnected;
            this.wasConnected = false;
            if (hadConnected) {
                this.recoveringFromDisconnect = true;
            }
            this._isConnected = false;
            this.socket = null;
            this.lastErrorCode = (e as NodeJS.ErrnoException)?.code;
            this.emit('error', e);
            this.scheduleReconnect(undefined, hadConnected || this.recoveringFromDisconnect);
        }
    }

    private scheduleReconnect(customDelayMs?: number, hadConnected: boolean = this.wasConnected || this.recoveringFromDisconnect): void {
        if (this.isDisposed || this.reconnectTimer) return;

        const isUnavailableError = !hadConnected && (this.lastErrorCode === 'ENOENT' || this.lastErrorCode === 'ECONNREFUSED');
        const maxRetries = isUnavailableError
            ? HerdrSocketClient.MAX_INITIAL_RETRIES
            : HerdrSocketClient.MAX_DISCONNECT_RETRIES;

        if (this.reconnectAttempts >= maxRetries) {
            // Stop busy reconnection loops when daemon is absent; retryNow() resumes on focus/commands
            this.recoveringFromDisconnect = false;
            return;
        }

        const baseDelay = isUnavailableError
            ? Math.min(1000 * Math.pow(2, this.reconnectAttempts), 60000)
            : Math.min(300 * Math.pow(1.8, this.reconnectAttempts), 5000);
        const delayMs = customDelayMs ?? baseDelay;
        this.reconnectAttempts++;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delayMs);
    }

    private handleData(chunk: string): void {
        this.buffer += chunk;
        if (this.buffer.length > 5 * 1024 * 1024) {
            // Prevent unbounded buffer accumulation and resync stream cleanly
            this.buffer = '';
            const err = new Error('Herdr socket event stream exceeded maximum buffer size');
            this.emit('error', err);
            if (this.socket) {
                this.socket.destroy(err);
            }
            return;
        }
        const lines = this.buffer.split('\n');
        // Keep unfinished trailing chunk in buffer
        this.buffer = lines.pop() || '';

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const message = JSON.parse(trimmed);
                this.handleMessage(message);
            } catch (e) {
                // Ignore parse errors on malformed chunks
            }
        }
    }

    private invalidateSnapshotCache(): void {
        this.snapshotGeneration++;
        this.inFlightSnapshotPromise = null;
        this.lastSnapshot = null;
    }

    private handleMessage(message: any): void {
        // Handle RPC response to events.subscribe requests without emitting a spurious event
        if (message && typeof message === 'object' && (message.id === 'collie_sub' || message.id === 'collie_sub_fallback')) {
            if (message.error) {
                const errObj = message.error;
                const errCode = typeof errObj === 'object' && errObj !== null && typeof errObj.code === 'string'
                    ? errObj.code
                    : '';
                const errMsg = typeof errObj === 'string'
                    ? (errObj || 'Herdr subscription error')
                    : (typeof errObj?.message === 'string' && errObj.message
                        ? errObj.message
                        : (errCode || 'Herdr subscription error'));
                const isUnsupportedTopic = message.id === 'collie_sub'
                    && !this.subscribeFallbackAttempted
                    && (
                        /pane\.agent_status_changed|unknown\s+variant|unknown\s+(?:event|subscription)|unsupported\s+(?:event|subscription)|invalid\s+event\s+type/i.test(errMsg)
                        || /^(?:unknown_event|unsupported_event|unknown_subscription|invalid_event_type)$/i.test(errCode.trim())
                    );
                if (isUnsupportedTopic && this.socket && !this.isDisposed) {
                    this.subscribeFallbackAttempted = true;
                    const activeSock = this.socket;
                    const fallbackPayload = JSON.stringify({
                        id: 'collie_sub_fallback',
                        method: 'events.subscribe',
                        params: { subscriptions: LEGACY_HERDR_SUBSCRIPTIONS }
                    }) + '\n';
                    activeSock.write(fallbackPayload, (err) => {
                        if (err && !this.isDisposed && this.socket === activeSock) {
                            this.emit('error', err);
                        }
                    });
                    return;
                }
                this.emit('error', new Error(errMsg));
            }
            return;
        }
        // Pushed event or broadcast notification invalidates cached snapshot state
        this.invalidateSnapshotCache();
        this.emit('event', message);
    }

    public request<T = any>(method: string, params: any = {}, timeoutMs = 5000): Promise<T> {
        if (this.isDisposed) {
            return Promise.reject(new Error('HerdrSocketClient disposed'));
        }

        const id = `collie_${this.requestIdCounter++}`;
        const payload = JSON.stringify({ id, method, params }) + '\n';

        return new Promise<T>((resolve, reject) => {
            let buf = '';
            const decoder = new StringDecoder('utf8');
            let finished = false;
            let reqSock: net.Socket | null = null;

            const cleanup = () => {
                this.activeRequestCleanups.delete(abort);
                clearTimeout(timer);
                if (reqSock) {
                    reqSock.removeAllListeners();
                    reqSock.on('error', () => {});
                    reqSock.destroy();
                    reqSock = null;
                }
            };

            const abort = () => {
                if (!finished) {
                    finished = true;
                    cleanup();
                    reject(new Error('HerdrSocketClient disposed'));
                }
            };
            this.activeRequestCleanups.add(abort);

            const timer = setTimeout(() => {
                if (!finished) {
                    finished = true;
                    cleanup();
                    reject(new Error(`Herdr socket request timed out for method '${method}'`));
                }
            }, timeoutMs);

            const formatApiError = (error: unknown): Error => {
                if (typeof error === 'string') {
                    return new Error(error || 'Herdr API error');
                }
                if (error && typeof error === 'object') {
                    const errObj = error as { message?: unknown; code?: unknown };
                    if (typeof errObj.message === 'string' && errObj.message) {
                        return new Error(errObj.message);
                    }
                    if (typeof errObj.code === 'string' && errObj.code) {
                        return new Error(errObj.code);
                    }
                }
                return new Error('Herdr API error');
            };

            const isMatchingResponse = (msg: any): boolean => {
                if (!msg || typeof msg !== 'object') return false;
                return msg.id === id || (msg.id === undefined && (msg.result !== undefined || msg.error !== undefined));
            };

            try {
                reqSock = net.createConnection(this.socketPath);
                reqSock.on('connect', () => {
                    reqSock!.write(payload, (err) => {
                        if (err && !finished) {
                            finished = true;
                            cleanup();
                            reject(err);
                        }
                    });
                });

                reqSock.on('data', (chunk: Buffer) => {
                    if (finished) return;
                    buf += decoder.write(chunk);
                    if (buf.length > 5 * 1024 * 1024) {
                        finished = true;
                        cleanup();
                        reject(new Error(`Herdr socket response exceeded maximum buffer size for method '${method}'`));
                        return;
                    }
                    const lines = buf.split('\n');
                    buf = lines.pop() || '';
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (!trimmed) continue;
                        try {
                            const msg = JSON.parse(trimmed);
                            if (isMatchingResponse(msg)) {
                                if (!finished) {
                                    finished = true;
                                    cleanup();
                                    if (msg.error) {
                                        reject(formatApiError(msg.error));
                                    } else {
                                        resolve(msg.result !== undefined ? msg.result : msg);
                                    }
                                    return;
                                }
                            }
                        } catch {
                            // Ignore malformed line
                        }
                    }
                });

                reqSock.on('close', () => {
                    buf += decoder.end();
                    if (!finished) {
                        finished = true;
                        cleanup();
                        if (buf.length > 5 * 1024 * 1024) {
                            reject(new Error(`Herdr socket response exceeded maximum buffer size for method '${method}'`));
                            return;
                        }
                        const lines = buf.split('\n');
                        for (const line of lines) {
                            const trimmed = line.trim();
                            if (!trimmed) continue;
                            try {
                                const msg = JSON.parse(trimmed);
                                if (isMatchingResponse(msg)) {
                                    if (msg.error) {
                                        reject(formatApiError(msg.error));
                                    } else {
                                        resolve(msg.result !== undefined ? msg.result : msg);
                                    }
                                    return;
                                }
                            } catch {}
                        }
                        reject(new Error(`Herdr socket closed before response received for method '${method}'`));
                    }
                });

                reqSock.on('error', (err: Error) => {
                    if (!finished) {
                        finished = true;
                        cleanup();
                        reject(err);
                    }
                });
            } catch (err: any) {
                finished = true;
                cleanup();
                reject(err);
            }
        });
    }

    public async getSnapshot(maxAgeMs: number = 0): Promise<HerdrSessionSnapshot | null> {
        if (this.isDisposed) {
            return null;
        }
        if (
            maxAgeMs > 0 &&
            this.lastSnapshot &&
            this.lastSnapshot.generation === this.snapshotGeneration &&
            Date.now() - this.lastSnapshot.timestamp <= maxAgeMs
        ) {
            return this.lastSnapshot.value;
        }
        if (this.inFlightSnapshotPromise) {
            return this.inFlightSnapshotPromise;
        }

        const gen = this.snapshotGeneration;
        const promise = this.request<{ snapshot: HerdrSessionSnapshot }>('session.snapshot', {})
            .then((res) => {
                const snap = res?.snapshot || (res as any) || null;
                if (snap && gen === this.snapshotGeneration && !this.isDisposed) {
                    this.lastSnapshot = {
                        value: snap,
                        timestamp: Date.now(),
                        generation: gen
                    };
                }
                return snap;
            })
            .catch(() => null)
            .finally(() => {
                if (this.inFlightSnapshotPromise === promise) {
                    this.inFlightSnapshotPromise = null;
                }
            });

        this.inFlightSnapshotPromise = promise;
        return promise;
    }

    /**
     * Sends key presses (e.g. ['y', 'enter']) to a target pane via socket
     */
    public async sendPaneKeys(paneId: string, keys: string[]): Promise<any> {
        return await this.request('pane.send_keys', { pane_id: paneId, keys });
    }

    /**
     * Sends key presses to an agent target via socket
     */
    public async sendAgentKeys(agentId: string, keys: string[]): Promise<any> {
        return await this.request('agent.send_keys', { target: agentId, keys });
    }

    /**
     * Sends raw input text/keystrokes to a target pane via socket
     */
    public async sendPaneInput(paneId: string, text: string, keys?: string[]): Promise<any> {
        try {
            return await this.request('pane.send_input', {
                pane_id: paneId,
                text,
                ...(keys && keys.length > 0 ? { keys } : {})
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err ?? '');
            const isUnsupportedMethod = /unknown\s+method|method\s+not\s+found|unsupported\s+(?:rpc\s+)?method|unrecognized\s+method|not\s+implemented|-32601/i.test(msg);
            if (!isUnsupportedMethod) {
                throw err;
            }
            if (keys && keys.length > 0) {
                await this.request('pane.send_text', { pane_id: paneId, text });
                return await this.request('pane.send_keys', { pane_id: paneId, keys });
            }
            return await this.request('pane.send_text', { pane_id: paneId, text });
        }
    }

    /**
     * Sends prompt to an agent via socket
     */
    public async sendAgentPrompt(agentIdOrPaneId: string, prompt: string): Promise<any> {
        return await this.request('agent.prompt', { target: agentIdOrPaneId, text: prompt });
    }

    /**
     * Moves workspace(s) before another workspace, or to the end of the list if beforeWorkspaceId is null
     */
    public async moveWorkspaces(workspaceIds: string[], beforeWorkspaceId: string | null): Promise<any> {
        return await this.request('workspace.move_block', {
            workspace_ids: workspaceIds,
            before_workspace_id: beforeWorkspaceId
        });
    }

    /**
     * Lists Herdr built-in agent integrations and their installation state.
     */
    public async listIntegrations(): Promise<HerdrIntegrationInfo[]> {
        const res = await this.request<{ integrations?: HerdrIntegrationInfo[] }>('integration.list', {});
        return Array.isArray(res?.integrations) ? res.integrations : [];
    }

    /**
     * Installs or updates a Herdr built-in agent integration.
     */
    public async installIntegration(target: string): Promise<any> {
        const socketTarget = normalizeIntegrationTargetForSocket(target) || target;
        return await this.request('integration.install', { target: socketTarget }, 15000);
    }

    /**
     * Uninstalls a Herdr built-in agent integration.
     */
    public async uninstallIntegration(target: string): Promise<any> {
        const socketTarget = normalizeIntegrationTargetForSocket(target) || target;
        return await this.request('integration.uninstall', { target: socketTarget }, 15000);
    }

    /**
     * Queries active agent manifests loaded by the Herdr server.
     */
    public async getAgentManifests(): Promise<HerdrAgentManifestInfo[]> {
        const res = await this.request<{ manifests?: HerdrAgentManifestInfo[] }>('server.agent_manifests', {});
        return Array.isArray(res?.manifests) ? res.manifests : [];
    }

    /**
     * Starts a supported interactive agent inside an existing shell pane and waits until it is ready for input.
     */
    public async startAgent(params: HerdrAgentStartParams): Promise<any> {
        const startupTimeoutMs = params.timeoutMs !== undefined
            ? Math.min(300000, Math.max(3001, params.timeoutMs))
            : 30000;
        return await this.request(
            'agent.start',
            {
                name: params.name,
                kind: params.kind,
                pane_id: params.paneId,
                ...(params.args && params.args.length > 0 ? { args: params.args } : {}),
                timeout_ms: startupTimeoutMs
            },
            startupTimeoutMs + 5000
        );
    }

    /**
     * Creates and opens a Git worktree-backed workspace via Herdr native worktree API.
     */
    public async createWorktree(params: HerdrWorktreeCreateParams): Promise<any> {
        return await this.request(
            'worktree.create',
            {
                ...(params.workspaceId ? { workspace_id: params.workspaceId } : {}),
                ...(params.cwd ? { cwd: params.cwd } : {}),
                ...(params.branch ? { branch: params.branch } : {}),
                ...(params.base ? { base: params.base } : {}),
                ...(params.path ? { path: params.path } : {}),
                ...(params.label ? { label: params.label } : {}),
                focus: Boolean(params.focus),
                trust_repository: Boolean(params.trustRepository)
            },
            15000
        );
    }

    /**
     * Creates a new Herdr workspace in the active session.
     */
    public async createWorkspace(params: HerdrWorkspaceCreateParams): Promise<any> {
        return await this.request(
            'workspace.create',
            {
                ...(params.cwd ? { cwd: params.cwd } : {}),
                ...(params.label ? { label: params.label } : {}),
                ...(params.sourceWorkspaceId ? { source_workspace_id: params.sourceWorkspaceId } : {}),
                focus: Boolean(params.focus)
            },
            15000
        );
    }

    /**
     * Splits an existing Herdr pane (`right` or `down`) and returns the newly created pane metadata.
     */
    public async splitPane(params: HerdrPaneSplitParams): Promise<any> {
        return await this.request(
            'pane.split',
            {
                direction: params.direction,
                ...(params.targetPaneId ? { target_pane_id: params.targetPaneId } : {}),
                ...(params.workspaceId ? { workspace_id: params.workspaceId } : {}),
                ...(params.cwd ? { cwd: params.cwd } : {}),
                ...(params.ratio !== undefined ? { ratio: params.ratio } : {}),
                focus: Boolean(params.focus)
            },
            15000
        );
    }

    public dispose(): void {
        this.isDisposed = true;
        this.invalidateSnapshotCache();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        for (const abort of Array.from(this.activeRequestCleanups)) {
            abort();
        }
        this.activeRequestCleanups.clear();
        if (this.socket) {
            this.socket.removeAllListeners();
            this.socket.on('error', () => {});
            this.socket.destroy();
            this.socket = null;
        }
        this.buffer = '';
        this._isConnected = false;
        this.wasConnected = false;
        this.recoveringFromDisconnect = false;
        this.subscribeFallbackAttempted = false;
        this.removeAllListeners();
    }
}
