/**
 * One shared view of the desktop notifications state: the browser permission, this user's opt-in
 * and decline flags, and which control they imply. The banner, the setting row and the panel all
 * render from it, so the panel shows exactly one desktop notifications control at a time and no
 * row lags behind a permission the banner just requested.
 */

import { useSyncExternalStore } from 'react';
import {
  clearDesktopDeclined,
  setDesktopNotifyEnabled,
  useDesktopDeclined,
  useDesktopNotifyEnabled,
} from './desktopOptIn';

export type DesktopPermissionState = 'unsupported' | 'default' | 'granted' | 'denied';

/** The browser permission for this origin, or `unsupported` without a Notification API. */
export function readDesktopPermission(): DesktopPermissionState {
  if (typeof Notification === 'undefined') return 'unsupported';
  return (Notification.permission as DesktopPermissionState) || 'default';
}

const permissionListeners = new Set<() => void>();

/** Notifies subscribers after any requestPermission settles, so every row re-reads it at once. */
export function notifyDesktopPermissionChanged(): void {
  for (const listener of [...permissionListeners]) {
    listener();
  }
}

function subscribeDesktopPermission(listener: () => void): () => void {
  permissionListeners.add(listener);
  return () => {
    permissionListeners.delete(listener);
  };
}

export interface DesktopNotifyState {
  permission: DesktopPermissionState;
  /** This user opted in to OS alerts. Browser permission is checked separately. */
  enabled: boolean;
  /** This user dismissed the prompt with "Not now" (or turned alerts off again). */
  declined: boolean;
  /** True only for the first-time prompt: the API exists, the browser is not blocking, and this user has made no choice yet. */
  showBanner: boolean;
}

/** The single source the banner, the setting row and the panel render from. */
export function useDesktopNotifyState(userId: string): DesktopNotifyState {
  const permission = useSyncExternalStore(subscribeDesktopPermission, readDesktopPermission);
  const enabled = useDesktopNotifyEnabled(userId);
  const declined = useDesktopDeclined(userId);
  const showBanner =
    permission !== 'unsupported' && permission !== 'denied' && !enabled && !declined;
  return { permission, enabled, declined, showBanner };
}

/**
 * Asks the browser for notification permission inside the user gesture that calls it, then opts
 * this user in when the browser grants and clears an earlier "Not now". Settling notifies every
 * subscriber, so the banner and the setting row swap together without a remount.
 */
export function requestDesktopPermission(userId: string): void {
  if (readDesktopPermission() === 'granted') {
    setDesktopNotifyEnabled(userId, true);
    clearDesktopDeclined(userId);
    return;
  }
  if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') {
    return;
  }
  const finish = () => {
    notifyDesktopPermissionChanged();
    if (readDesktopPermission() === 'granted') {
      setDesktopNotifyEnabled(userId, true);
      clearDesktopDeclined(userId);
    }
  };
  try {
    // Promise.resolve also covers a requestPermission that returns a non-promise.
    Promise.resolve(Notification.requestPermission()).then(finish).catch(finish);
  } catch {
    finish();
  }
}
