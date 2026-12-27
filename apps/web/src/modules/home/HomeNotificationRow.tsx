import React from 'react';
import { Lock, Sparkles } from 'lucide-react';
import type { NotificationResponse } from '../../api/clients/notifications';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { describeNotification, notificationIcon, notificationKindIcon } from '../../lib/notifications/describe';
import { formatRelative } from '../../lib/notifications/relativeTime';
import type { UserProfile } from '../../types/achilles';

export interface HomeNotificationRowProps {
  notif: NotificationResponse;
  actor: UserProfile | null;
  compact: boolean;
  sparkleBtnClass: string;
  onOpen: (notif: NotificationResponse) => void;
  onHandoffToCopilot: (notif: NotificationResponse, title: string, body: string | null) => void;
}

export const HomeNotificationRow: React.FC<HomeNotificationRowProps> = ({
  notif,
  actor,
  compact,
  sparkleBtnClass,
  onOpen,
  onHandoffToCopilot,
}) => {
  const { title, body } = describeNotification(
    notif,
    actor ? { name: actor.name, avatarUrl: null } : null
  );
  const unread = !notif.isRead;
  const timestamp = formatRelative(notif.occurredAt, new Date());
  const FallbackIcon = notificationIcon(notif.kind);
  const KindBadgeIcon = notif.isRestricted ? null : notificationKindIcon(notif.kind);

  return (
    <div
      className={cn(
        'group flex items-start justify-between transition-colors',
        compact ? 'px-3.5 py-3 gap-2 hover:bg-muted/35' : 'px-4 py-3 gap-2.5 hover:bg-muted/30'
      )}
    >
      <button
        type="button"
        disabled={notif.isRestricted}
        onClick={() => onOpen(notif)}
        className={cn(
          'flex-1 min-w-0 flex items-start gap-2.5 text-left',
          !notif.isRestricted && 'cursor-pointer'
        )}
      >
        <div className="relative shrink-0 mt-0.5">
          {notif.isRestricted ? (
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <Lock className="h-3.5 w-3.5" />
            </span>
          ) : actor ? (
            <UserAvatar user={actor} size="sm" />
          ) : (
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <FallbackIcon className="h-3.5 w-3.5" />
            </span>
          )}
          {actor && KindBadgeIcon && (
            <span
              aria-hidden="true"
              data-notification-icon={notif.kind}
              className="absolute -bottom-0.5 -right-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground"
            >
              <KindBadgeIcon className="h-2.5 w-2.5" />
            </span>
          )}
          {unread && (
            <span
              className="absolute -left-1.5 top-1/2 -translate-y-1/2 h-1.5 w-1.5 rounded-full bg-primary"
              aria-label="Unread"
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p
            className={cn(
              'text-sm truncate',
              unread ? 'font-semibold text-foreground' : 'font-medium text-foreground/85'
            )}
          >
            {title}
          </p>
          {body && <p className="text-xs text-muted-foreground truncate mt-0.5">{body}</p>}
        </div>
      </button>

      <div className={cn('flex items-center shrink-0', compact ? 'gap-1' : 'gap-1.5')}>
        {!notif.isRestricted && (
          <Tooltip content="Ask Copilot about this" side="left">
            <button
              type="button"
              aria-label={`Ask Copilot about ${title}`}
              onClick={() => onHandoffToCopilot(notif, title, body)}
              className={sparkleBtnClass}
            >
              <Sparkles className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        <span
          className={cn(
            'text-muted-foreground tabular-nums',
            compact ? 'text-[11px]' : 'text-xs'
          )}
        >
          {timestamp}
        </span>
      </div>
    </div>
  );
};
