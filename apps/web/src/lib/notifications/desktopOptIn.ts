/**
 * Per-user desktop notification choices. Browser permission is per origin, but the choice to
 * receive OS alerts belongs to the signed-in user, so it is stored under the user id.
 */

import { useSyncExternalStore } from 'react';

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    // Storage can be unavailable (private mode); the choice then reads as not made.
    return false;
  }
}

const optInListeners = new Set<() => void>();

function writeFlag(key: string, on: boolean): void {
  try {
    if (on) {
      window.localStorage.setItem(key, '1');
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Losing the choice is acceptable: the user is asked again.
  }
  // Written or lost, the cached views re-read the flag; readers subscribe through the hooks.
  for (const listener of [...optInListeners]) {
    listener();
  }
}

/** Notifies subscribers when any per-user flag on this origin changes. */
export function subscribeDesktopOptIn(listener: () => void): () => void {
  optInListeners.add(listener);
  return () => {
    optInListeners.delete(listener);
  };
}

/** True while this user dismissed the prompt with "Not now". */
export function isDesktopDeclined(userId: string): boolean {
  return readFlag(`achilles.desktopNotify.declined.${userId}`);
}

export function setDesktopDeclined(userId: string): void {
  writeFlag(`achilles.desktopNotify.declined.${userId}`, true);
}

/** Clears an earlier "Not now", so the banner offers the prompt for this user again. */
export function clearDesktopDeclined(userId: string): void {
  writeFlag(`achilles.desktopNotify.declined.${userId}`, false);
}

/** True when this user opted in to OS alerts. Browser permission is checked separately. */
export function isDesktopNotifyEnabled(userId: string): boolean {
  return readFlag(`achilles.desktopNotify.enabled.${userId}`);
}

export function setDesktopNotifyEnabled(userId: string, enabled: boolean): void {
  writeFlag(`achilles.desktopNotify.enabled.${userId}`, enabled);
}

/** Live reads of this user's flags, so one row's change shows in the other without a remount. */
export function useDesktopNotifyEnabled(userId: string): boolean {
  return useSyncExternalStore(subscribeDesktopOptIn, () => isDesktopNotifyEnabled(userId));
}

export function useDesktopDeclined(userId: string): boolean {
  return useSyncExternalStore(subscribeDesktopOptIn, () => isDesktopDeclined(userId));
}
