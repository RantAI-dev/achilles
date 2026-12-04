import React from 'react';
import { groupByDay } from '../../lib/notifications/groupByDay';
import { NotificationItem } from './NotificationItem';
import type { ActorView, NotificationView } from './types';

export interface NotificationListProps {
  items: NotificationView[];
  now?: Date;
  resolveActor: (id: string) => ActorView | null;
  onOpen: (n: NotificationView) => void;
  onMarkRead?: (n: NotificationView) => void;
  hasMore: boolean;
  isLoadingMore: boolean;
  onLoadMore: () => void;
}

export const NotificationList: React.FC<NotificationListProps> = ({
  items,
  now,
  resolveActor,
  onOpen,
  onMarkRead,
  hasMore,
  isLoadingMore,
  onLoadMore,
}) => {
  const currentNow = now ?? new Date();
  const groups = groupByDay(items, currentNow);

  return (
    <div className="flex flex-col">
      {groups.map((group) => (
        <section key={group.key} aria-label={group.label}>
          <div className="sticky top-0 z-10 border-b border-border/50 bg-popover/95 px-3.5 py-1.5 text-xs font-medium text-muted-foreground backdrop-blur-xs">
            {group.label}
          </div>
          <div className="divide-y divide-border/40">
            {group.items.map((item) => {
              const actor =
                item.actorId && !item.isRestricted ? resolveActor(item.actorId) : null;
              return (
                <NotificationItem
                  key={item.id}
                  notification={item}
                  actor={actor}
                  onOpen={onOpen}
                  onMarkRead={onMarkRead}
                  now={currentNow}
                />
              );
            })}
          </div>
        </section>
      ))}

      {hasMore && (
        <div className="border-t border-border/50 p-2 text-center">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={isLoadingMore}
            aria-busy={isLoadingMore || undefined}
            className="inline-flex h-8 w-full items-center justify-center rounded-md text-xs font-medium text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            {isLoadingMore ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
    </div>
  );
};
