import { useEffect } from 'react';
import type { Query, QueryClient } from '@tanstack/react-query';
import { isApiError, isRefused } from '../../../api/errors';

/** How old shown Work may become before it is read again: the open item, and any open list or page. */
export const LIVE_REFRESH_MS = { item: 15_000, page: 30_000 } as const;
export type LiveKind = keyof typeof LIVE_REFRESH_MS;

const TICK_MS = 1_000;
/** One return to the tab fires both `visibilitychange` and `focus`, and they are one read. */
const RETURN_GAP_MS = 5_000;
/** A dialog keeps the versions it opened with, so a change made meanwhile is refused, not overwritten. */
const OPEN_DIALOG = '[role="dialog"], [role="alertdialog"]';

/** What may still be shown: nothing once access was refused; any other failed read keeps it. */
export function readable<T>(query: { isError: boolean; error: unknown; data: T | undefined }): T | undefined {
  return query.isError && isRefused(query.error) ? undefined : query.data;
}

const attempted = new WeakMap<Query, number>();
const reading = new Set<Query>();
let dragging = false;

/** A long list costs one request per page, so it waits longer: at most two pages per period on average. */
function periodsFor(data: unknown): number {
  const pages = Array.isArray(data)
    ? Math.ceil(data.length / 50)
    : ((data as { pages?: unknown[] } | null)?.pages?.length ?? 1);
  return Math.max(1, Math.ceil(pages / 2));
}

async function reread(client: QueryClient, query: Query) {
  reading.add(query);
  try {
    await client.refetchQueries(
      { queryKey: query.queryKey, exact: true },
      { throwOnError: true, cancelRefetch: false },
    );
  } catch (error) {
    // What is shown stays unmarked after a failed read; only lost access may change the screen.
    const refused = isRefused(error) || (isApiError(error) && error.status === 401);
    if (!refused && query.state.status === 'error' && query.state.data !== undefined) {
      client.setQueryData(query.queryKey, (data: unknown) => data, { updatedAt: query.state.dataUpdatedAt });
    }
  } finally {
    reading.delete(query);
  }
}

/** Reads again what is due. `returned`: the reader just came back, so short lists do not wait. */
export function refreshLiveWork(client: QueryClient, { now = Date.now(), returned = false } = {}): void {
  if (document.visibilityState === 'hidden' || dragging || client.isMutating() > 0) return;
  if (document.querySelector(OPEN_DIALOG)) return;
  for (const query of client.getQueryCache().findAll({ type: 'active' })) {
    const kind = query.meta?.live as LiveKind | undefined;
    if (!kind || query.state.data === undefined || query.state.fetchStatus !== 'idle' || query.isDisabled()) continue;
    const periods = periodsFor(query.state.data) - (returned ? 1 : 0);
    const last = Math.max(query.state.dataUpdatedAt, attempted.get(query) ?? 0);
    if (now - last < Math.max(periods * LIVE_REFRESH_MS[kind], RETURN_GAP_MS)) continue;
    attempted.set(query, now);
    void reread(client, query);
  }
}

function start(client: QueryClient): () => void {
  const tick = () => refreshLiveWork(client);
  const back = () => refreshLiveWork(client, { returned: true });
  const dragStart = () => {
    dragging = true;
    // A read already on its way could reorder the list under the pointer.
    for (const query of reading) {
      attempted.delete(query);
      void client.cancelQueries({ queryKey: query.queryKey, exact: true });
    }
  };
  const dragDone = () => { dragging = false; };
  const timer = setInterval(tick, TICK_MS);
  window.addEventListener('focus', back);
  document.addEventListener('visibilitychange', back);
  document.addEventListener('dragstart', dragStart, true);
  // A source removed mid-drag never gets `dragend`; the next press also ends the drag.
  const done = ['dragend', 'drop', 'pointerdown'] as const;
  done.forEach((name) => document.addEventListener(name, dragDone, true));
  return () => {
    clearInterval(timer);
    window.removeEventListener('focus', back);
    document.removeEventListener('visibilitychange', back);
    document.removeEventListener('dragstart', dragStart, true);
    done.forEach((name) => document.removeEventListener(name, dragDone, true));
    dragging = false;
  };
}

const running = new WeakMap<QueryClient, { users: number; stop: () => void }>();

/** Spread into a query that must follow other people's changes. One timer serves each client. */
export function useLiveRefresh(kind: LiveKind, client: QueryClient) {
  useEffect(() => {
    const entry = running.get(client) ?? { users: 0, stop: start(client) };
    entry.users += 1;
    running.set(client, entry);
    return () => {
      entry.users -= 1;
      if (entry.users > 0) return;
      entry.stop();
      running.delete(client);
    };
  }, [client]);
  return { meta: { live: kind }, refetchOnWindowFocus: false } as const;
}
