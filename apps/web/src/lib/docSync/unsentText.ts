// Unsent text kept in the tab. It must not load yjs, also not through another file.
// Each page writes its own entries, so what an earlier page of the tab left stays until discarded.
import { randomUuid } from '../randomUuid';
import type { UnsentText, UnsentTextStore } from './types';

const KEY_PREFIX = 'achilles.docSync.unsent:';
/** One for each page load, so every store of this page writes under the same name. */
const THIS_PAGE = randomUuid();

function entryKey(userId: string, assetId: string, pageId: string): string {
  return `${KEY_PREFIX}${[userId, assetId, pageId].map(encodeURIComponent).join(':')}`;
}

/** A listed entry carries no key, so it is found again by what it holds. */
const sameEntry = (a: UnsentText, b: UnsentText): boolean =>
  a.userId === b.userId &&
  a.assetId === b.assetId &&
  a.title === b.title &&
  a.savedAt === b.savedAt &&
  JSON.stringify(a.blocks) === JSON.stringify(b.blocks);

function isValidEntry(value: unknown): value is UnsentText {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.userId === 'string' &&
    typeof entry.assetId === 'string' &&
    typeof entry.title === 'string' &&
    Array.isArray(entry.blocks) &&
    typeof entry.savedAt === 'number' &&
    Number.isFinite(entry.savedAt)
  );
}

function collectKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key !== null && key.startsWith(KEY_PREFIX)) keys.push(key);
  }
  return keys;
}

/** The stored entries with their keys. A value that does not parse is deleted. */
function readEntries(storage: Storage | null): { key: string; entry: UnsentText }[] {
  if (storage === null) return [];
  const out: { key: string; entry: UnsentText }[] = [];
  let keys: string[];
  try {
    keys = collectKeys(storage);
  } catch {
    return [];
  }
  for (const key of keys) {
    try {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      if (isValidEntry(parsed)) out.push({ key, entry: parsed });
      else storage.removeItem(key);
    } catch {
      // Skip unreadable entry.
    }
  }
  return out;
}

/** The storage of this tab, or null where the browser blocks it. */
export function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

/** The entries of one person that an earlier page of the tab left, not what this page is still saving. */
export function earlierPageText(storage: Storage | null, userId: string, pageId: string = THIS_PAGE): UnsentText[] {
  return readEntries(storage)
    .filter(({ key, entry }) => entry.userId === userId && key !== entryKey(userId, entry.assetId, pageId))
    .map((stored) => stored.entry);
}

export function createUnsentTextStore(storage: Storage | null, pageId: string = THIS_PAGE): UnsentTextStore {
  function removeKey(key: string): void {
    try {
      storage?.removeItem(key);
    } catch {
      // Blocked storage.
    }
  }

  return {
    save(entry: UnsentText): boolean {
      if (storage === null) return false;
      try {
        storage.setItem(entryKey(entry.userId, entry.assetId, pageId), JSON.stringify(entry));
        return true;
      } catch {
        return false;
      }
    },

    remove(userId: string, assetId: string): void {
      removeKey(entryKey(userId, assetId, pageId));
    },

    discard(entry: UnsentText): void {
      // One only: an equal entry is what another page left, and still to be read.
      const found = readEntries(storage).find((stored) => sameEntry(stored.entry, entry));
      if (found) removeKey(found.key);
    },

    list(userId: string): UnsentText[] {
      return readEntries(storage)
        .map((stored) => stored.entry)
        .filter((entry) => entry.userId === userId);
    },

    removeOthers(userId: string): void {
      for (const stored of readEntries(storage)) {
        if (stored.entry.userId !== userId) removeKey(stored.key);
      }
    },
  };
}
