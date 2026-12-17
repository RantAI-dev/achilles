import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { useAccess } from '../AccessProvider';
import { isApiError } from '../errors';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  createShareLink,
  listShareLinksPage,
  openShareLink,
  revokeShareLink,
  updateShareLink,
  type CreateShareLinkRequest,
  type PatchShareLinkRequest,
} from '../clients/workspace';
import {
  invalidateAllShareLinkReads,
  invalidateShareLinkReads,
  useWorkspaceQueryClient,
  workspaceKeys,
} from './workspaceKeys';

/** Rows per share-link list page; the server's default page size, under its cap of 200. */
export const SHARE_LINK_PAGE_SIZE = 50;

/**
 * A 403 or 404 on the link list (the caller may not share, or cannot view the asset) is
 * final: retrying would only repeat the refusal. Other failures keep React Query's retries.
 */
function retryShareLinkList(failureCount: number, error: unknown): boolean {
  if (isApiError(error) && (error.status === 403 || error.status === 404)) return false;
  return failureCount < 3;
}

/** Pages of one asset's share links, newest first. `fetchNextPage` loads the next cursor. */
export function useWorkspaceShareLinks(assetId: string | null | undefined, options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('workspace');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  return useInfiniteQuery(
    {
      queryKey: workspaceKeys.shareLinkList(epoch, assetId ?? ''),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) => listShareLinksPage(transport, assetId!, pageParam, SHARE_LINK_PAGE_SIZE, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: retryShareLinkList,
      enabled: Boolean(assetId) && (options?.enabled ?? true) && canAccess('workspace'),
    },
    queryClient
  );
}

export function useCreateShareLink() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, body }: { assetId: string; body: CreateShareLinkRequest }) =>
        createShareLink(transport, assetId, body),
      onSuccess: (_data, { assetId }) => invalidateShareLinkReads(queryClient, epoch, assetId),
    },
    queryClient
  );
}

export function useUpdateShareLink() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, linkId, body }: { assetId: string; linkId: string; body: PatchShareLinkRequest }) =>
        updateShareLink(transport, assetId, linkId, body),
      onSuccess: (_data, { assetId }) => invalidateShareLinkReads(queryClient, epoch, assetId),
    },
    queryClient
  );
}

export function useRevokeShareLink() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ assetId, linkId }: { assetId: string; linkId: string }) =>
        revokeShareLink(transport, assetId, linkId),
      onSuccess: (_data, { assetId }) => invalidateShareLinkReads(queryClient, epoch, assetId),
    },
    queryClient
  );
}

/**
 * Opens a share link by its token. The token goes in the mutation body only: never a query
 * key, never a URL. A successful open refreshes the session's link lists.
 */
export function useOpenShareLink() {
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  return useMutation(
    {
      mutationFn: ({ token }: { token: string }) => openShareLink(transport, { token }),
      onSuccess: () => invalidateAllShareLinkReads(queryClient, epoch),
    },
    queryClient
  );
}
