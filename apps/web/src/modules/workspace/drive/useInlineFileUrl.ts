import { useQuery } from '@tanstack/react-query';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient, workspaceKeys } from '../../../api/queries/workspaceKeys';
import type { MintFileDownload } from './useAssetDownload';

// A signed URL lives 300 s: the cached one is fresh for 240 s, and an entry no view uses is dropped
// after 300 s rather than shown again expired (an expired one still gets the preview's one retry).
const INLINE_URL_STALE_MS = 240_000;
const INLINE_URL_GC_MS = 300_000;

export interface InlineFileKey {
  assetId: string;
  versionId: string | null;
  shareLinkId: string | null;
}

/**
 * The inline URL of one Drive file, minted once and cached per file, version and link: image,
 * video, audio and text previews share the entry, and a reopen within the stale window mints
 * nothing. The signal is not passed on, so leaving the view does not cancel the mint.
 */
export function useInlineFileUrl(key: InlineFileKey, mint: MintFileDownload, enabled = true) {
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useQuery<string>(
    {
      queryKey: workspaceKeys.fileUrl(epoch, key.assetId, key.versionId, key.shareLinkId),
      queryFn: async () => (await mint('inline')).url,
      enabled,
      staleTime: INLINE_URL_STALE_MS,
      gcTime: INLINE_URL_GC_MS,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    queryClient,
  );
}
