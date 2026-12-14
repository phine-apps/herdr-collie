/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as toml from 'smol-toml';
import { isWorkspaceTrusted } from './workspaceTrust';
import { normalizeConfiguredSessionName, validateSessionName } from './socketClient';

let originalConfigPathCache: string | null = null;
let originalEnvConfigPath: string | undefined = undefined;
let hasCapturedOriginalEnvConfigPath = false;

/**
 * Returns the path to the user's original herdr config.toml.
 */
export function getOriginalConfigPath(): string {
    if (originalConfigPathCache) {
        return originalConfigPathCache;
    }
    const envPath = process.env['HERDR_ORIGINAL_CONFIG_PATH'] || process.env['HERDR_CONFIG_PATH'];
    if (envPath && !envPath.includes('herdr_config_embedded.toml')) {
        originalConfigPathCache = envPath;
    } else {
        originalConfigPathCache = path.join(os.homedir(), '.config', 'herdr', 'config.toml');
    }
    return originalConfigPathCache;
}

/**
 * Reset cached original config path (mainly for unit testing).
 */
export function setOriginalConfigPathForTesting(customPath: string | null) {
    originalConfigPathCache = customPath;
    originalEnvConfigPath = undefined;
    hasCapturedOriginalEnvConfigPath = false;
}

/**
 * Generates TOML content with sidebar hidden settings merged.
 */
export function generateEmbeddedConfigContent(originalContent: string, hideSidebar: boolean = true): string {
    if (!hideSidebar) {
        return originalContent;
    }

    try {
        let parsed: any = {};
        if (originalContent.trim().length > 0) {
            parsed = toml.parse(originalContent);
        }

        const uiSection = (parsed.ui && typeof parsed.ui === 'object') ? parsed.ui : {};
        parsed.ui = {
            ...uiSection,
            sidebar_width: 0,
            sidebar_min_width: 0,
            sidebar_start_collapsed: true,
            sidebar_collapsed_mode: 'hidden'
        };

        return toml.stringify(parsed);
    } catch (e) {
        // Fallback in case of parse error: append/return minimal UI config
        return originalContent + '\n\n[ui]\nsidebar_width = 0\nsidebar_min_width = 0\nsidebar_start_collapsed = true\nsidebar_collapsed_mode = "hidden"\n';
    }
}





export interface ExtensionContextLike {
    globalStorageUri: { fsPath: string };
    environmentVariableCollection?: {
        replace(variable: string, value: string): void;
        delete?(variable: string): void;
        clear?(): void;
    };
    subscriptions: { dispose(): any }[];
}

/**
 * Notifies running Herdr servers (default plus any configured/active sessions) to reload config.
 */
export function reloadConfigForSessions(sessionNames?: string | string[], vscodeModule?: any): void {
    if (!isWorkspaceTrusted(vscodeModule)) {
        return;
    }
    const targets = new Set<string>();
    const addIfValid = (raw: unknown) => {
        if (typeof raw !== 'string') return;
        const trimmed = raw.trim();
        if (trimmed && validateSessionName(trimmed) === null) {
            targets.add(trimmed);
        }
    };
    if (Array.isArray(sessionNames)) {
        for (const s of sessionNames) {
            addIfValid(s);
        }
    } else {
        addIfValid(sessionNames);
    }

    if (targets.size === 0) {
        targets.add('vscode');
    }

    try {
        const { execHerdr } = require('./executors');
        execHerdr(['server', 'reload-config'], { skipAutoStart: true }, () => {});
        for (const session of targets) {
            if (session !== 'default') {
                execHerdr(['--session', session, 'server', 'reload-config'], { skipAutoStart: true }, () => {});
            }
        }
    } catch (e) {}
}

let syncQueue: Promise<unknown> = Promise.resolve();

function enqueueSyncTask<T>(task: () => Promise<T>): Promise<T> {
    const run = syncQueue.then(task, task);
    syncQueue = run.catch(() => undefined);
    return run;
}

