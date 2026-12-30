import { useCallback, useEffect, useRef, useState } from 'react';

export interface AllPagesSource {
  data?: { pages: readonly ({ nextCursor?: string | null } | undefined)[] } | undefined;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => Promise<unknown>;
  refetch: () => Promise<unknown>;
}

export interface AllPagesState {
  /** True when a cursor repeated; callers must fail closed instead of showing partial rows. */
  repeatedCursor: boolean;
  /** Clears the cursor guard and restarts loading from the query's first page. */
  retry: () => void;
}

interface GuardState {
  key: string;
  requested: Set<string>;
  pending: { cursor: string; pageCount: number } | null;
  repeated: boolean;
}

/**
 * Sequentially drains an infinite query when the view needs a complete result set.
 * One cursor is requested at a time, and a repeated cursor stops instead of looping.
 */
export function useAllPages(
  source: AllPagesSource,
  enabled: boolean,
  resetKey: string,
): AllPagesState {
  const { data, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage, refetch } = source;
  const guard = useRef<GuardState>({
    key: resetKey,
    requested: new Set<string>(),
    pending: null,
    repeated: false,
  });
  const [repeatedCursor, setRepeatedCursor] = useState(false);

  const reset = useCallback((key: string) => {
    guard.current = { key, requested: new Set<string>(), pending: null, repeated: false };
    setRepeatedCursor(false);
  }, []);

  useEffect(() => {
    reset(resetKey);
  }, [reset, resetKey]);

  const pages = data?.pages ?? [];
  const pageCount = pages.length;
  const last = pages[pageCount - 1];
  const nextCursor = last?.nextCursor ?? null;

  useEffect(() => {
    if (!enabled) {
      if (
        guard.current.requested.size > 0 ||
        guard.current.repeated ||
        guard.current.pending !== null
      ) {
        reset(resetKey);
      }
      return;
    }
    if (guard.current.key !== resetKey) {
      guard.current = { key: resetKey, requested: new Set<string>(), pending: null, repeated: false };
      setRepeatedCursor(false);
    }
    if (guard.current.repeated) return;

    if (guard.current.pending) {
      if (isFetchingNextPage) return;
      if (guard.current.pending.pageCount !== pageCount) {
        const pending = guard.current.pending;
        guard.current.pending = null;
        if (hasNextPage && nextCursor === pending.cursor) {
          guard.current.repeated = true;
          setRepeatedCursor(true);
          return;
        }
      } else if (isFetchNextPageError) {
        return;
      } else {
        // The request was just started; wait for either fetching state or a new page.
        return;
      }
    }

    // A finished load forgets its cursors: a later refresh may grow the list past one of them again.
    if (data && !hasNextPage) guard.current.requested.clear();
    if (!data || !hasNextPage || isFetchingNextPage || isFetchNextPageError || !nextCursor) return;
    if (guard.current.requested.has(nextCursor)) {
      guard.current.repeated = true;
      setRepeatedCursor(true);
      return;
    }
    guard.current.requested.add(nextCursor);
    guard.current.pending = { cursor: nextCursor, pageCount };
    void fetchNextPage().catch(() => undefined);
  }, [
    data,
    enabled,
    fetchNextPage,
    hasNextPage,
    isFetchNextPageError,
    isFetchingNextPage,
    nextCursor,
    pageCount,
    reset,
    resetKey,
  ]);

  const retry = useCallback(() => {
    guard.current = { key: resetKey, requested: new Set<string>(), pending: null, repeated: false };
    setRepeatedCursor(false);
    void refetch().catch(() => undefined);
  }, [refetch, resetKey]);

  return { repeatedCursor, retry };
}
