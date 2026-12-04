import { toast } from 'sonner';
import type { ActorView, NotificationView } from '../../components/notifications/types';
import { NotificationToastBody } from '../../components/notifications/NotificationToastBody';
import { describeNotification } from './describe';
import { targetConversationId } from './targetNav';

/** Chat toasts linger longer than sonner's 4s default; messenger notifications do the same. */
export const CHAT_TOAST_DURATION_MS = 6000;

export interface ShowNotificationToastOptions {
  /** Defaults to sonner's `toast`; tests inject a spy. */
  notify?: typeof toast;
  /** Maps a conversation id to its `#Channel` label; null (or absent) renders no suffix. */
  resolveConversationLabel?: (conversationId: string) => string | null;
  /** Sonner toast id. Defaults to the conversation id for chat and the notification id otherwise. */
  stackKey?: string;
  /** Messages arrived since the toast appeared; shown once more than one. */
  chatCount?: number;
  /** Runs when the toast ends (dismiss, auto close), so per-conversation counts can reset. */
  onStackEnd?: () => void;
}

function normalizeSnippet(preview: string | null): string {
  return preview ? preview.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Show the live-notification toast as a sonner custom toast keyed so updates replace in place.
 * Silent and restricted notifications never toast. Chat kinds render messenger-style
 * (sender name, snippet) with a 6s duration; other kinds keep their descriptive title.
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
  const isChat = n.kind.startsWith('chat_');
  const { title, body } = describeNotification(n, actor);
  const name = actor?.name?.trim() || 'Someone';
  const snippet = normalizeSnippet(body);
  const conversationId = targetConversationId(n);
  const channelLabel =
    isChat && conversationId !== null
      ? (opts.resolveConversationLabel?.(conversationId) ?? null)
      : null;
  const stackKey = opts.stackKey ?? (isChat ? (conversationId ?? n.id) : n.id);
  const count = opts.chatCount ?? 1;

  notify.custom(
    (id) => (
      <NotificationToastBody
        name={isChat ? name : title}
        channelLabel={channelLabel}
        snippet={snippet}
        count={count}
        occurredAt={n.occurredAt}
        actorId={n.actorId}
        avatarUrl={actor?.avatarUrl ?? null}
        onOpen={() => {
          onOpen();
          notify.dismiss(id);
        }}
        onDismiss={() => {
          opts.onStackEnd?.();
          notify.dismiss(id);
        }}
      />
    ),
    {
      id: stackKey,
      duration: isChat ? CHAT_TOAST_DURATION_MS : undefined,
      onDismiss: () => opts.onStackEnd?.(),
      onAutoClose: () => opts.onStackEnd?.(),
    }
  );
}
