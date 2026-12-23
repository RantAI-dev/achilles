import React from 'react';
import { Inbox, Lock } from 'lucide-react';
import { cn } from '../../lib/cn';
import { HomeEmpty, ROW_BASE } from './homeUi';
import type { HomeRequestsView } from './useHomeRequests';

const sub = 'truncate text-[12.5px] text-fg-3';

export const HomeRequestRows: React.FC<{
  view: HomeRequestsView;
  limit?: number;
  empty: string;
  onOpen: (id: string) => void;
  onRetry: () => void;
  onLoadMore?: () => void;
  showLoadMore?: boolean;
}> = ({ view, limit, empty, onOpen, onRetry, onLoadMore, showLoadMore = true }) => {
  if (view.status === 'loading') {
    return (
      <div role="status" aria-busy="true" aria-label="Loading requests" className="space-y-2 py-1.5">
        {[0, 1].map((row) => (
          <div key={row} className="flex min-h-[52px] items-center gap-3 px-1">
            <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-muted" aria-hidden="true" />
            <span className="h-3.5 w-1/2 animate-pulse rounded bg-muted" aria-hidden="true" />
          </div>
        ))}
      </div>
    );
  }
  if (view.status === 'denied') {
    return (
      <p role="alert" className="flex items-start gap-2 py-2 text-[13px] text-fg-2">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Requests aren’t available to you.
      </p>
    );
  }
  if (view.status === 'error') {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px] text-fg-2">
        <span>Requests couldn’t be loaded.</span>
        <button
          type="button"
          onClick={onRetry}
          className="h-7 rounded-md px-2 text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          Retry
        </button>
      </div>
    );
  }
  const rows = limit === undefined ? view.apiRequests : view.apiRequests.slice(0, limit);
  const hasMore = showLoadMore && view.hasNextPage && (limit === undefined || view.apiRequests.length < limit);
  return (
    <>
      {rows.length === 0 ? (
        <HomeEmpty>{empty}</HomeEmpty>
      ) : (
        rows.map((request) => (
          <div key={request.id} className={cn(ROW_BASE, 'min-h-[60px] py-2.5 pr-3')}>
            <span
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-muted text-fg-2"
              aria-hidden="true"
            >
              <Inbox className="h-3.5 w-3.5" />
            </span>
            <button
              type="button"
              onClick={() => onOpen(request.id)}
              className="min-w-0 flex-1 text-left outline-none cursor-pointer focus-visible:underline"
            >
              <div className="truncate text-sm font-medium text-foreground">{request.title}</div>
              <div className={sub}>Request · {request.code}</div>
            </button>
          </div>
        ))
      )}
      {hasMore && onLoadMore ? (
        <div className="pt-1">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={view.isFetchingNextPage}
            className="h-7 rounded-md px-2 text-xs font-medium text-fg-2 outline-none hover:bg-hover hover:text-foreground disabled:opacity-60 focus-visible:ring-2 focus-visible:ring-ring"
          >
            {view.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        </div>
      ) : null}
    </>
  );
};
