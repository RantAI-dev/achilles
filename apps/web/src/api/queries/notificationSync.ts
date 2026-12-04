import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import type { ActorView } from '../../components/notifications/types';
import { notifyIncoming } from '../../lib/notifications/incomingNotify';
import { shouldToastNotification } from '../../lib/notifications/targetNav';
import { parseNotificationWsFrame } from '../../lib/notifications/wsFrame';
import type {
  NotificationPageResponse,
  NotificationResponse,
  UnreadCountResponse,
} from '../clients/notifications';
import type { WsTransport } from '../ws';
import { notificationKeys } from './notificationKeys';

export type NotificationPagesData = InfiniteData<NotificationPageResponse, string | null>;

/** Presents one incoming notification: OS notification while hidden, in-app toast otherwise. */
export type IncomingNotifier = (
  n: NotificationResponse,
  actor: ActorView | null,
  onOpen: () => void
) => void;

export interface NotificationSyncDeps {
  ws: WsTransport;
  queryClient: QueryClient;
  epoch: number;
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
    getActiveConversationId,
    resolveActor,
    onOpenNotification,
    notify,
    resolveConversationLabel,
  } = deps;
  const showIncoming: IncomingNotifier =
    notify ?? ((n, actor, onOpen) => notifyIncoming(n, actor, onOpen, { resolveConversationLabel }));

  let stopped = false;
  let unsubFrame: (() => void) | null = null;
  let unsubResync: (() => void) | null = null;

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

    if (shouldToastNotification(notification, getActiveConversationId())) {
      const actor =
        notification.actorId && !notification.isRestricted
          ? resolveActor(notification.actorId)
          : null;
      showIncoming(
        notification,
        actor,
        () => onOpenNotification(notification)
      );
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
    const shouldMark = (item: NotificationResponse) =>
      idSet !== null
        ? idSet.has(item.id)
        : isOccurredAtAtOrBefore(item.occurredAt, upToOccurredAt);

    for (const unreadOnly of [false, true] as const) {
      queryClient.setQueryData<NotificationPagesData>(
        notificationKeys.list(epoch, unreadOnly),
        (prev) => markNotificationsReadInPages(prev, shouldMark, readAtIso, unreadOnly)
      );
    }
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
        applyUpsert(parsed.notification, parsed.unreadCount);
        break;
      case 'notification.read':
        applyRead(parsed.ids, parsed.upToOccurredAt, parsed.unreadCount);
        break;
    }
  }

  function start(): void {
    stopped = false;
    if (unsubFrame === null) {
      unsubFrame = ws.onFrame(handleFrame);
    }
    if (unsubResync === null) {
      unsubResync = ws.onResync(() => {
        refetchNotifications();
      });
    }
  }

  function stop(): void {
    stopped = true;
    unsubFrame?.();
    unsubFrame = null;
    unsubResync?.();
    unsubResync = null;
  }

  return { start, stop };
}
