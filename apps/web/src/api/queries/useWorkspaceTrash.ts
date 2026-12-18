import { useMutation, useQuery } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import {
  emptyTrash,
  getWorkspaceStorage,
  purgeAsset,
  restoreAsset,
  trashAsset,
  type WorkspaceStorageResponse,
} from '../clients/workspace';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  invalidateEmptyTrashReads,
  invalidateTrashReads,
  useWorkspaceQueryClient,
  workspaceKeys,
  workspaceReadRetry,
} from './workspaceKeys';

/**
 * The org's storage figures behind the quota bar. Guests get 403 from both doors, so a guest
 * caller passes `enabled: false` (with `canAccess('workspace')`, as the rooms reads do).
 */
export function useWorkspaceStorage(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<WorkspaceStorageResponse>(
    {
      queryKey: workspaceKeys.storage(epoch),
      queryFn: ({ signal }) => getWorkspaceStorage(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('workspace'),
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

/** Trashing moves the asset out of every list but Trash, and its bytes into the trash partition. */
export function useTrashAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (assetId: string) => trashAsset(transport, assetId),
      onSuccess: () => invalidateTrashReads(queryClient, epoch),
    },
    queryClient
  );
}

/** Restoring moves the asset back into its lists and its bytes back to the active partition. */
export function useRestoreAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (assetId: string) => restoreAsset(transport, assetId),
      onSuccess: () => invalidateTrashReads(queryClient, epoch),
    },
    queryClient
  );
}

/** Purging also drops the file's cached signed inline URLs, so none outlives it. */
export function usePurgeAsset() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (assetId: string) => purgeAsset(transport, assetId),
      onSuccess: (_data, assetId) => invalidateTrashReads(queryClient, epoch, assetId),
    },
    queryClient
  );
}

/** Empty Trash purges at most 500 at a time; `hasMore` says whether another call is needed. */
export function useEmptyTrash() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: () => emptyTrash(transport),
      onSuccess: () => invalidateEmptyTrashReads(queryClient, epoch),
    },
    queryClient
  );
}
