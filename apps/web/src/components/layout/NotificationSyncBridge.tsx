import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useAccess } from '../../api/AccessProvider';
import type { Conversation } from '../../api/clients/chat';
import { chatKeys, useChatQueryClient } from '../../api/queries/chatKeys';
import { useRuntime, useSessionEpoch } from '../../api/RuntimeProvider';
import type { NotificationResponse } from '../../api/clients/notifications';
import { useNotificationQueryClient } from '../../api/queries/notificationKeys';
import { createNotificationSync } from '../../api/queries/notificationSync';
import { noopWs } from '../../api/ws';
import type { ActorView } from '../notifications/types';
import { useAchilles } from '../../store/AchillesContext';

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
  const chatQueryClient = useChatQueryClient();
  const ws = runtime.ws ?? noopWs;
  const { currentUser } = useAchilles();
  const userId = currentUser.id;

  // Read from the chat cache without fetching: when Chat has not been visited the label is
  // skipped and the toast shows the sender's name alone, like a DM toast.
  const resolveConversationLabel = useMemo(
    () => (conversationId: string): string | null => {
      const conversations = chatQueryClient.getQueryData<Conversation[]>(
        chatKeys.conversations(epoch)
      );
      const conv = conversations?.find((c) => c.id === conversationId);
      return conv?.kind === 'channel' && conv.name ? `#${conv.name}` : null;
    },
    [chatQueryClient, epoch]
  );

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
      resolveConversationLabel,
      userId,
    });
  }, [notifyAllowed, ws, queryClient, epoch, resolveConversationLabel, userId]);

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
