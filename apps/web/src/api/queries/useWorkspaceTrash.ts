import { useMutation, useQuery, type QueryClient } from '@tanstack/react-query';
import { useSession } from '../../auth/SessionContext';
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
import { isApiError, isRefused } from '../errors';
import {
  invalidateAssetReads,
  invalidateEmptyTrashReads,
  invalidateTrashReads,
  useWorkspaceQueryClient,
  workspaceKeys,
  workspaceReadRetry,
} from './workspaceKeys';

/**
 * The org's storage figures behind the quota bar. Guests get 403 from both doors, and
 * `canAccess('workspace')` is true for a guest, so the hook decides from the session role
 * itself: a guest session never calls `/storage`.
 */
export function useWorkspaceStorage(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const { me } = useSession();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useQuery<WorkspaceStorageResponse>(
    {
      queryKey: workspaceKeys.storage(epoch),
      queryFn: ({ signal }) => getWorkspaceStorage(transport, signal),
      enabled: (options?.enabled ?? true) && canAccess('workspace') && me?.organization.role !== 'guest',
      retry: workspaceReadRetry(queryClient),
    },
    queryClient
  );
}

/**
 * Someone else restored, purged or re-trashed the asset first (404, or 409 conflict), or access
 * changed (403): the lists on screen are stale, so reread them.
 */
function rereadWhenTrashMoved(queryClient: QueryClient, epoch: number): (error: unknown) => void {
  return (error) => {
    if (isRefused(error) || isApiError(error, 'conflict')) void invalidateAssetReads(queryClient, epoch);
  };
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
      onError: rereadWhenTrashMoved(queryClient, epoch),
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
      onError: rereadWhenTrashMoved(queryClient, epoch),
    },
    queryClient
  );
}

/** Empty Trash purges at most 500 at a time; `hasMore` says whether another call is needed, from `nextCursor` (null: from the top). */
export function useEmptyTrash() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: (cursor?: string | null) => emptyTrash(transport, cursor),
      onSuccess: () => invalidateEmptyTrashReads(queryClient, epoch),
    },
    queryClient
  );
}
