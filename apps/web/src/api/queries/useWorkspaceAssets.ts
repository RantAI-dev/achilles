import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  createAsset,
  duplicateAsset,
  getAsset,
  listAssetsPage,
  moveAsset,
  renameAsset,
  starAsset,
  unstarAsset,
  updateAssetAiExclusion,
  type AssetListQuery,
  type AssetResponse,
  type CreateAssetRequest,
  type DuplicateAssetRequest,
  type MoveAssetRequest,
  type UpdateAiExclusionRequest,
  type PatchAssetRequest,
} from '../clients/workspace';
import { invalidateAssetReads, useWorkspaceQueryClient, workspaceKeys, workspaceReadRetry } from './workspaceKeys';

/** Rows per asset list page; the server's default page size, under its cap of 100. */
export const ASSET_PAGE_SIZE = 50;

/** Pages of one asset list. `fetchNextPage` loads the next cursor; the key is the whole query. */
export function useWorkspaceAssets(query: AssetListQuery, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useInfiniteQuery(
    {
      queryKey: workspaceKeys.assetList(epoch, query),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        listAssetsPage(transport, query, pageParam, ASSET_PAGE_SIZE, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

export function useWorkspaceAsset(assetId: string | null | undefined, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<AssetResponse>(
    {
      queryKey: workspaceKeys.asset(epoch, assetId ?? ''),
      queryFn: ({ signal }) => getAsset(transport, assetId!, signal),
      enabled: Boolean(assetId) && (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

export function useCreateAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (body: CreateAssetRequest) => createAsset(transport, body),
      onSuccess: () => invalidateAssetReads(queryClient, epoch),
    },
    queryClient
  );
}

export function useRenameAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, body }: { assetId: string; body: PatchAssetRequest }) =>
        renameAsset(transport, assetId, body),
      onSuccess: () => invalidateAssetReads(queryClient, epoch),
    },
    queryClient
  );
}

export function useUpdateAssetAiExclusion() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, body }: { assetId: string; body: UpdateAiExclusionRequest }) =>
        updateAssetAiExclusion(transport, assetId, body),
      onSuccess: () => invalidateAssetReads(queryClient, epoch),
    },
    queryClient
  );
}

export function useDuplicateAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, body }: { assetId: string; body: DuplicateAssetRequest }) =>
        duplicateAsset(transport, assetId, body),
      onSuccess: () => invalidateAssetReads(queryClient, epoch),
    },
    queryClient
  );
}

/** A move changes the source and destination lists, which all sit under the asset prefix. */
export function useMoveAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, body }: { assetId: string; body: MoveAssetRequest }) =>
        moveAsset(transport, assetId, body),
      onSuccess: () => invalidateAssetReads(queryClient, epoch),
    },
    queryClient
  );
}

export function useStarAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (assetId: string) => starAsset(transport, assetId),
      onSuccess: () => invalidateAssetReads(queryClient, epoch),
    },
    queryClient
  );
}

export function useUnstarAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (assetId: string) => unstarAsset(transport, assetId),
      onSuccess: () => invalidateAssetReads(queryClient, epoch),
    },
    queryClient
  );
}
