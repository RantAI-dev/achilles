import { toast } from 'sonner';
import type { ActorView, NotificationView } from '../../components/notifications/types';
import { NotificationToastBody } from '../../components/notifications/NotificationToastBody';
import { describeNotification } from './describe';
import { actorDisplayName, isChatNotification, notificationStackKey } from './notificationKeys';
import { targetConversationId } from './targetNav';

/** Live toasts linger longer than sonner's 4s default, for every notification kind. */
export const NOTIFICATION_TOAST_DURATION_MS = 6000;

export interface ShowNotificationToastOptions {
  /** Defaults to sonner's `toast`; tests inject a spy. */
  notify?: typeof toast;
  /** Maps a conversation id to its `#Channel` label; null (or absent) renders no suffix. */
  resolveConversationLabel?: (conversationId: string) => string | null;
}

function normalizeSnippet(preview: string | null): string {
  return preview ? preview.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Show the live-notification toast as a sonner custom toast keyed so updates replace in place.
 * Silent and restricted notifications never toast. Chat kinds render messenger-style
 * (sender name, snippet, and the server's count once it passes one); other kinds keep their
 * descriptive title.
 */
export function showNotificationToast(
  n: NotificationView,
  actor: ActorView | null,
  onOpen: () => void,
  opts: ShowNotificationToastOptions = {}
): void {
  if (n.isSilent || n.isRestricted) {
    return;
  }

  const notify = opts.notify ?? toast;
  const isChat = isChatNotification(n);
  const { title, body } = describeNotification(n, actor);
  const snippet = normalizeSnippet(body);
  const conversationId = targetConversationId(n);
  const channelLabel =
    isChat && conversationId !== null
      ? (opts.resolveConversationLabel?.(conversationId) ?? null)
      : null;
  // Thread replies, quote replies, and reactions carry their own title ("... replied to your
  // message", "... reacted to your message"); the conversation-message kinds keep the
  // messenger-style name plus count.
  const isConversationChat =
    isChat &&
    n.kind !== 'chat_thread_reply' &&
    n.kind !== 'chat_reaction' &&
    n.kind !== 'chat_quote_reply';

  notify.custom(
    (id) => (
      <NotificationToastBody
        name={isConversationChat ? actorDisplayName(actor) : title}
        channelLabel={channelLabel}
        snippet={snippet}
        count={isConversationChat ? n.count : 1}
        occurredAt={n.occurredAt}
        actorId={n.actorId}
        avatarUrl={actor?.avatarUrl ?? null}
        onOpen={() => {
          onOpen();
          notify.dismiss(id);
        }}
        onDismiss={() => {
          notify.dismiss(id);
        }}
      />
    ),
    {
      id: notificationStackKey(n),
      duration: NOTIFICATION_TOAST_DURATION_MS,
    }
  );
}
