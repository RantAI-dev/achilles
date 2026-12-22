import { useQuery } from '@tanstack/react-query';
import { isRefused } from '../../../api/errors';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys, workspaceReadRetry } from '../../../api/queries/workspaceKeys';
import type { DownloadDisposition } from '../../../api/clients/workspaceFiles';
import { invalidateAssetRead } from './useAssetRecheck';
import type { MintFileDownload } from './useAssetDownload';

// A signed URL lives 300 s: the cached one is fresh for 240 s, and an entry no view uses is dropped
// after 300 s rather than shown again expired (an expired one still gets the preview's one retry).
export const INLINE_URL_STALE_MS = 240_000;
export const INLINE_URL_GC_MS = 300_000;

export interface InlineFileKey {
  assetId: string;
  versionId: string | null;
  shareLinkId: string | null;
}

/**
 * The URL of one Drive file in one disposition, minted once and cached per file, version, link
 * and disposition: the previews share the entry, and a reopen within the stale window mints
 * nothing. The signal is not passed on, so leaving the view does not cancel the mint. PDF uses
 * `attachment`, the only disposition the server signs for it; the rest use the default `inline`.
 */
export function useInlineFileUrl(
  key: InlineFileKey,
  mint: MintFileDownload,
  enabled = true,
  disposition: DownloadDisposition = 'inline'
) {
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useQuery<string>(
    {
      queryKey: workspaceKeys.fileUrl(epoch, key.assetId, key.versionId, key.shareLinkId, disposition),
      queryFn: async () => {
        try {
          return (await mint(disposition)).url;
        } catch (err) {
          // A refused mint may mean access was lost: the open file's read decides whether the
          // file stays open (a refused re-read closes the preview) or this mint alone failed.
          if (isRefused(err)) void invalidateAssetRead(queryClient, epoch, key.assetId);
          throw err;
        }
      },
      enabled,
      // The app client would otherwise retry a refused mint three times, and each attempt
      // re-reads the asset above; a refusal is final, a 500 keeps the usual retries.
      retry: workspaceReadRetry(queryClient),
      staleTime: INLINE_URL_STALE_MS,
      gcTime: INLINE_URL_GC_MS,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    queryClient,
  );
}
