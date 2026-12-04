import React from 'react';
import { Bell, Lock } from 'lucide-react';
import { cn } from '../../lib/cn';
import { describeNotification } from '../../lib/notifications/describe';
import { formatRelative } from '../../lib/notifications/relativeTime';
import type { ActorView, NotificationView } from './types';

export interface NotificationItemProps {
  notification: NotificationView;
  actor: ActorView | null;
  onOpen: (n: NotificationView) => void;
  now?: Date;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export const NotificationItem: React.FC<NotificationItemProps> = ({
  notification,
  actor,
  onOpen,
  now,
}) => {
  const currentNow = now ?? new Date();
  const { title, body } = describeNotification(notification, actor);
  const relativeTime = formatRelative(notification.occurredAt, currentNow);
  const isRestricted = notification.isRestricted;
  const isUnread = !notification.isRead;

  const handleClick = () => {
    if (isRestricted) return;
    onOpen(notification);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isRestricted) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      onOpen(notification);
    }
  };

  return (
    <button
      type="button"
      aria-disabled={isRestricted || undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        'w-full text-left px-3.5 py-2.5 flex items-start gap-3 border-b border-border/40 last:border-b-0',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40',
        isRestricted
          ? 'opacity-60 cursor-default bg-transparent'
          : cn(
              'cursor-pointer [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/70',
              isUnread ? 'bg-primary/[0.05] dark:bg-primary/[0.08]' : 'bg-transparent'
            )
      )}
    >
      {/* Actor avatar or neutral fallback icon */}
      <div className="mt-0.5 shrink-0">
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
            <Bell className="h-3.5 w-3.5" />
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
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <p
            className={cn(
              'text-[13px] leading-snug',
              isRestricted
                ? 'text-muted-foreground font-normal'
                : isUnread
                  ? 'text-foreground font-medium'
                  : 'text-foreground font-normal'
            )}
          >
            {title}
          </p>
          <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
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
          </div>
        </div>

        {body && (
          <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {body}
          </p>
        )}
      </div>
    </button>
  );
};
