import React, { useCallback, useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import {
  setDesktopDeclined,
  setDesktopNotifyEnabled,
  useDesktopDeclined,
  useDesktopNotifyEnabled,
} from '../../lib/notifications/desktopOptIn';

type PermissionState = 'unsupported' | 'default' | 'granted' | 'denied';

function readPermission(): PermissionState {
  if (typeof Notification === 'undefined') return 'unsupported';
  return (Notification.permission as PermissionState) || 'default';
}

/**
 * Prompt to enable OS notifications for this user. Browser permission is per origin, so the
 * prompt covers two cases: permission unset (Enable asks the browser, then opts this user in),
 * and permission granted but this user has not opted in (Enable only opts in, no prompt).
 * Once opted in, a compact row offers Turn off. Permission is only requested from the Enable
 * click, never on page load. The caller renders it with `key={userId}`; the opt-in state is
 * read live, so the prompt also hides when the desktop notifications setting enables alerts.
 */
export const DesktopNotifyBanner: React.FC<{ userId: string }> = ({ userId }) => {
  const declined = useDesktopDeclined(userId);
  const enabled = useDesktopNotifyEnabled(userId);
  const [permission, setPermission] = useState<PermissionState>(readPermission);
  // The permission can change outside this row (the desktop notifications setting, or the
  // browser's own prompt); re-read it whenever the opt-in flips, so the prompt never lingers.
  useEffect(() => {
    setPermission(readPermission());
  }, [enabled]);

  const handleEnable = useCallback(() => {
    if (readPermission() === 'granted') {
      setDesktopNotifyEnabled(userId, true);
      return;
    }
    if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') {
      return;
    }
    const finish = () => {
      const next = readPermission();
      setPermission(next);
      if (next === 'granted') {
        setDesktopNotifyEnabled(userId, true);
      }
    };
    try {
      // Promise.resolve also covers a requestPermission that returns a non-promise.
      Promise.resolve(Notification.requestPermission()).then(finish).catch(finish);
    } catch {
      finish();
    }
  }, [userId]);

  const handleTurnOff = useCallback(() => {
    setDesktopNotifyEnabled(userId, false);
  }, [userId]);

  const handleDecline = useCallback(() => {
    setDesktopDeclined(userId);
  }, [userId]);

  if (permission === 'granted' && enabled) {
    return (
      <div
        data-testid="desktop-notify-on"
        className="flex items-center justify-between gap-2 border-b border-border/40 px-3.5 py-2 text-[11px] text-muted-foreground"
      >
        <span>Desktop notifications are on for this account.</span>
        <button
          type="button"
          onClick={handleTurnOff}
          className="inline-flex h-6 cursor-pointer items-center rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Turn off
        </button>
      </div>
    );
  }

  if (permission === 'unsupported' || permission === 'denied' || declined) {
    return null;
  }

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
