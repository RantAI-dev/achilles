/**
 * Registry of the OS notifications this page is still showing, per user, so a read elsewhere,
 * a logout, or the page going away can close what it showed (docs/notifications.md "Desktop
 * alerts (web)"). One page signs in one user at a time, but the registry keys by user anyway,
 * so one user's alert is never closed by another user's action.
 */

import {
  defaultCreateChannel,
  TAB_PRESENCE_CHANNEL,
  type BroadcastChannelLike,
} from './tabPresence';

/** An OS notification this page still shows, kept so a read or a logout can close it. */
export interface TrackedOsAlert {
  notification: Notification;
  notificationId: string;
  occurredAt: string;
}

export interface DesktopAlerts {
  /**
   * Records an OS alert for `userId` under its stack key. A newer alert for the same stack
   * replaces the tracked one, because the OS already replaced it under the shared tag.
   */
  track(userId: string, stackKey: string, alert: TrackedOsAlert): void;
  /** Closes and forgets the tracked alerts of `userId` that match. */
  closeWhere(userId: string, shouldClose: (alert: TrackedOsAlert) => boolean): void;
  /** Closes and forgets every alert tracked for `userId`. */
  closeAllFor(userId: string): void;
  /** Closes every alert this page still shows, whatever the user. */
  closeAll(): void;
}

export function createDesktopAlerts(): DesktopAlerts {
  /** One entry per (user, stack key): the OS tag `{recipientId}:{stackKey}` keeps one per stack. */
  const byUser = new Map<string, Map<string, TrackedOsAlert>>();

  function forget(userId: string, stackKey: string, entry: TrackedOsAlert): void {
    // Only drop the entry when it is still this one: a newer alert for the same stack has
    // replaced it in the map already.
    if (byUser.get(userId)?.get(stackKey) === entry) {
      byUser.get(userId)?.delete(stackKey);
    }
  }

  function closeAllFor(userId: string): void {
    const own = byUser.get(userId);
    if (own === undefined) return;
    byUser.delete(userId);
    for (const alert of own.values()) {
      alert.notification.close();
    }
  }

  function closeAll(): void {
    for (const userId of [...byUser.keys()]) {
      closeAllFor(userId);
    }
  }

  return {
    track(userId, stackKey, alert) {
      // A reload or close must leave no OS alert behind. Adding the same listener twice does nothing.
      if (typeof window !== 'undefined') window.addEventListener('pagehide', closeAll);
      let own = byUser.get(userId);
      if (own === undefined) {
        own = new Map();
        byUser.set(userId, own);
      }
      own.set(stackKey, alert);
      // The browser can close an alert on its own (user dismisses it, or onclick closes it);
      // forget it then, so a later read does not close a Notification twice.
      alert.notification.onclose = () => forget(userId, stackKey, alert);
    },
    closeWhere(userId, shouldClose) {
      const own = byUser.get(userId);
      if (own === undefined) return;
      for (const [stackKey, alert] of own) {
        if (!shouldClose(alert)) continue;
        own.delete(stackKey);
        alert.notification.close();
      }
    },
    closeAllFor,
    closeAll,
  };
}

/**
 * The page-level registry. Every OS alert the page shows is tracked here, and the sync, the
 * logout path and `pagehide` all act on this one set.
 */
export const desktopAlerts: DesktopAlerts = createDesktopAlerts();

export interface LogoutBusOptions {
  /** Defaults to a real BroadcastChannel on the tab-presence bus; tests inject a fake bus. */
  createChannel?: (name: string) => BroadcastChannelLike | null;
}

function isLogoutMessage(value: unknown): value is { type: 'logout'; userId: string } {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Record<string, unknown>).type === 'logout' &&
    typeof (value as Record<string, unknown>).userId === 'string'
  );
}

/**
 * Tells the other tabs on the tab-presence bus that `userId` logged out, so they can close
 * that user's OS alerts too. One-off channel: sent and closed.
 */
export function broadcastLogout(userId: string, opts: LogoutBusOptions = {}): void {
  const channel = (opts.createChannel ?? defaultCreateChannel)(TAB_PRESENCE_CHANNEL);
  if (channel === null) return;
  try {
    channel.postMessage({ type: 'logout', userId });
  } catch {
    // A closed or unavailable bus leaves the other tabs deciding alone, as without presence.
  }
  channel.close();
}

/**
 * Listens on the tab-presence bus for a logout of `userId` from another tab. Returns the
 * unsubscribe, which closes the channel.
 */
export function watchLogout(
  userId: string,
  onLogout: (userId: string) => void,
  opts: LogoutBusOptions = {}
): () => void {
  const channel = (opts.createChannel ?? defaultCreateChannel)(TAB_PRESENCE_CHANNEL);
  if (channel === null) return () => {};
  channel.addEventListener('message', (event) => {
    if (isLogoutMessage(event.data) && event.data.userId === userId) {
      onLogout(userId);
    }
  });
  return () => {
    channel.close();
  };
}
