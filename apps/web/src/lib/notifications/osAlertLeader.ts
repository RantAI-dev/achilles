/**
 * Elects one tab per user to create OS notifications. Every background tab receives the same
 * live frame, so without an election each background tab would show its own alert, and with
 * `renotify` each one would sound.
 *
 * With `navigator.locks`, a background tab asks for the lock named for the user with
 * `ifAvailable`, so the browser answers at once: granted, or held by another tab. A tab that is
 * refused queues a normal request for the same lock. The browser grants it the moment the holder
 * releases the lock, so the alert hands over with no gap and no retry. A granted tab holds the
 * lock while it is in the background and releases it when the user comes back, when the page is
 * frozen (bfcache), or on stop. Without locks, the lowest background tab id among the recently
 * heard peers of the same user alerts.
 */
import {
  defaultLocalState,
  TAB_PRESENCE_STALE_MS,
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
}

export interface OsAlertLeader {
  /** Names the user whose lock this tab competes for. Call once, at start. */
  claim(userId: string): void;
  /** Whether this tab should create the OS notification for `userId` for the current alert. */
  role(userId: string): AlertRole;
  stop(): void;
}

/**
 * `idle`: no lock and no request. `requesting`: the immediate request is in flight.
 * `other`: another tab holds the lock and a queued request waits for it. `holding`: this tab
 * holds the lock.
 */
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
  let claimedUser: string | null = null;
  let state: LockState = 'idle';
  let release: (() => void) | null = null;
  /** The live request (immediate or queued). Aborting it cancels that request. */
  let pending: AbortController | null = null;
  let paused = false;
  let disposed = false;

  const inBackground = (): boolean => {
    const local = getLocal();
    return !(local.visible && local.focused);
  };

  const lockName = (): string => `${OS_ALERT_LOCK_PREFIX}:${claimedUser}`;

  function takeLock(): Promise<void> | undefined {
    if (disposed || paused || !inBackground()) {
      // The tab came back or froze while the request was waiting: give the lock straight back.
      state = 'idle';
      return undefined;
    }
    state = 'holding';
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  }

  /**
   * Sends the request for `attempt`. The immediate form answers at once; when another tab holds
   * the lock it queues a normal request, which the browser grants on release.
   */
  function requestLock(lockManager: LockManagerLike, attempt: AbortController, immediate: boolean): void {
    const options = immediate
      ? { ifAvailable: true, signal: attempt.signal }
      : { signal: attempt.signal };
    lockManager
      .request(lockName(), options, (lock) => {
        if (pending !== attempt) return undefined; // cancelled while the request was in flight
        if (lock === null) {
          if (disposed || paused || !inBackground()) {
            pending = null;
            state = 'idle';
            return undefined;
          }
          // Another tab holds the lock: that tab alerts for this user. Wait in line for it.
          state = 'other';
          requestLock(lockManager, attempt, false);
          return undefined;
        }
        pending = null;
        return takeLock();
      })
      .catch(() => {
        // A failed request must not block later ones: the next alert asks again. An abort is
        // a cancel, which already cleared `pending`.
        if (pending === attempt) {
          pending = null;
          state = 'idle';
        }
      });
  }

  function startRequest(lockManager: LockManagerLike): void {
    const attempt = new AbortController();
    pending = attempt;
    state = 'requesting';
    requestLock(lockManager, attempt, true);
  }

  /** Gives up the lock or the request in flight. A queued request leaves the queue. */
  function dropLock(): void {
    const cancelled = pending;
    pending = null;
    cancelled?.abort();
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
      startRequest(locks);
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
      // A stopped leader cannot tell whether another tab took over, so the alert becomes a toast.
      if (disposed) return 'pending';
      if (claimedUser !== userId || !inBackground()) return 'other';
      if (locks === null) {
        const lowerRecentPeer = (options.siblings?.() ?? []).some(
          (peer) =>
            peer.userId === userId &&
            !(peer.visible && peer.focused) &&
            peer.tabId < options.tabId &&
            peer.receivedAt >= now() - TAB_PRESENCE_STALE_MS
        );
        return lowerRecentPeer ? 'other' : 'leader';
      }
      switch (state) {
        case 'holding':
          return 'leader';
        case 'requesting':
          return 'pending';
        case 'other':
          return 'other';
        case 'idle':
          if (!paused) startRequest(locks);
          return 'pending';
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
