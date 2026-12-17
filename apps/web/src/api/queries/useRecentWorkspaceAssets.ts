import { useMemo } from 'react';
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
  options?: { enabled?: boolean }
) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  const active = (options?.enabled ?? true) && canAccess('workspace');
  const spacesQuery = useWorkspaceSpaces({ enabled: options?.enabled });
  const spaceIds = (spacesQuery.data ?? []).slice(0, RECENT_SPACES).map((s) => s.id);

  const parts: AssetListQuery[] = [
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

  const byId = new Map<string, AssetResponse>();
  for (const result of results) {
    for (const asset of result.data?.data ?? []) {
      if (!byId.has(asset.id)) byId.set(asset.id, asset);
    }
  }
  const merged = [...byId.values()].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)
  );
  // Callers memoize on this array, so it keeps its identity while no part's rows changed.
  const signature = merged
    .map(
      (a) =>
        `${a.id}:${a.updatedAt}:${a.title}:${a.kind}:${a.owner.displayName}:${a.space?.name ?? ''}`
    )
    .join('|');
  const assets = useMemo(() => merged, [signature]);

  const error =
    spacesQuery.error ?? results.find((result) => result.error)?.error ?? null;
  const hasPartialError = Boolean(
    spacesQuery.isError || results.some((result) => result.isError)
  );

  return {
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
