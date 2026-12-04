/**
 * Elects one tab per user to create OS notifications. Every background tab receives the same
 * live frame, so without an election each background tab would show its own alert, and with
 * `renotify` each one would sound.
 *
 * With `navigator.locks`, the tab holds the lock named for the user while it is in the
 * background (not visible and focused) and releases it when the user comes back. Holding a
 * lock is the only way to alert. Without locks, the lowest tab id among the live background
 * tabs of the same user alerts.
 */
import { defaultLocalState, type TabLocalState, type TabPresenceState } from './tabPresence';

export const OS_ALERT_LOCK_PREFIX = 'achilles-notify-os';

/** The subset of `navigator.locks` this module uses. */
export interface LockManagerLike {
  request(
    name: string,
    options: { signal?: AbortSignal },
    callback: () => Promise<void>
  ): Promise<unknown>;
}

export interface OsAlertLeaderOptions {
  tabId: string;
  getLocal?: () => TabLocalState;
  /** Live sibling tabs of the same user; used only by the fallback. */
  siblings?: () => TabPresenceState[];
  /** Defaults to `navigator.locks`; null forces the fallback. */
  locks?: LockManagerLike | null;
}

export interface OsAlertLeader {
  /** Names the user whose lock this tab competes for. Call once, on the first notification. */
  claim(userId: string): void;
  /** True when this tab should create the OS notification for `userId` right now. */
  isLeader(userId: string): boolean;
  stop(): void;
}

function defaultLocks(): LockManagerLike | null {
  if (typeof navigator === 'undefined') return null;
  const locks = (navigator as { locks?: LockManagerLike }).locks;
  return locks ?? null;
}

export function createOsAlertLeader(options: OsAlertLeaderOptions): OsAlertLeader {
  const getLocal = options.getLocal ?? defaultLocalState;
  const locks = options.locks === undefined ? defaultLocks() : options.locks;
  let claimedUser: string | null = null;
  let holding = false;
  let pending: AbortController | null = null;
  let release: (() => void) | null = null;
  let stopped = false;

  const inBackground = (): boolean => {
    const local = getLocal();
    return !(local.visible && local.focused);
  };

  function startRequest(lockManager: LockManagerLike): void {
    const controller = new AbortController();
    pending = controller;
    lockManager
      .request(
        `${OS_ALERT_LOCK_PREFIX}:${claimedUser}`,
        { signal: controller.signal },
        () =>
          new Promise<void>((resolve) => {
            if (pending !== controller) {
              // Dropped before the grant arrived: give the lock straight back.
              resolve();
              return;
            }
            holding = true;
            release = resolve;
          })
      )
      .catch(() => {
        // Aborted while waiting for the grant: this tab simply does not hold the lock.
      });
  }

  function dropLock(): void {
    const letGo = release;
    const cancel = pending;
    release = null;
    pending = null;
    holding = false;
    cancel?.abort();
    letGo?.();
  }

  function syncLock(): void {
    if (stopped || locks === null || claimedUser === null) return;
    if (inBackground()) {
      if (pending === null) startRequest(locks);
    } else if (pending !== null) {
      dropLock();
    }
  }

  const onFocusChange = () => syncLock();
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onFocusChange);
    window.addEventListener('blur', onFocusChange);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onFocusChange);
  }

  return {
    claim(userId) {
      if (stopped || claimedUser !== null) return;
      claimedUser = userId;
      syncLock();
    },

    isLeader(userId) {
      if (stopped) return false;
      if (locks !== null) {
        syncLock();
        return holding && claimedUser === userId && inBackground();
      }
      if (!inBackground()) return false;
      const lowerBackgroundPeer = (options.siblings?.() ?? []).some(
        (peer) =>
          peer.userId === userId &&
          !(peer.visible && peer.focused) &&
          peer.tabId < options.tabId
      );
      return !lowerBackgroundPeer;
    },

    stop() {
      if (stopped) return;
      stopped = true;
      dropLock();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocusChange);
        window.removeEventListener('blur', onFocusChange);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onFocusChange);
      }
    },
  };
}
