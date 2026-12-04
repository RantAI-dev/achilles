import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useRuntime, useSessionEpoch } from '../../api/RuntimeProvider';
import type { NotificationResponse } from '../../api/clients/notifications';
import { useNotificationQueryClient } from '../../api/queries/notificationKeys';
import { createNotificationSync } from '../../api/queries/notificationSync';
import { noopWs } from '../../api/ws';
import type { ActorView } from '../notifications/types';

/**
 * Mounts one `NotificationSync` per runtime and session epoch while `canAccess('notifications')`
 * is true, updating caches and showing live toasts on incoming notification frames.
 */
export function NotificationSyncBridge({
  resolveActor,
  onOpenNotification,
  getActiveConversationId,
  children,
}: {
  resolveActor: (actorId: string) => ActorView | null;
  onOpenNotification: (n: NotificationResponse) => void;
  getActiveConversationId: () => string | null;
  children?: ReactNode;
}) {
  const runtime = useRuntime();
  const { canAccess } = useAccess();
  const notifyAllowed = canAccess('notifications');
  const chatAllowed = canAccess('chat');
  const epoch = useSessionEpoch();
  const queryClient = useNotificationQueryClient();
  const ws = runtime.ws ?? noopWs;

  const getActiveConversationIdRef = useRef(getActiveConversationId);
  getActiveConversationIdRef.current = getActiveConversationId;

  const resolveActorRef = useRef(resolveActor);
  resolveActorRef.current = resolveActor;

  const onOpenRef = useRef(onOpenNotification);
  onOpenRef.current = onOpenNotification;

  const sync = useMemo(() => {
    if (!notifyAllowed) return null;
    return createNotificationSync({
      ws,
      queryClient,
      epoch,
      getActiveConversationId: () => getActiveConversationIdRef.current(),
      resolveActor: (id) => resolveActorRef.current(id),
      onOpenNotification: (n) => onOpenRef.current(n),
    });
  }, [notifyAllowed, ws, queryClient, epoch]);

  useEffect(() => {
    if (!sync) return;
    sync.start();
    if (!chatAllowed) {
      ws.connect();
    }
    return () => {
      sync.stop();
      if (!chatAllowed) {
        ws.disconnect();
      }
    };
  }, [sync, ws, chatAllowed]);

  return children ?? null;
}
