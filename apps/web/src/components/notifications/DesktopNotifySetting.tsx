import React, { useCallback } from 'react';
import { Bell } from 'lucide-react';
import { cn } from '../../lib/cn';
import { setDesktopDeclined, setDesktopNotifyEnabled } from '../../lib/notifications/desktopOptIn';
import {
  requestDesktopPermission,
  useDesktopNotifyState,
} from '../../lib/notifications/useDesktopNotifyState';
import { Switch } from '../ui/switch';

const BLOCKED_TEXT =
  "Your browser blocks notifications for this site. Allow them in the browser's site settings, then reload.";

export interface DesktopNotifySettingProps {
  userId: string;
}

/**
 * The notification center's desktop notifications row, shown whenever the first-time banner is
 * not: an on/off switch when the browser granted, the "Turn on desktop notifications" button
 * while the permission is unset, the blocked text when it denies. Without a Notification API the
 * row is hidden. The permission is read live, so a grant made through the banner swaps this row
 * without a remount.
 */
export const DesktopNotifySetting: React.FC<DesktopNotifySettingProps> = ({ userId }) => {
  const { permission, enabled, declined } = useDesktopNotifyState(userId);

  const handleTurnOn = useCallback(() => {
    requestDesktopPermission(userId);
  }, [userId]);

  const handleSwitch = useCallback(
    (checked: boolean) => {
      setDesktopNotifyEnabled(userId, checked);
      if (!checked) {
        // Opting out is a choice too: without the decline flag the first-time banner would ask again.
        setDesktopDeclined(userId);
      }
    },
    [userId]
  );

  if (permission === 'unsupported') {
    return null;
  }

  if (permission === 'denied') {
    return (
      <div
        data-testid="desktop-notify-setting"
        className="flex items-center gap-2.5 border-b border-border/40 px-3.5 py-2.5"
      >
        <Bell className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <p className="text-xs leading-relaxed text-muted-foreground">{BLOCKED_TEXT}</p>
      </div>
    );
  }

  if (permission === 'default') {
    return (
      <div
        data-testid="desktop-notify-setting"
        className="flex items-center justify-between gap-2 border-b border-border/40 px-3.5 py-2"
      >
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
          <Bell className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">Desktop notifications</span>
        </span>
        <button
          type="button"
          onClick={handleTurnOn}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Turn on desktop notifications
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="desktop-notify-setting"
      className={cn(
        'flex items-center justify-between gap-2 border-b border-border/40 px-3.5 py-2',
        declined && !enabled && 'text-muted-foreground'
      )}
    >
      <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
        <Bell className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate">Desktop notifications</span>
      </span>
      <Switch
        checked={enabled}
        onCheckedChange={handleSwitch}
        aria-label="Desktop notifications"
      />
    </div>
  );
};
