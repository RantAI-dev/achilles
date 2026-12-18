import { afterEach, describe, expect, it } from 'bun:test';
import {
  PERSISTENCE_SCHEMA_VERSION,
  PERSISTENCE_STORAGE_KEY,
  loadPersistedWorkspace,
} from '../persistence';

const store = new Map<string, string>();

function installStorage() {
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  };
}

function snapshot(extra: Record<string, unknown>) {
  return {
    organization: { id: 'org-1' },
    users: [{ id: 'u-1' }],
    teams: [],
    tasks: [],
    defaultUserId: 'u-1',
    ...extra,
  };
}

function persist(extra: Record<string, unknown>) {
  store.set(
    PERSISTENCE_STORAGE_KEY,
    JSON.stringify({
      version: PERSISTENCE_SCHEMA_VERSION,
      savedAt: '2026-12-18T00:00:00.000Z',
      snapshot: snapshot(extra),
      preferences: { currentUserId: 'u-1' },
    })
  );
}

afterEach(() => {
  store.clear();
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('loadPersistedWorkspace', () => {
  it('loads a stored snapshot that still carries assets and spaces', () => {
    installStorage();
    persist({ assets: [{ id: 'a-1' }], spaces: [{ id: 's-1' }] });
    const loaded = loadPersistedWorkspace();
    expect(loaded?.snapshot.defaultUserId).toBe('u-1');
    expect(loaded?.snapshot.users).toHaveLength(1);
  });

  it('loads a stored snapshot without assets or spaces', () => {
    installStorage();
    persist({});
    const loaded = loadPersistedWorkspace();
    expect(loaded?.snapshot.defaultUserId).toBe('u-1');
    expect(loaded?.snapshot.users).toHaveLength(1);
  });
});