/**
 * Synchronizes the embedded herdr config asynchronously and sets the HERDR_CONFIG_PATH environment variable.
 */
export function syncHerdrConfig(
    context: ExtensionContextLike,
    hideSidebar: boolean = true,
    sessionNames?: string | string[],
    vscodeModule?: any
): Promise<string | undefined> {
    return enqueueSyncTask(async () => {
        if (!isWorkspaceTrusted(vscodeModule)) {
            return undefined;
        }

        if (!hasCapturedOriginalEnvConfigPath) {
            const currentEnv = process.env['HERDR_CONFIG_PATH'];
            originalEnvConfigPath = currentEnv && !currentEnv.includes('herdr_config_embedded.toml')
                ? currentEnv
                : undefined;
            hasCapturedOriginalEnvConfigPath = true;
        }

        if (!hideSidebar) {
            if (originalEnvConfigPath !== undefined) {
                if (context.environmentVariableCollection) {
                    context.environmentVariableCollection.replace('HERDR_CONFIG_PATH', originalEnvConfigPath);
                }
                if (process.env['HERDR_CONFIG_PATH']?.includes('herdr_config_embedded.toml')) {
                    process.env['HERDR_CONFIG_PATH'] = originalEnvConfigPath;
                }
            } else {
                if (context.environmentVariableCollection && typeof context.environmentVariableCollection.clear === 'function') {
                    context.environmentVariableCollection.clear();
                }
                if (process.env['HERDR_CONFIG_PATH']?.includes('herdr_config_embedded.toml')) {
                    delete process.env['HERDR_CONFIG_PATH'];
                }
            }
            reloadConfigForSessions(sessionNames, vscodeModule);
            return undefined;
        }

        const origPath = getOriginalConfigPath();
        let originalContent = '';
        try {
            originalContent = await fs.promises.readFile(origPath, 'utf8');
        } catch (e: any) {
            if (e?.code !== 'ENOENT') {
                console.error('[herdr-collie] Failed to read original config.toml:', e);
            }
        }

        const newContent = generateEmbeddedConfigContent(originalContent, true);
        const storageDir = context.globalStorageUri.fsPath;

        try {
            await fs.promises.mkdir(storageDir, { recursive: true });
            const embeddedPath = path.join(storageDir, 'herdr_config_embedded.toml');
            const tmpPath = path.join(storageDir, `.herdr_config_embedded.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
            try {
                await fs.promises.writeFile(tmpPath, newContent, { encoding: 'utf8', mode: 0o600 });
                await fs.promises.rename(tmpPath, embeddedPath);
            } catch (writeErr) {
                try { await fs.promises.unlink(tmpPath); } catch {}
                throw writeErr;
            }

            if (context.environmentVariableCollection) {
                context.environmentVariableCollection.replace('HERDR_CONFIG_PATH', embeddedPath);
            }
            process.env['HERDR_CONFIG_PATH'] = embeddedPath;

            // Notify running servers to reload config
            reloadConfigForSessions(sessionNames, vscodeModule);

            return embeddedPath;
        } catch (e) {
            console.error('[herdr-collie] Failed to write embedded config.toml:', e);
            return undefined;
        }
    });
}

export interface ConfigManagerHandle {
    dispose(): void;
    ready: Promise<string | undefined>;
    whenIdle(): Promise<void>;
}

/**
 * Sets up file watching on the original config.toml and listens to configuration changes.
 */
export function setupConfigManager(
    context: any,
    vscodeModule?: any,
    getSessionNames?: () => string | string[]
): ConfigManagerHandle {
    let vscode = vscodeModule;
    if (!vscode) {
        try {
            vscode = require('vscode');
        } catch (e) {
            // In unit tests without vscode runtime
        }
    }

    if (!isWorkspaceTrusted(vscode)) {
        return {
            ready: Promise.resolve(undefined),
            whenIdle: () => Promise.resolve(),
            dispose: () => {}
        };
    }

    const getHideSidebarSetting = () => {
        if (vscode && vscode.workspace) {
            const config = vscode.workspace.getConfiguration('herdr-collie');
            return config.get('hideHerdrSidebar', true);
        }
        return true;
    };

    const getTargetSessions = (): string[] => {
        const sessions = new Set<string>();
        if (vscode && vscode.workspace) {
            const config = vscode.workspace.getConfiguration('herdr-collie');
            const configured = normalizeConfiguredSessionName(config.get('sessionName', 'vscode'), '');
            if (configured) {
                sessions.add(configured);
            }
        }
        if (getSessionNames) {
            const extra = getSessionNames();
            const addIfValid = (raw: unknown) => {
                if (typeof raw !== 'string') return;
                const trimmed = raw.trim();
                if (trimmed && validateSessionName(trimmed) === null) {
                    sessions.add(trimmed);
                }
            };
            if (Array.isArray(extra)) {
                for (const s of extra) {
                    addIfValid(s);
                }
            } else {
                addIfValid(extra);
            }
        }
        return sessions.size > 0 ? Array.from(sessions) : ['vscode'];
    };

    let disposed = false;
    let watcherInstance: fs.FSWatcher | null = null;
    let debounceTimer: NodeJS.Timeout | null = null;
    let lastSyncPromise: Promise<string | undefined> = Promise.resolve(undefined);
    const triggerSync = (): Promise<string | undefined> => {
        if (disposed || !isWorkspaceTrusted(vscode)) {
            return Promise.resolve(undefined);
        }
        lastSyncPromise = syncHerdrConfig(context, getHideSidebarSetting(), getTargetSessions(), vscode);
        return lastSyncPromise;
    };

    // Non-blocking initial sync
    const initialSyncPromise = triggerSync();

    // Watch original config.toml
    const origPath = getOriginalConfigPath();
    const configDir = path.dirname(origPath);

    function handleFileChange() {
        if (disposed) return;
        if (debounceTimer) {
            clearTimeout(debounceTimer);
        }
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void triggerSync();
        }, 200);
    }

    const watcherReady = fs.promises.access(configDir)
        .then(() => {
            if (disposed) return;
            const watcher = fs.watch(configDir, (eventType, filename) => {
                if (!filename || filename === path.basename(origPath)) {
                    handleFileChange();
                }
            });
            watcher.on('error', (err) => {
                console.warn('[herdr-collie] Config directory watcher error:', err);
                if (watcherInstance === watcher) {
                    watcherInstance = null;
                }
                try {
                    watcher.close();
                } catch (e) {}
            });
            watcherInstance = watcher;
        })
        .catch((e: any) => {
            if (e?.code !== 'ENOENT') {
                console.warn('[herdr-collie] Could not watch config directory:', e);
            }
        });

    const ready = Promise.all([initialSyncPromise, watcherReady]).then(([embeddedPath]) => embeddedPath);

    let configChangeSub: { dispose(): void } | null = null;
    if (vscode && vscode.workspace && vscode.workspace.onDidChangeConfiguration) {
        configChangeSub = vscode.workspace.onDidChangeConfiguration((e: any) => {
            if (e.affectsConfiguration('herdr-collie.hideHerdrSidebar') || e.affectsConfiguration('herdr-collie.sessionName')) {
                void triggerSync();
            }
        });
    }

    const disposable: ConfigManagerHandle = {
        ready,
        whenIdle: async () => {
            await lastSyncPromise;
        },
        dispose: () => {
            disposed = true;
            if (watcherInstance) {
                try {
                    watcherInstance.close();
                } catch (e) {}
                watcherInstance = null;
            }
            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
            }
            if (configChangeSub) {
                configChangeSub.dispose();
            }
        }
    };

    context.subscriptions.push(disposable);
    return disposable;
}
