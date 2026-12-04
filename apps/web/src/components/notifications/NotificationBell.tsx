import React from 'react';
import NumberFlow from '@number-flow/react';
import { Bell, BellOff } from 'lucide-react';
import { cn } from '../../lib/cn';

export interface NotificationBellProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  unreadCount: number;
  isDndActive: boolean;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
}

export const NotificationBell = React.forwardRef<HTMLButtonElement, NotificationBellProps>(
  (
    {
      unreadCount,
      isDndActive,
      onClick,
      className,
      type = 'button',
      'aria-label': ariaLabelProp,
      ...rest
    },
    ref
  ) => {
    const safeUnread = Math.max(0, unreadCount);
    const defaultAriaLabel =
      safeUnread > 0 ? `Notifications, ${safeUnread} unread` : 'Notifications';

    return (
      <button
        ref={ref}
        type={type}
        onClick={onClick}
        aria-label={ariaLabelProp ?? defaultAriaLabel}
        className={cn(
          'relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md select-none cursor-pointer',
          'text-muted-foreground',
          'transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]',
          'motion-reduce:transition-none motion-reduce:active:scale-100',
          '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          className
        )}
        {...rest}
      >
        {isDndActive ? (
          <BellOff className="h-4 w-4" aria-hidden="true" />
        ) : (
          <Bell className="h-4 w-4" aria-hidden="true" />
        )}

        {safeUnread > 0 && (
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute -top-0.5 -right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums ring-2 ring-background',
              isDndActive
                ? 'bg-muted-foreground/85 text-background'
                : 'bg-primary text-primary-foreground'
            )}
          >
            {safeUnread > 99 ? '99+' : <NumberFlow value={safeUnread} />}
          </span>
        )}
      </button>
    );
  }
);

NotificationBell.displayName = 'NotificationBell';
