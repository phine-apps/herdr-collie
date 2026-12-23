/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */

export interface FavoriteStorageMemento {
    get<T>(key: string, defaultValue: T): T;
    update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export const WORKSPACE_FAVORITES_STORAGE_KEY = 'herdr-collie.favoriteWorkspaces.v1';

const MAX_SESSIONS = 100;
const MAX_FAVORITES_PER_SESSION = 500;
const MAX_KEY_LENGTH = 256;

export type FavoriteWorkspacesMap = Record<string, string[]>;

function normalizeNonEmptyKey(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_KEY_LENGTH) {
        return null;
    }
    return trimmed;
}

/**
 * Sanitizes untrusted persisted storage data into a valid session -> workspaceId[] map.
 */
export function sanitizeFavoriteWorkspacesMap(raw: unknown): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return result;
    }

    for (const [rawSession, rawIds] of Object.entries(raw as Record<string, unknown>)) {
        const session = normalizeNonEmptyKey(rawSession);
        if (!session || !Array.isArray(rawIds)) {
            continue;
        }

        const existing = result.get(session);
        if (!existing && result.size >= MAX_SESSIONS) {
            continue;
        }

        const idSet = existing ?? new Set<string>();
        for (const rawId of rawIds) {
            if (idSet.size >= MAX_FAVORITES_PER_SESSION) {
                break;
            }
            const wsId = normalizeNonEmptyKey(rawId);
            if (wsId) {
                idSet.add(wsId);
            }
        }

        if (!existing && idSet.size > 0) {
            result.set(session, idSet);
        }
    }

    return result;
}

/**
 * Stably partitions workspace items so favorites appear first while preserving
 * each group's original relative order.
 */
export function partitionWorkspacesByFavorite<T>(
    items: readonly T[],
    isFavorite: (item: T) => boolean
): T[] {
    const favorites: T[] = [];
    const regular: T[] = [];
    for (const item of items) {
        if (isFavorite(item)) {
            favorites.push(item);
        } else {
            regular.push(item);
        }
    }
    return [...favorites, ...regular];
}

/**
 * Session-scoped workspace favorites store backed by VS Code globalState (with in-memory fallback).
 */
export class WorkspaceFavoritesStore {
    private readonly favoritesBySession: Map<string, Set<string>>;
    private pendingWrite: Promise<void> = Promise.resolve();

    constructor(private readonly storage?: FavoriteStorageMemento) {
        let raw: unknown = undefined;
        try {
            raw = storage?.get<unknown>(WORKSPACE_FAVORITES_STORAGE_KEY, {});
        } catch {
            raw = undefined;
        }
        this.favoritesBySession = sanitizeFavoriteWorkspacesMap(raw);
    }

    public isFavorite(sessionName: string, workspaceId: string): boolean {
        const session = normalizeNonEmptyKey(sessionName);
        const wsId = normalizeNonEmptyKey(workspaceId);
        if (!session || !wsId) {
            return false;
        }
        return this.favoritesBySession.get(session)?.has(wsId) ?? false;
    }

    public getFavoriteIds(sessionName: string): ReadonlySet<string> {
        const session = normalizeNonEmptyKey(sessionName);
        if (!session) {
            return new Set<string>();
        }
        const existing = this.favoritesBySession.get(session);
        return existing ? new Set(existing) : new Set<string>();
    }

    public async setFavorite(sessionName: string, workspaceId: string, favorite: boolean): Promise<boolean> {
        const session = normalizeNonEmptyKey(sessionName);
        const wsId = normalizeNonEmptyKey(workspaceId);
        if (!session || !wsId) {
            return false;
        }

        let set = this.favoritesBySession.get(session);
        if (favorite) {
            if (set?.has(wsId)) {
                return false;
            }
            if (!set) {
                if (this.favoritesBySession.size >= MAX_SESSIONS) {
                    return false;
                }
                set = new Set<string>();
                this.favoritesBySession.set(session, set);
            }
            if (set.size >= MAX_FAVORITES_PER_SESSION) {
                return false;
            }
            set.add(wsId);
        } else {
            if (!set || !set.has(wsId)) {
                return false;
            }
            set.delete(wsId);
            if (set.size === 0) {
                this.favoritesBySession.delete(session);
            }
        }

        await this.persist();
        return true;
    }

    public async toggleFavorite(sessionName: string, workspaceId: string): Promise<boolean> {
        const currentState = this.isFavorite(sessionName, workspaceId);
        const nextState = !currentState;
        const changed = await this.setFavorite(sessionName, workspaceId, nextState);
        return changed ? nextState : currentState;
    }

    public async removeWorkspace(sessionName: string, workspaceId: string): Promise<boolean> {
        return await this.setFavorite(sessionName, workspaceId, false);
    }

    public async clearSession(sessionName: string): Promise<boolean> {
        const session = normalizeNonEmptyKey(sessionName);
        if (!session || !this.favoritesBySession.has(session)) {
            return false;
        }
        this.favoritesBySession.delete(session);
        await this.persist();
        return true;
    }

    public toSerializableMap(): FavoriteWorkspacesMap {
        const out: FavoriteWorkspacesMap = {};
        for (const [session, ids] of this.favoritesBySession.entries()) {
            if (ids.size > 0) {
                Object.defineProperty(out, session, {
                    value: Array.from(ids),
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
            }
        }
        return out;
    }

    private persist(): Promise<void> {
        if (!this.storage) {
            return Promise.resolve();
        }
        const writeTask = async () => {
            try {
                await this.storage!.update(WORKSPACE_FAVORITES_STORAGE_KEY, this.toSerializableMap());
            } catch (err) {
                console.error('[herdr-collie] Failed to persist workspace favorites:', err);
            }
        };
        this.pendingWrite = this.pendingWrite.then(writeTask, writeTask);
        return this.pendingWrite;
    }
}
