/**
 * Elects one tab per user to create OS notifications. Every background tab receives the same
 * live frame, so without an election each background tab would show its own alert, and with
 * `renotify` each one would sound.
 *
 * With `navigator.locks`, a background tab asks for the lock named for the user with
 * `ifAvailable`, so the browser answers at once: granted, or held by another tab. A granted tab
 * holds the lock while it is in the background and releases it when the user comes back, when
 * the page is frozen (bfcache), or on stop. A tab another tab holds retries every `retryMs`.
 * Without locks, the lowest background tab id among the recently heard peers of the same user
 * alerts.
 */
import {
  defaultLocalState,
  TAB_PRESENCE_HEARTBEAT_MS,
  type TabLocalState,
  type TabPresenceState,
} from './tabPresence';

export const OS_ALERT_LOCK_PREFIX = 'achilles-notify-os';

/** What this tab should do with one alert. `pending` means the answer is not known yet. */
export type AlertRole = 'leader' | 'pending' | 'other';

/** The subset of `navigator.locks` this module uses. */
export interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void> | void
  ): Promise<unknown>;
}

export interface OsAlertLeaderOptions {
  tabId: string;
  getLocal?: () => TabLocalState;
  /** Live sibling tabs of the same user; used only by the fallback. */
  siblings?: () => TabPresenceState[];
  /** Defaults to `navigator.locks`; null forces the fallback. */
  locks?: LockManagerLike | null;
  now?: () => number;
  /** How long a tab waits before it asks for a lock another tab held. */
  retryMs?: number;
}

export interface OsAlertLeader {
  /** Names the user whose lock this tab competes for. Call once, at start. */
  claim(userId: string): void;
  /** Whether this tab should create the OS notification for `userId` for the current alert. */
  role(userId: string): AlertRole;
  stop(): void;
}

type LockState = 'idle' | 'requesting' | 'holding' | 'other';

function defaultLocks(): LockManagerLike | null {
  if (typeof navigator === 'undefined') return null;
  const locks = (navigator as { locks?: LockManagerLike }).locks;
  return locks ?? null;
}

export function createOsAlertLeader(options: OsAlertLeaderOptions): OsAlertLeader {
  const getLocal = options.getLocal ?? defaultLocalState;
  const locks = options.locks === undefined ? defaultLocks() : options.locks;
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? TAB_PRESENCE_HEARTBEAT_MS;
  let claimedUser: string | null = null;
  let state: LockState = 'idle';
  let otherSince = 0;
  let release: (() => void) | null = null;
  let paused = false;
  let disposed = false;

  const inBackground = (): boolean => {
    const local = getLocal();
    return !(local.visible && local.focused);
  };

  function request(lockManager: LockManagerLike): void {
    state = 'requesting';
    lockManager
      .request(`${OS_ALERT_LOCK_PREFIX}:${claimedUser}`, { ifAvailable: true }, (lock) => {
        if (lock === null) {
          // Another tab holds the lock: that tab alerts for this user.
          if (state === 'requesting') {
            state = 'other';
            otherSince = now();
          }
          return undefined;
        }
        if (disposed || paused || !inBackground()) {
          // The tab came back or froze while the request was in flight: give the lock back.
          if (state === 'requesting') state = 'idle';
          return undefined;
        }
        state = 'holding';
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      })
      .catch(() => {
        // A failed request must not block later ones: the next alert asks again.
        if (state === 'requesting') state = 'idle';
      });
  }

  function dropLock(): void {
    const letGo = release;
    release = null;
    state = 'idle';
    letGo?.();
  }

  /** Brings the lock in line with the tab's visibility: held in the background, not otherwise. */
  function sync(): void {
    if (disposed || paused || locks === null || claimedUser === null) return;
    if (!inBackground()) {
      dropLock();
    } else if (state === 'idle') {
      request(locks);
    }
  }

  const onWindowEvent = () => sync();
  const onPageHide = () => {
    paused = true;
    dropLock();
  };
  const onPageShow = () => {
    paused = false;
    sync();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onWindowEvent);
    window.addEventListener('blur', onWindowEvent);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onWindowEvent);
  }

  return {
    claim(userId) {
      if (disposed || claimedUser !== null) return;
      claimedUser = userId;
      sync();
    },

    role(userId) {
      if (disposed || claimedUser !== userId || !inBackground()) return 'other';
      if (locks === null) {
        const lowerRecentPeer = (options.siblings?.() ?? []).some(
          (peer) =>
            peer.userId === userId &&
            !(peer.visible && peer.focused) &&
            peer.tabId < options.tabId &&
            peer.receivedAt >= now() - retryMs
        );
        return lowerRecentPeer ? 'other' : 'leader';
      }
      switch (state) {
        case 'holding':
          return 'leader';
        case 'requesting':
          return 'pending';
        case 'idle':
          if (!paused) request(locks);
          return 'pending';
        case 'other':
          if (now() - otherSince >= retryMs && !paused) {
            request(locks);
            return 'pending';
          }
          return 'other';
      }
    },

    stop() {
      if (disposed) return;
      dropLock();
      disposed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWindowEvent);
        window.removeEventListener('blur', onWindowEvent);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onWindowEvent);
      }
    },
  };
}
