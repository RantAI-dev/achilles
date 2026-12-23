import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { isRefused } from '../../../api/errors';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys, workspaceReadRetry } from '../../../api/queries/workspaceKeys';
import type { DownloadDisposition } from '../../../api/clients/workspaceFiles';
import { parseExpiryMs } from '../../../lib/mediaRenewal/useMediaRenewal';
import { invalidateAssetRead } from './useAssetRecheck';
import type { MintFileDownload } from './useAssetDownload';

// A file's cached link stops being reused this long before it expires (`expiresAt` from the server).
const INLINE_URL_EXPIRY_MARGIN_MS = 60_000;
// The thumbnail and Docs image caches: a signed URL lives 300 s, so each is fresh for 240 s. An entry
// no view uses is dropped after 300 s rather than shown again expired.
export const INLINE_URL_STALE_MS = 240_000;
export const INLINE_URL_GC_MS = 300_000;

export interface InlineFileLink {
  url: string;
  expiresAt: number;
}

export interface InlineFileKey {
  assetId: string;
  versionId: string | null;
  shareLinkId: string | null;
}

/**
 * The cache entry of one Drive file's link in one disposition, per file, version and share link.
 * The signal is not passed on, so leaving the view does not cancel the mint.
 */
export function inlineFileLinkOptions(
  queryClient: QueryClient,
  epoch: number,
  key: InlineFileKey,
  mint: MintFileDownload,
  disposition: DownloadDisposition = 'inline'
) {
  return queryOptions({
    queryKey: workspaceKeys.fileUrl(epoch, key.assetId, key.versionId, key.shareLinkId, disposition),
    queryFn: async (): Promise<InlineFileLink> => {
      try {
        const target = await mint(disposition);
        return { url: target.url, expiresAt: parseExpiryMs(target.expiresAt) };
      } catch (err) {
        // A refused mint may mean access was lost: the open file's read decides whether the
        // file stays open (a refused re-read closes the preview) or this mint alone failed.
        if (isRefused(err)) void invalidateAssetRead(queryClient, epoch, key.assetId);
        throw err;
      }
    },
    // The app client would otherwise retry a refused mint three times, and each attempt
    // re-reads the asset above; a refusal is final, a 500 keeps the usual retries.
    retry: workspaceReadRetry(queryClient),
    staleTime: (query) => {
      const link = query.state.data;
      return link ? Math.max(0, link.expiresAt - INLINE_URL_EXPIRY_MARGIN_MS - query.state.dataUpdatedAt) : 0;
    },
    gcTime: INLINE_URL_GC_MS,
  });
}

const urlOf = (link: InlineFileLink) => link.url;

/**
 * The URL of one Drive file in one disposition, minted once and cached: the previews share the
 * entry, and a reopen while the link is fresh mints nothing. PDF uses `attachment`, the only
 * disposition the server signs for it; the rest use the default `inline`.
 */
export function useInlineFileUrl(
  key: InlineFileKey,
  mint: MintFileDownload,
  enabled = true,
  disposition: DownloadDisposition = 'inline'
) {
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useQuery(
    {
      ...inlineFileLinkOptions(queryClient, epoch, key, mint, disposition),
      select: urlOf,
      enabled,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    queryClient,
  );
}
