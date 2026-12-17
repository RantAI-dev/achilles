import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { isApiError } from '../errors';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  createGrant,
  listGrantsPage,
  removeGrant,
  updateGrant,
  type CreateGrantRequest,
  type PatchGrantRequest,
} from '../clients/workspace';
import { invalidateAssetReads, invalidateGrantReads, useWorkspaceQueryClient, workspaceKeys } from './workspaceKeys';

/** Rows per grant list page; the server's default page size, under its cap of 200. */
export const GRANT_PAGE_SIZE = 50;

/**
 * A 403 or 404 on the grant list (the caller may not share, or cannot view the asset) is
 * final: retrying would only repeat the refusal. Other failures keep React Query's retries.
 */
function retryGrantList(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && (error.status === 403 || error.status === 404)) return false;
  return failureCount < 3;
}

/** Pages of one asset's grants, newest first. `fetchNextPage` loads the next cursor. */
export function useWorkspaceGrants(assetId: string | null | undefined, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useInfiniteQuery(
    {
      queryKey: workspaceKeys.grantList(epoch, assetId ?? ''),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) => listGrantsPage(transport, assetId!, pageParam, GRANT_PAGE_SIZE, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: retryGrantList,
      enabled: Boolean(assetId) && (options?.enabled ?? true) && canAccess('workspace'),
    },
    queryClient
  );
}

export function useCreateGrant() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, body }: { assetId: string; body: CreateGrantRequest }) => createGrant(transport, assetId, body),
      onSuccess: (_data, { assetId }) => invalidateGrantReads(queryClient, epoch, assetId),
    },
    queryClient
  );
}

export function useUpdateGrant() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, grantId, body }: { assetId: string; grantId: string; body: PatchGrantRequest }) =>
        updateGrant(transport, assetId, grantId, body),
      onSuccess: (_data, { assetId }) => invalidateGrantReads(queryClient, epoch, assetId),
    },
    queryClient
  );
}

/**
 * Removes one grant. `leaving` is removing the caller's own grant: that also ends their
 * access, so the asset and its lists refresh with the grant list.
 */
export function useRemoveGrant() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, grantId }: { assetId: string; grantId: string; leaving?: boolean }) =>
        removeGrant(transport, assetId, grantId),
      onSuccess: (_data, { assetId, leaving }) =>
        leaving
          ? Promise.all([invalidateGrantReads(queryClient, epoch, assetId), invalidateAssetReads(queryClient, epoch)])
          : invalidateGrantReads(queryClient, epoch, assetId),
    },
    queryClient
  );
}
