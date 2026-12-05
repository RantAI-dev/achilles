import React, { useCallback } from 'react';
import { Bell } from 'lucide-react';
import { setDesktopDeclined } from '../../lib/notifications/desktopOptIn';
import {
  requestDesktopPermission,
  useDesktopNotifyState,
} from '../../lib/notifications/useDesktopNotifyState';

/**
 * The first-time prompt to enable OS notifications for this user, shown only while they have
 * made no choice: it hides as soon as they Enable, decline with "Not now", or the browser
 * blocks — the desktop notifications setting row takes over in every other state. Permission is
 * only requested from the Enable click, never on page load.
 */
export const DesktopNotifyBanner: React.FC<{ userId: string }> = ({ userId }) => {
  const { showBanner } = useDesktopNotifyState(userId);

  const handleEnable = useCallback(() => {
    requestDesktopPermission(userId);
  }, [userId]);

  const handleDecline = useCallback(() => {
    setDesktopDeclined(userId);
  }, [userId]);

  if (!showBanner) return null;

  return (
    <div
      data-testid="desktop-notify-banner"
      className="flex items-start gap-2.5 border-b border-border/40 bg-primary/[0.05] px-3.5 py-2.5 dark:bg-primary/[0.08]"
    >
      <Bell className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium text-foreground">Enable desktop notifications</p>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
          Get alerted when a message arrives while this tab is in the background.
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
        <button
          type="button"
          onClick={handleEnable}
          className="inline-flex h-7 cursor-pointer items-center rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Enable
        </button>
        <button
          type="button"
          onClick={handleDecline}
          className="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Not now
        </button>
      </div>
    </div>
  );
};
