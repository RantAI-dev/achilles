/**
 * Per-user desktop notification choices. Browser permission is per origin, but the choice to
 * receive OS alerts belongs to the signed-in user, so it is stored under the user id.
 */

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    // Storage can be unavailable (private mode); the choice then reads as not made.
    return false;
  }
}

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
}

export function isDesktopDeclined(userId: string): boolean {
  return readFlag(`achilles.desktopNotify.declined.${userId}`);
}

export function setDesktopDeclined(userId: string): void {
  writeFlag(`achilles.desktopNotify.declined.${userId}`, true);
}

/** True when this user opted in to OS alerts. Browser permission is checked separately. */
export function isDesktopNotifyEnabled(userId: string): boolean {
  return readFlag(`achilles.desktopNotify.enabled.${userId}`);
}

export function setDesktopNotifyEnabled(userId: string, enabled: boolean): void {
  writeFlag(`achilles.desktopNotify.enabled.${userId}`, enabled);
}
