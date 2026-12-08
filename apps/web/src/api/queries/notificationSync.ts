import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import type { ActorView } from '../../components/notifications/types';
import { desktopAlerts, watchLogout } from '../../lib/notifications/desktopAlerts';
import { notifyIncoming } from '../../lib/notifications/incomingNotify';
import { notificationStackKey } from '../../lib/notifications/notificationKeys';
import { shouldToastNotification } from '../../lib/notifications/targetNav';
import { createOsAlertLeader, type OsAlertLeader } from '../../lib/notifications/osAlertLeader';
import { createTabPresence, type TabPresence } from '../../lib/notifications/tabPresence';
import { parseNotificationWsFrame } from '../../lib/notifications/wsFrame';
import type {
  NotificationPageResponse,
  NotificationResponse,
  UnreadCountResponse,
} from '../clients/notifications';
import type { WsTransport } from '../ws';
import { calKeys } from './calendarKeys';
import { notificationKeys } from './notificationKeys';

export type NotificationPagesData = InfiniteData<NotificationPageResponse, string | null>;

/**
 * Presents one incoming notification: an OS notification when this tab is in the background and
 * the user opted in, an in-app toast otherwise. Returns the OS notification when one was shown.
 */
export type IncomingNotifier = (
  n: NotificationResponse,
  actor: ActorView | null,
  onOpen: () => void
) => Notification | null;

export interface NotificationSyncDeps {
  ws: WsTransport;
  queryClient: QueryClient;
  epoch: number;
  /** The signed-in user. Frames for anyone else are ignored, and OS alerts are scoped to this id. */
  userId: string;
  getActiveConversationId: () => string | null;
  resolveActor: (actorId: string) => ActorView | null;
  onOpenNotification: (n: NotificationResponse) => void;
  /** Defaults to `notifyIncoming`; tests inject a spy. */
  notify?: IncomingNotifier;
  resolveConversationLabel?: (conversationId: string) => string | null;
}

export interface NotificationSync {
  start(): void;
  stop(): void;
}

export function compareNotificationsDesc(
  a: Pick<NotificationResponse, 'occurredAt' | 'id'>,
  b: Pick<NotificationResponse, 'occurredAt' | 'id'>
): number {
  const aMs = Date.parse(a.occurredAt);
  const bMs = Date.parse(b.occurredAt);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  if (a.occurredAt !== b.occurredAt) {
    return b.occurredAt > a.occurredAt ? 1 : -1;
  }
  if (a.id === b.id) return 0;
  return b.id > a.id ? 1 : -1;
}

export function upsertNotificationInPages(
  prev: NotificationPagesData | undefined,
  notification: NotificationResponse,
  unreadOnly: boolean
): NotificationPagesData | undefined {
  if (!prev || prev.pages.length === 0) return prev;

  const cleanedPages = prev.pages.map((page) => ({
    ...page,
    data: page.data.filter((item) => item.id !== notification.id),
  }));

  if (unreadOnly && notification.isRead) {
    return { ...prev, pages: cleanedPages };
  }

  let targetIdx = cleanedPages.length - 1;
  for (let i = 0; i < cleanedPages.length; i += 1) {
    const items = cleanedPages[i].data;
    if (items.length === 0 || i === cleanedPages.length - 1) {
      targetIdx = i;
      break;
    }
    const tail = items[items.length - 1];
    if (compareNotificationsDesc(notification, tail) <= 0) {
      targetIdx = i;
      break;
    }
  }

  const nextPages = cleanedPages.map((page, idx) => {
    if (idx !== targetIdx) return page;
    const nextData = [...page.data, notification].sort(compareNotificationsDesc);
    return { ...page, data: nextData };
  });

  return { ...prev, pages: nextPages };
}

export function markNotificationsReadInPages(
  prev: NotificationPagesData | undefined,
  shouldMark: (n: NotificationResponse) => boolean,
  readAtIso: string,
  unreadOnly: boolean
): NotificationPagesData | undefined {
  if (!prev || prev.pages.length === 0) return prev;

  const nextPages = prev.pages.map((page) => {
    const nextData: NotificationResponse[] = [];
    for (const item of page.data) {
      const updated =
        !item.isRead && shouldMark(item)
          ? { ...item, isRead: true, readAt: item.readAt ?? readAtIso }
          : item;
      if (unreadOnly && updated.isRead) continue;
      nextData.push(updated);
    }
    return { ...page, data: nextData };
  });

  return { ...prev, pages: nextPages };
}

export function isOccurredAtAtOrBefore(occurredAt: string, upToOccurredAt: string | null): boolean {
  if (upToOccurredAt === null) return true;
  const itemMs = Date.parse(occurredAt);
  const upToMs = Date.parse(upToOccurredAt);
  if (!Number.isNaN(itemMs) && !Number.isNaN(upToMs)) {
    return itemMs <= upToMs;
  }
  return occurredAt <= upToOccurredAt;
}

