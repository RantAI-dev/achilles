import { useCallback, useEffect, useMemo } from 'react';
import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import { isWorkRefused } from './api';
import type { WorkItemApprovalLink } from '../../../../api/clients/work/delivery';
import type {
  MentionCandidatePage,
  WorkCommentPage,
  WorkHistoryPage,
  WorkItemDetail,
  WorkItemSummary,
} from '../../../../api/clients/work/items';
import { buildListQuery, type WorkFilterState, type WorkListContext, type WorkSort } from './types';
import {
  useWorkClients,
  useWorkQueryClient,
  useWorkScope,
  workKeys,
  workReadRetry,
} from './api';

import { useLiveRefresh } from '../liveRefresh';

const PAGE_LIMIT = 50;

export function flattenPages<T>(pages: readonly ({ data: T[] } | undefined)[]): T[] {
  const seen = new Set<string>();
  const rows: T[] = [];
  for (const page of pages) {
    for (const row of page?.data ?? []) {
      const id = (row as { id?: string }).id;
      if (id === undefined) {
        rows.push(row);
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
  }
  return rows;
}

export function useWorkItemsList(
  context: WorkListContext,
  filters: WorkFilterState,
  sort: WorkSort,
) {
  const { items } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  const query = useMemo(
    () => buildListQuery(filters, context, sort, scope.userId),
    [
      filters,
      sort,
      scope.userId,
      context.projectId,
      context.productId,
      context.teamId,
      context.mine,
    ],
  );
  const live = useLiveRefresh('page', queryClient);
  return useInfiniteQuery(
    {
      ...live,
      queryKey: workKeys.list(scope, query),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        items.listWorkItems({ ...query, cursor: pageParam ?? undefined }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

export function useWorkItemDetail(itemId: string | null) {
  const { items } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  const live = useLiveRefresh('item', queryClient);
  return useQuery(
    {
      ...live,
      queryKey: workKeys.detail(scope, itemId ?? ''),
      queryFn: ({ signal }) => items.getWorkItem(itemId!, signal),
      enabled: Boolean(itemId),
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

export function useWorkProjects() {
  const { contexts } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  return useInfiniteQuery(
    {
      queryKey: workKeys.projects(scope),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        contexts.listProjects({ limit: PAGE_LIMIT, cursor: pageParam ?? undefined }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

export function useWorkProducts() {
  const { contexts } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  return useInfiniteQuery(
    {
      queryKey: workKeys.products(scope),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        contexts.listProducts({ limit: PAGE_LIMIT, cursor: pageParam ?? undefined }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

export function useWorkComments(itemId: string, enabled: boolean) {
  const { items } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  const live = useLiveRefresh('item', queryClient);
  return useInfiniteQuery(
    {
      ...live,
      queryKey: workKeys.comments(scope, itemId),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        items.listWorkItemComments(
          itemId,
          { limit: PAGE_LIMIT, cursor: pageParam ?? undefined },
          signal,
        ) as Promise<WorkCommentPage>,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

export function useWorkMentionCandidates(itemId: string, q: string | null) {
  const { items } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  const query = useInfiniteQuery(
    {
      queryKey: workKeys.mentionCandidates(scope, itemId, q ?? ''),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        items.listWorkItemMentionCandidates(
          itemId,
          { q: q ?? '', limit: PAGE_LIMIT, cursor: pageParam ?? undefined },
          signal,
        ) as Promise<MentionCandidatePage>,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: q !== null,
      retry: workReadRetry(queryClient),
      networkMode: 'always',
      refetchOnWindowFocus: false,
      gcTime: 30_000,
    },
    queryClient,
  );
  const people = useMemo(() => query.data?.pages.flatMap((page) => page.data) ?? [], [query.data]);
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (q !== null && hasNextPage && !isFetching && !isError && people.length < PAGE_LIMIT) {
      void fetchNextPage();
    }
  }, [q, hasNextPage, isFetching, isError, people.length, fetchNextPage]);
  return {
    people: q === null ? [] : people,
    loading: q !== null && !isError && (query.isPending || (people.length === 0 && Boolean(hasNextPage))),
  };
}

export function useWorkHistory(itemId: string, enabled: boolean) {
  const { items } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  const live = useLiveRefresh('item', queryClient);
  return useInfiniteQuery(
    {
      ...live,
      queryKey: workKeys.history(scope, itemId),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        items.listWorkItemHistory(
          itemId,
          { limit: PAGE_LIMIT, cursor: pageParam ?? undefined },
          signal,
        ) as Promise<WorkHistoryPage>,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

export interface WorkRef {
  id: string;
  available: boolean;
  loading?: boolean;
  key?: string;
  title?: string;
  typeKey?: string;
  category?: string;
}

/**
 * Resolves referenced item ids (parent, children, blockers, blocking items) from the loaded
 * summaries first and asks the server only for the ids missing from that page.
 */
export function useResolvedWorkRefs(ids: readonly (string | null | undefined)[], loaded: readonly WorkItemSummary[]) {
  const { items } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();

  const loadedMap = useMemo(() => {
    const map = new Map<string, WorkRef>();
    for (const row of loaded) {
      map.set(row.id, {
        id: row.id,
        available: true,
        key: row.key,
        title: row.title,
        typeKey: row.typeKey,
        category: row.category,
      });
    }
    return map;
  }, [loaded]);

  const missingKey = useMemo(() => {
    const missing = new Set<string>();
    for (const raw of ids) {
      if (raw && !loadedMap.has(raw)) missing.add(raw);
    }
    return [...missing].sort().join(',');
  }, [ids, loadedMap]);

  const missing = useMemo(
    () => (missingKey ? missingKey.split(',') : []),
    [missingKey],
  );

  const results = useQueries(
    {
      queries: missing.map((id) => ({
        queryKey: workKeys.detail(scope, id),
        queryFn: ({ signal }: { signal: AbortSignal }) => items.getWorkItem(id, signal),
        retry: workReadRetry(queryClient),
        staleTime: 15_000,
      })),
    },
    queryClient,
  );

  const refs = useMemo(() => {
    const map = new Map(loadedMap);
    const pending = new Set<string>();
    missing.forEach((id, index) => {
      const result = results[index];
      // A refetch that is refused keeps the old data in the cache; do not name that item again.
      const refused = result?.isError && isWorkRefused(result.error);
      const detail = refused ? undefined : (result?.data as WorkItemDetail | undefined);
      if (detail) {
        map.set(id, {
          id,
          available: true,
          key: detail.key,
          title: detail.title,
          typeKey: detail.typeKey,
          category: detail.category,
        });
        return;
      }
      if (result?.isPending) pending.add(id);
    });
    return { map, pending };
  }, [loadedMap, missing, results]);

  return useCallback(
    (id: string | null | undefined): WorkRef | undefined => {
      if (!id) return undefined;
      const found = refs.map.get(id);
      if (found) return found;
      return { id, available: false, loading: refs.pending.has(id) };
    },
    [refs],
  );
}

export function useWorkApprovals(itemId: string, enabled = true) {
  const { delivery } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  return useQuery(
    {
      queryKey: workKeys.approvals(scope, itemId),
      queryFn: async ({ signal }) => {
        const page = await delivery.listWorkApprovalRequests(itemId, { limit: 100 }, signal);
        return page.data as WorkItemApprovalLink[];
      },
      enabled: enabled && Boolean(itemId),
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}
