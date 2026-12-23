/*
 * Copyright (c) 2026 Herdr Collie Authors
 * Licensed under the MIT License.
 */
import { expect } from 'chai';
import {
    FavoriteStorageMemento,
    WORKSPACE_FAVORITES_STORAGE_KEY,
    WorkspaceFavoritesStore,
    partitionWorkspacesByFavorite,
    sanitizeFavoriteWorkspacesMap
} from '../../workspaceFavorites';

function createMemoryMemento(initial?: Record<string, unknown>): FavoriteStorageMemento & {
    data: Map<string, unknown>;
    updateCalls: number;
} {
    const data = new Map<string, unknown>(Object.entries(initial || {}));
    const memento = {
        data,
        updateCalls: 0,
        get<T>(key: string, defaultValue: T): T {
            return data.has(key) ? (data.get(key) as T) : defaultValue;
        },
        async update(key: string, value: unknown): Promise<void> {
            memento.updateCalls++;
            data.set(key, value);
        }
    };
    return memento;
}

describe('WorkspaceFavoritesStore & partitionWorkspacesByFavorite', () => {
    it('stably partitions favorites before non-favorites while preserving original order in each group', () => {
        const items = [
            { id: 'w1', label: 'alpha' },
            { id: 'w2', label: 'beta' },
            { id: 'w3', label: 'gamma' },
            { id: 'w4', label: 'delta' }
        ];
        const favs = new Set(['w4', 'w2']);
        const sorted = partitionWorkspacesByFavorite(items, item => favs.has(item.id));

        expect(sorted.map(i => i.id)).to.deep.equal(['w2', 'w4', 'w1', 'w3']);
        // Must not mutate input
        expect(items.map(i => i.id)).to.deep.equal(['w1', 'w2', 'w3', 'w4']);
    });

    it('isolates favorites per session and persists updates to memento', async () => {
        const memento = createMemoryMemento();
        const store = new WorkspaceFavoritesStore(memento);

        expect(store.isFavorite('vscode', 'w1')).to.be.false;
        expect(await store.setFavorite('vscode', 'w1', true)).to.be.true;
        expect(await store.setFavorite('vscode', 'w1', true)).to.be.false; // idempotent
        expect(store.isFavorite('vscode', 'w1')).to.be.true;
        expect(store.isFavorite('default', 'w1')).to.be.false;

        expect(await store.toggleFavorite('default', 'w1')).to.be.true;
        expect(store.isFavorite('default', 'w1')).to.be.true;

        // Reload from memento to verify persistence
        const reloaded = new WorkspaceFavoritesStore(memento);
        expect(reloaded.isFavorite('vscode', 'w1')).to.be.true;
        expect(reloaded.isFavorite('default', 'w1')).to.be.true;
        expect(Array.from(reloaded.getFavoriteIds('vscode'))).to.deep.equal(['w1']);
    });

    it('removes individual workspaces and clears sessions cleanly', async () => {
        const memento = createMemoryMemento({
            [WORKSPACE_FAVORITES_STORAGE_KEY]: {
                vscode: ['w1', 'w2'],
                work: ['w9']
            }
        });
        const store = new WorkspaceFavoritesStore(memento);

        expect(await store.removeWorkspace('vscode', 'w1')).to.be.true;
        expect(store.isFavorite('vscode', 'w1')).to.be.false;
        expect(store.isFavorite('vscode', 'w2')).to.be.true;
        expect(await store.removeWorkspace('vscode', 'w1')).to.be.false;

        expect(await store.clearSession('work')).to.be.true;
        expect(store.isFavorite('work', 'w9')).to.be.false;
        expect(await store.clearSession('work')).to.be.false;

        const saved = memento.data.get(WORKSPACE_FAVORITES_STORAGE_KEY) as Record<string, string[]>;
        expect(saved).to.deep.equal({ vscode: ['w2'] });
    });

    it('sanitizes corrupted or adversarial persisted data safely', () => {
        expect(sanitizeFavoriteWorkspacesMap(null).size).to.equal(0);
        expect(sanitizeFavoriteWorkspacesMap(['bad']).size).to.equal(0);
        expect(sanitizeFavoriteWorkspacesMap('invalid').size).to.equal(0);

        const sanitized = sanitizeFavoriteWorkspacesMap({
            '': ['w1'],
            '   ': ['w2'],
            vscode: ['w1', '', '   ', 123, null, 'w1', 'w2'],
            broken: 'not-an-array',
            empty: []
        });

        expect(Array.from(sanitized.keys())).to.deep.equal(['vscode']);
        expect(Array.from(sanitized.get('vscode') || [])).to.deep.equal(['w1', 'w2']);
    });

    it('works without storage (in-memory fallback) and survives storage errors', async () => {
        const memOnly = new WorkspaceFavoritesStore();
        expect(await memOnly.toggleFavorite('vscode', 'w1')).to.be.true;
        expect(memOnly.isFavorite('vscode', 'w1')).to.be.true;
        expect(await memOnly.toggleFavorite('vscode', 'w1')).to.be.false;

        const failingStorage: FavoriteStorageMemento = {
            get: () => { throw new Error('corrupted read'); },
            update: async () => { throw new Error('disk full'); }
        };
        const resilient = new WorkspaceFavoritesStore(failingStorage);
        expect(await resilient.setFavorite('vscode', 'w5', true)).to.be.true;
        expect(resilient.isFavorite('vscode', 'w5')).to.be.true;
    });

    it('ignores blank or overly long session/workspace keys', async () => {
        const store = new WorkspaceFavoritesStore();
        expect(await store.setFavorite('', 'w1', true)).to.be.false;
        expect(await store.setFavorite('vscode', '   ', true)).to.be.false;
        expect(await store.setFavorite('vscode', 'a'.repeat(300), true)).to.be.false;
        expect(store.getFavoriteIds('').size).to.equal(0);
    });
});
