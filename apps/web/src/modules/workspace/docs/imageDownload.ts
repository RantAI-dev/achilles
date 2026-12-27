// The cache entry of one image's signed address: of a Doc, of a version of one, or of a deck.
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import type { Transport } from '../../../api/http';
import { getAssetImageDownload } from '../../../api/clients/workspaceFiles';
import { workspaceKeys, workspaceReadRetry } from '../../../api/queries/workspaceKeys';
import { INLINE_URL_GC_MS, INLINE_URL_STALE_MS } from '../drive/useInlineFileUrl';

export function imageDownloadOptions(queryClient: QueryClient, transport: Transport, epoch: number, assetId: string, blobId: string) {
  return queryOptions({
    queryKey: workspaceKeys.fileUrl(epoch, assetId, blobId, null, 'inline', 'image'),
    queryFn: ({ signal }) => getAssetImageDownload(transport, assetId, blobId, signal),
    retry: workspaceReadRetry(queryClient),
    staleTime: INLINE_URL_STALE_MS,
    gcTime: INLINE_URL_GC_MS,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
