import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import { getAsset, type AssetResponse } from '../../../api/clients/workspace';
import { isRefused } from '../../../api/errors';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys, workspaceReadRetry } from '../../../api/queries/workspaceKeys';

export interface LinkedAssetEntry {
  asset: AssetResponse | null;
  locked: boolean;
  isPending: boolean;
}

/** Loads workspace asset metadata for linked file/document ids so lists show type, size, owner and lock state. */
export function useLinkedWorkspaceAssets(
  assetIds: readonly string[],
  enabled: boolean,
): Map<string, LinkedAssetEntry> {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const active = enabled && canAccess('workspace');

  const uniqueIds = useMemo(() => [...new Set(assetIds.filter(Boolean))], [assetIds]);

  const results = useQueries(
    {
      queries: uniqueIds.map((assetId) => ({
        queryKey: workspaceKeys.asset(epoch, assetId),
        queryFn: ({ signal }: { signal: AbortSignal }) => getAsset(transport, assetId, signal),
        enabled: active,
        retry: workspaceReadRetry(queryClient),
      })),
    },
    queryClient,
  );

  return useMemo(() => {
    const map = new Map<string, LinkedAssetEntry>();
    uniqueIds.forEach((assetId, index) => {
      const result = results[index];
      if (!result) return;
      const locked = Boolean(result.isError && isRefused(result.error));
      map.set(assetId, {
        asset: result.data ?? null,
        locked,
        isPending: result.isPending,
      });
    });
    return map;
  }, [uniqueIds, results]);
}