export function createNotificationSync(deps: NotificationSyncDeps): NotificationSync {
  const {
    ws,
    queryClient,
    epoch,
    userId,
    getActiveConversationId,
    resolveActor,
    onOpenNotification,
    notify,
    resolveConversationLabel,
  } = deps;
  let tabs: TabPresence | null = null;
  let leader: OsAlertLeader | null = null;
  const showIncoming: IncomingNotifier =
    notify ??
    ((n, actor, onOpen) =>
      notifyIncoming(n, actor, onOpen, { resolveConversationLabel, tabs, leader }));

  let stopped = false;
  let unsubFrame: (() => void) | null = null;
  let unsubResync: (() => void) | null = null;
  let unsubLogout: (() => void) | null = null;

  function refetchNotifications(): void {
    if (stopped) return;
    void queryClient.invalidateQueries({ queryKey: notificationKeys.unreadCount(epoch) });
    void queryClient.invalidateQueries({ queryKey: notificationKeys.lists(epoch) });
  }

  function applyUpsert(notification: NotificationResponse, unreadCount: number): void {
    queryClient.setQueryData<UnreadCountResponse>(notificationKeys.unreadCount(epoch), {
      unreadCount,
    });
    for (const unreadOnly of [false, true] as const) {
      queryClient.setQueryData<NotificationPagesData>(
        notificationKeys.list(epoch, unreadOnly),
        (prev) => upsertNotificationInPages(prev, notification, unreadOnly)
      );
    }

    // A calendar answer or proposal changes the event: refresh the event reads so an open
    // popover and the focus-opened event never show stale attendees or proposals.
    if (notification.source === 'calendar') {
      void queryClient.invalidateQueries({ queryKey: calKeys.eventsAll(epoch) });
    }

    if (shouldToastNotification(notification, getActiveConversationId())) {
      const actor =
        notification.actorId && !notification.isRestricted
          ? resolveActor(notification.actorId)
          : null;
      const shown = showIncoming(notification, actor, () => onOpenNotification(notification));
      if (shown) {
        desktopAlerts.track(notification.recipientId, notificationStackKey(notification), {
          notification: shown,
          notificationId: notification.id,
          occurredAt: notification.occurredAt,
        });
      }
    }
  }

  function applyRead(
    ids: string[] | null,
    upToOccurredAt: string | null,
    unreadCount: number
  ): void {
    queryClient.setQueryData<UnreadCountResponse>(notificationKeys.unreadCount(epoch), {
      unreadCount,
    });
    const idSet = ids ? new Set(ids) : null;
    const readAtIso = new Date().toISOString();
    const shouldMark = (item: Pick<NotificationResponse, 'id' | 'occurredAt'>) =>
      idSet !== null
        ? idSet.has(item.id)
        : isOccurredAtAtOrBefore(item.occurredAt, upToOccurredAt);

    for (const unreadOnly of [false, true] as const) {
      queryClient.setQueryData<NotificationPagesData>(
        notificationKeys.list(epoch, unreadOnly),
        (prev) => markNotificationsReadInPages(prev, shouldMark, readAtIso, unreadOnly)
      );
    }

    // A notification read in another tab or device should not keep alerting here.
    desktopAlerts.closeWhere(userId, (alert) =>
      shouldMark({ id: alert.notificationId, occurredAt: alert.occurredAt })
    );
  }

  function handleFrame(frame: unknown): void {
    if (stopped) return;
    const parsed = parseNotificationWsFrame(frame);
    if (!parsed) return;

    switch (parsed.kind) {
      case 'ready':
        refetchNotifications();
        break;
      case 'notification.created':
      case 'notification.updated':
        if (parsed.notification.recipientId !== userId) {
          console.warn('notification frame for another user ignored', {
            expected: userId,
            received: parsed.notification.recipientId,
          });
          break;
        }
        applyUpsert(parsed.notification, parsed.unreadCount);
        break;
      case 'notification.restricted':
        // A conversation was lost: the badge follows the recounted number and the lists are
        // refetched, where the rows of that conversation come back restricted.
        queryClient.setQueryData<UnreadCountResponse>(notificationKeys.unreadCount(epoch), {
          unreadCount: parsed.unreadCount,
        });
        void queryClient.invalidateQueries({ queryKey: notificationKeys.lists(epoch) });
        break;
      case 'notification.read':
        applyRead(parsed.ids, parsed.upToOccurredAt, parsed.unreadCount);
        break;
    }
  }

  function start(): void {
    stopped = false;
    if (tabs === null) {
      tabs = createTabPresence();
      tabs.setUserId(userId);
      leader = createOsAlertLeader({
        tabId: tabs.tabId,
        siblings: () => tabs?.siblings() ?? [],
      });
      leader.claim(userId);
    }
    if (unsubFrame === null) {
      unsubFrame = ws.onFrame(handleFrame);
    }
    if (unsubResync === null) {
      unsubResync = ws.onResync(() => {
        refetchNotifications();
      });
    }
    if (unsubLogout === null) {
      // A logout in another tab must close this user's OS alerts here too.
      unsubLogout = watchLogout(userId, (loggedOut) => desktopAlerts.closeAllFor(loggedOut));
    }
  }

  function stop(): void {
    stopped = true;
    desktopAlerts.closeAllFor(userId);
    leader?.stop();
    leader = null;
    tabs?.stop();
    tabs = null;
    unsubFrame?.();
    unsubFrame = null;
    unsubResync?.();
    unsubResync = null;
    unsubLogout?.();
    unsubLogout = null;
  }

  return { start, stop };
}
