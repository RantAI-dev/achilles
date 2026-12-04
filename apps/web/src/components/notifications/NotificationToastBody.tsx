import React from 'react';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { formatRelative } from '../../lib/notifications/relativeTime';
import { syntheticUserProfile } from '../../modules/chat/chatHelpers';
import { UserAvatar } from '../ui/UserAvatar';

export interface NotificationToastBodyProps {
  /** Bold first line: the sender's name for chat kinds, the descriptive title otherwise. */
  name: string;
  /** `#Channel` suffix for channel messages; null for DMs and non-chat kinds. */
  channelLabel: string | null;
  /** Latest message snippet, whitespace-normalized; empty renders no snippet line. */
  snippet: string;
  /** Messages arrived since the toast appeared; shown once more than one. */
  count: number;
  occurredAt: string;
  actorId: string | null;
  avatarUrl: string | null;
  /** Activating the row opens the conversation and dismisses the toast. */
  onOpen: () => void;
  /** The close control dismisses without opening. */
  onDismiss: () => void;
}

/**
 * Messenger-style body for a live notification toast (WhatsApp desktop / OS toast layout):
 * avatar, bold sender name, clamped snippet, relative time, close control.
 */
export const NotificationToastBody: React.FC<NotificationToastBodyProps> = ({
  name,
  channelLabel,
  snippet,
  count,
  occurredAt,
  actorId,
  avatarUrl,
  onOpen,
  onDismiss,
}) => {
  const relativeTime = formatRelative(occurredAt, new Date());

  return (
    <div
      data-testid="notification-toast"
      className={cn(
        'flex w-[356px] items-start gap-1 rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg',
        'transition-[background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]'
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          'flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-lg p-1.5 text-left outline-none',
          'transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98]',
          'motion-reduce:transition-none motion-reduce:active:scale-100',
          '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/60',
          'focus-visible:ring-2 focus-visible:ring-ring/40'
        )}
      >
        <span className="mt-0.5 shrink-0">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt=""
              className="h-9 w-9 rounded-full object-cover"
            />
          ) : (
            <UserAvatar user={syntheticUserProfile(actorId ?? name, name)} size="md" />
          )}
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span
                data-testid="notification-toast-name"
                className="truncate text-sm font-semibold text-foreground"
              >
                {name}
              </span>
              {channelLabel && (
                <span className="truncate text-xs font-normal text-muted-foreground">
                  {channelLabel}
                </span>
              )}
            </span>
            {relativeTime && (
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {relativeTime}
              </span>
            )}
          </span>

          {count > 1 && (
            <span
              data-testid="notification-toast-count"
              className="mt-0.5 block text-[11px] font-medium text-primary"
            >
              {count} new messages
            </span>
          )}

          {snippet && (
            <span
              data-testid="notification-toast-snippet"
              className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground"
            >
              {snippet}
            </span>
          )}
        </span>
      </button>

      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={onDismiss}
        className="-mr-0.5 -mt-0.5 inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
};
