import { useSyncExternalStore } from 'react';

/** A named set of conversations one user filters their list by. */
export interface ChatFolder {
  id: string;
  name: string;
  conversationIds: string[];
}

export const FOLDER_NAME_MAX = 20;

// Kept in this browser, like the rail's arrangement: the server has no per-user folders yet.
const storageKey = (userId: string) => `achilles.chat.folders.v1.${userId}`;
const NONE: ChatFolder[] = [];

const listeners = new Set<() => void>();
const memory = new Map<string, ChatFolder[]>();
const snapshots = new Map<string, { raw: string | null; folders: ChatFolder[] }>();

const isFolder = (value: unknown): value is ChatFolder => {
  if (typeof value !== 'object' || value === null) return false;
  const f = value as Partial<ChatFolder>;
  return (
    typeof f.id === 'string' &&
    typeof f.name === 'string' &&
    Array.isArray(f.conversationIds) &&
    f.conversationIds.every((id) => typeof id === 'string')
  );
};

function parse(raw: string | null): ChatFolder[] {
  if (!raw) return NONE;
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter(isFolder) : NONE;
  } catch {
    return NONE;
  }
}

export function readFolders(userId: string): ChatFolder[] {
  const held = memory.get(userId);
  if (held) return held;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storageKey(userId));
  } catch {
    return NONE;
  }
  const last = snapshots.get(userId);
  if (last && last.raw === raw) return last.folders;
  const folders = parse(raw);
  snapshots.set(userId, { raw, folders });
  return folders;
}

function writeFolders(userId: string, folders: ChatFolder[]): void {
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(folders));
    memory.delete(userId);
  } catch {
    // Private windows can refuse storage; the folders then last for this session only.
    memory.set(userId, folders);
  }
  listeners.forEach((l) => l());
}

/** Adds the folder, or replaces the one with its id in place. `at` puts a removed folder back. */
export function saveFolder(userId: string, folder: ChatFolder, at?: number): void {
  const folders = readFolders(userId);
  if (folders.some((f) => f.id === folder.id)) {
    writeFolders(userId, folders.map((f) => (f.id === folder.id ? folder : f)));
    return;
  }
  const next = [...folders];
  next.splice(at ?? next.length, 0, folder);
  writeFolders(userId, next);
}

/** Removes a folder and returns where it was, or -1; its conversations are untouched. */
export function removeFolder(userId: string, folderId: string): number {
  const folders = readFolders(userId);
  const index = folders.findIndex((f) => f.id === folderId);
  if (index >= 0) writeFolders(userId, folders.filter((f) => f.id !== folderId));
  return index;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
};

export function useChatFolders(userId: string): ChatFolder[] {
  return useSyncExternalStore(subscribe, () => readFolders(userId));
}
