import React from 'react';
import { AlertCircle, Bell } from 'lucide-react';
import { DesktopNotifyBanner } from './DesktopNotifyBanner';
import { DesktopNotifySetting } from './DesktopNotifySetting';
import { DndMenu } from './DndMenu';
import { NotificationList } from './NotificationList';
import { useDesktopNotifyState } from '../../lib/notifications/useDesktopNotifyState';
import type {
  ActorView,
  NotificationSettingsView,
  NotificationView,
} from './types';

export interface NotificationPanelProps {
  items: NotificationView[];
  unreadCount: number;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  hasMore: boolean;
  isLoadingMore: boolean;
  onLoadMore: () => void;
  resolveActor: (id: string) => ActorView | null;
  onOpenItem: (n: NotificationView) => void;
  onMarkAllRead: () => void;
  onMarkRead?: (n: NotificationView) => void;
  settings: NotificationSettingsView | null;
  onChangeDnd: (next: { isDndEnabled: boolean; dndEndsAt: string | null }) => void;
  /** Set to offer desktop notifications at the top of the panel for this user. */
  currentUserId?: string;
  now?: Date;
}

const SKELETON_ROWS = [0, 1, 2];

/**
 * Exactly one desktop notifications control at a time: the first-time banner until this user
 * enables or declines, the setting row for every state after that.
 */
const DesktopNotifyControls: React.FC<{ userId: string }> = ({ userId }) => {
  const { showBanner } = useDesktopNotifyState(userId);
  return showBanner ? <DesktopNotifyBanner userId={userId} /> : <DesktopNotifySetting userId={userId} />;
};

export const NotificationPanel: React.FC<NotificationPanelProps> = ({
  items,
  unreadCount,
  isLoading,
  isError,
  onRetry,
  hasMore,
  isLoadingMore,
  onLoadMore,
  resolveActor,
  onOpenItem,
  onMarkAllRead,
  onMarkRead,
  settings,
  onChangeDnd,
  currentUserId,
  now,
}) => {
  return (
    <div className="flex flex-col min-h-0 flex-1 bg-popover text-popover-foreground">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5 shrink-0">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">
          Notifications
        </h2>

        <div className="flex items-center gap-1.5 shrink-0">
          <DndMenu settings={settings} onChange={onChangeDnd} now={now} />
          <button
            type="button"
            disabled={unreadCount === 0}
            onClick={onMarkAllRead}
            className="inline-flex h-7 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            Mark all read
          </button>
        </div>
      </div>

      {currentUserId != null && currentUserId !== '' && (
        <DesktopNotifyControls key={currentUserId} userId={currentUserId} />
      )}

      {isLoading ? (
        <div
          role="status"
          aria-label="Loading notifications"
          className="divide-y divide-border/40"
        >
          <span className="sr-only">Loading notifications</span>
          {SKELETON_ROWS.map((idx) => (
            <div
              key={idx}
              aria-hidden="true"
              className="flex items-start gap-3 px-3.5 py-3 animate-pulse motion-reduce:animate-none"
            >
              <div className="h-8 w-8 shrink-0 rounded-full bg-muted" />
              <div className="min-w-0 flex-1 space-y-2 pt-0.5">
                <div className="h-3.5 w-3/4 rounded bg-muted" />
                <div className="h-3 w-1/2 rounded bg-muted/80" />
              </div>
            </div>
          ))}
        </div>
      ) : isError ? (
        <div className="flex flex-col items-center justify-center gap-3 px-6 py-10 text-center">
          <AlertCircle className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
          <p className="text-sm text-foreground">Notifications did not load.</p>
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex h-8 items-center justify-center rounded-md border border-border bg-card px-3 text-xs font-medium text-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            Try again
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1.5 px-6 py-10 text-center">
          <div className="mb-1 inline-flex h-9 w-9 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Bell className="h-4 w-4" aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground">You're all caught up.</p>
          <p className="text-xs text-muted-foreground">
            New mentions and messages appear here.
          </p>
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto">
          <NotificationList
            items={items}
            now={now}
            resolveActor={resolveActor}
            onOpen={onOpenItem}
            onMarkRead={onMarkRead}
            hasMore={hasMore}
            isLoadingMore={isLoadingMore}
            onLoadMore={onLoadMore}
          />
        </div>
      )}
    </div>
  );
};
