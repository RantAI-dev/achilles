import { useRef } from 'react';
import { useQueries } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  listAssetsPage,
  type AssetListQuery,
  type AssetResponse,
} from '../clients/workspace';
import { useWorkspaceQueryClient, workspaceKeys, workspaceReadRetry } from './workspaceKeys';
import { useWorkspaceSpaces } from './useWorkspaceSpaces';

/** Rows taken from each part of the Recent merge: My Drive, Shared with Me, and each Space. */
export const RECENT_PER_PART = 10;

/** Spaces consulted for Recent, in the order the server returns them. */
export const RECENT_SPACES = 20;

/** The search and type filter Recent forwards to every part. */
export interface RecentAssetsQuery {
  q?: string;
  kind?: string[];
}

/**
 * The merged Recent list: the first page of My Drive and Shared with Me plus the first page of
 * each of the first 20 Spaces, newest first and de-duplicated by asset id (one file can arrive
 * from two parts). A part that fails does not hide the rest: `hasPartialError` says so, and
 * `error` carries the first failure for the error line.
 */
export function useRecentWorkspaceAssets(
  query: RecentAssetsQuery,
  options?: { enabled?: boolean; spaceLimit?: number }
) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  const active = (options?.enabled ?? true) && canAccess('workspace');
  const spacesQuery = useWorkspaceSpaces({ enabled: options?.enabled });
  const spaceCount = Math.min(spacesQuery.data?.length ?? 0, RECENT_SPACES);
  const spaceIds = (spacesQuery.data ?? []).slice(0, options?.spaceLimit ?? RECENT_SPACES).map((s) => s.id);

  const parts = recentParts(query, spaceIds);

  const results = useQueries(
    {
      queries: parts.map((part) => ({
        queryKey: workspaceKeys.recentPart(epoch, part),
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          listAssetsPage(transport, part, null, RECENT_PER_PART, signal),
        enabled: active,
        retry: workspaceReadRetry(queryClient),
      })),
    },
    queryClient
  );

  // Callers memoize on this array, so it keeps its identity while every part answers with the
  // same data object; the query cache shares unchanged answers, and any changed field is new data.
  const pages = results.map((result) => result.data);
  const mergedRef = useRef<{ pages: typeof pages; assets: AssetResponse[] } | null>(null);
  const previous = mergedRef.current;
  if (
    !previous ||
    previous.pages.length !== pages.length ||
    pages.some((page, i) => page !== previous.pages[i])
  ) {
    mergedRef.current = { pages, assets: mergeNewestFirst(pages) };
  }
  const assets = mergedRef.current!.assets;

  const error =
    spacesQuery.error ?? results.find((result) => result.error)?.error ?? null;
  const hasPartialError = Boolean(
    spacesQuery.isError || results.some((result) => result.isError)
  );

  return {
    spaceCount,
    assets,
    isPending: active && (spacesQuery.isPending || results.some((r) => r.isPending)),
    isFetching:
      spacesQuery.isFetching || results.some((result) => result.isFetching),
    error,
    hasPartialError,
    refetch: () => {
      void spacesQuery.refetch();
      for (const result of results) void result.refetch();
    },
  };
}

/** The parts the Recent list reads: My Drive, Shared with Me, then each Space given. */
export function recentParts(query: RecentAssetsQuery, spaceIds: string[]): AssetListQuery[] {
  return [
    { view: 'my_drive', q: query.q, kind: query.kind, sort: '-updatedAt' },
    { view: 'shared_with_me', q: query.q, kind: query.kind, sort: '-updatedAt' },
    ...spaceIds.map(
      (spaceId): AssetListQuery => ({
        view: 'space',
        spaceId,
        q: query.q,
        kind: query.kind,
        sort: '-updatedAt',
      })
    ),
  ];
}

/** The parts' rows, newest first, each file once (one file can arrive from two parts). */
export function mergeNewestFirst(pages: ({ data: AssetResponse[] } | undefined)[]): AssetResponse[] {
  const byId = new Map<string, AssetResponse>();
  for (const page of pages) {
    for (const asset of page?.data ?? []) {
      if (!byId.has(asset.id)) byId.set(asset.id, asset);
    }
  }
  return [...byId.values()].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)
  );
}
