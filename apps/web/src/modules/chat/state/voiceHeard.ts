import { useSyncExternalStore } from 'react';

// Kept in this browser, like the chat folders: the server does not record who listened.
const storageKey = (userId: string) => `achilles.chat.voice-heard.v1.${userId}`;
const KEEP = 500;
/** Older voice messages count as heard, so a new browser does not light up the whole history. */
const FRESH_MS = 14 * 24 * 60 * 60 * 1000;

const listeners = new Set<() => void>();
const cache = new Map<string, readonly string[]>();

function readHeard(userId: string): readonly string[] {
  const held = cache.get(userId);
  if (held) return held;
  let ids: string[] = [];
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey(userId)) ?? '[]');
    if (Array.isArray(value)) ids = value.filter((id): id is string => typeof id === 'string');
  } catch {
    // Unreadable or refused storage starts empty.
  }
  cache.set(userId, ids);
  return ids;
}

export function markVoiceHeard(userId: string, blobId: string): void {
  const heard = readHeard(userId);
  if (heard.includes(blobId)) return;
  const next = [...heard, blobId].slice(-KEEP);
  cache.set(userId, next);
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(next));
  } catch {
    // Private windows can refuse storage; the mark then lasts for this session only.
  }
  listeners.forEach((l) => l());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function useVoiceHeard(userId: string, blobId: string, sentAt: string): boolean {
  const heard = useSyncExternalStore(subscribe, () => readHeard(userId), () => readHeard(userId));
  return heard.includes(blobId) || Date.now() - Date.parse(sentAt) > FRESH_MS;
}
