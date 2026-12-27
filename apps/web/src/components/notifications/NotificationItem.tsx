import React from 'react';
import { Check, Lock } from 'lucide-react';
import { cn } from '../../lib/cn';
import { describeNotification, notificationIcon, notificationKindIcon } from '../../lib/notifications/describe';
import { formatRelative } from '../../lib/notifications/relativeTime';
import { getInitials } from '../../lib/initials';
import type { ActorView, NotificationView } from './types';

export interface NotificationItemProps {
  notification: NotificationView;
  actor: ActorView | null;
  onOpen: (n: NotificationView) => void;
  onMarkRead?: (n: NotificationView) => void;
  now?: Date;
}

export const NotificationItem: React.FC<NotificationItemProps> = ({
  notification,
  actor,
  onOpen,
  onMarkRead,
  now,
}) => {
  const currentNow = now ?? new Date();
  const { title, body } = describeNotification(notification, actor);
  const relativeTime = formatRelative(notification.occurredAt, currentNow);
  const isRestricted = notification.isRestricted;
  const isUnread = !notification.isRead;
  const FallbackIcon = notificationIcon(notification.kind);
  const KindBadgeIcon = isRestricted ? null : notificationKindIcon(notification.kind);

  const handleClick = () => {
    if (isRestricted) return;
    onOpen(notification);
  };

  return (
    <div
      className={cn(
        'flex items-start border-b border-border/40 last:border-b-0',
        isRestricted
          ? 'opacity-60 bg-transparent'
          : cn(
              '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/70',
              isUnread ? 'bg-primary/[0.05] dark:bg-primary/[0.08]' : 'bg-transparent'
            )
      )}
    >
      <button
        type="button"
        aria-disabled={isRestricted || undefined}
        onClick={handleClick}
        className={cn(
          'min-w-0 flex-1 text-left px-3.5 py-2.5 flex items-start gap-3',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40',
          !isRestricted && 'cursor-pointer'
        )}
      >
        <span className="relative mt-0.5 shrink-0">
          {isRestricted ? (
            <span
              aria-hidden="true"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-muted text-muted-foreground"
            >
              <Lock className="h-3.5 w-3.5" />
            </span>
          ) : !actor ? (
            <span
              aria-hidden="true"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-muted text-muted-foreground"
            >
              <FallbackIcon className="h-3.5 w-3.5" />
            </span>
          ) : actor.avatarUrl ? (
            <img
              src={actor.avatarUrl}
              alt={actor.name}
              className="h-8 w-8 rounded-full object-cover"
            />
          ) : (
            <span
              aria-hidden="true"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-secondary text-secondary-foreground text-xs font-semibold tracking-tight select-none"
            >
              {getInitials(actor.name)}
            </span>
          )}
          {actor && KindBadgeIcon && (
            <span
              aria-hidden="true"
              data-notification-icon={notification.kind}
              className="absolute -bottom-0.5 -right-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground"
            >
              <KindBadgeIcon className="h-2.5 w-2.5" />
            </span>
          )}
        </span>

        <span className="min-w-0 flex-1 block">
          <span className="flex items-start justify-between gap-2">
            <span
              className={cn(
                'block text-[13px] leading-snug',
                isRestricted
                  ? 'text-muted-foreground font-normal'
                  : isUnread
                    ? 'text-foreground font-medium'
                    : 'text-foreground font-normal'
              )}
            >
              {title}
            </span>
            <span className="flex items-center gap-1.5 shrink-0 pt-0.5">
              {relativeTime && (
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {relativeTime}
                </span>
              )}
              {isUnread && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'h-2 w-2 rounded-full shrink-0',
                    isRestricted ? 'bg-muted-foreground/50' : 'bg-primary'
                  )}
                />
              )}
            </span>
          </span>

          {body && (
            <span className="block mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
              {body}
            </span>
          )}
        </span>
        {isUnread && <span className="sr-only">Unread</span>}
      </button>

      {isUnread && onMarkRead && (
        <button
          type="button"
          aria-label="Mark as read"
          onClick={() => onMarkRead(notification)}
          className="mr-2.5 mt-2 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground"
        >
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
};
