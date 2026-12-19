import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import {
  useWorkspaceQueryClient,
  workspaceKeys,
  workspaceReadRetry,
} from '../../../api/queries/workspaceKeys';
import { getAssetDownload, type FileDownloadResponse } from '../../../api/clients/workspaceFiles';
import { useNearViewport } from '../../../lib/useNearViewport';
import { useMediaSrc } from './FilePreview';
import { INLINE_URL_GC_MS, INLINE_URL_STALE_MS } from './useInlineFileUrl';

/**
 * One grid card's thumbnail URL, minted only once the card is near the viewport and cached under
 * the thumbnail variant and the file version the list row names, so a replaced file mints a new
 * picture instead of keeping the old version's cached URL (a server that names no version keeps
 * today's unversioned key). A refused mint is final here: unlike the open file's previews, a grid
 * card must not re-read its asset when its thumbnail is refused, or every refused card would
 * re-read at once.
 */
function useThumbnailDownload(assetId: string, versionId: string | null, enabled: boolean) {
  const transport = useFeatureTransport('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useQuery<FileDownloadResponse>(
    {
      queryKey: workspaceKeys.fileUrl(epoch, assetId, versionId, null, 'inline', 'thumbnail'),
      queryFn: () => getAssetDownload(transport, assetId, { variant: 'thumbnail', disposition: 'inline' }),
      enabled,
      retry: workspaceReadRetry(queryClient),
      staleTime: INLINE_URL_STALE_MS,
      gcTime: INLINE_URL_GC_MS,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    queryClient,
  );
}

interface DriveGridThumbnailProps {
  assetId: string;
  /** The current file version the list row names, or null when the server names none. */
  versionId: string | null;
  /** The file's declared type, the media type when the mint's answer carries none better. */
  contentType: string;
  /** Shown until the thumbnail loads, and for good when it cannot: the card's type icon. */
  fallback: ReactNode;
}

/**
 * A Drive file card's browser thumbnail in its fixed stage box: the image fills the box, so the
 * card keeps its height while the thumbnail loads and when the type icon stands in for it. The
 * file name is already on the card, so the image is decorative. An image that fails to load
 * (an expired signed URL) re-mints exactly once; a second failure shows the type icon.
 */
export const DriveGridThumbnail: React.FC<DriveGridThumbnailProps> = ({ assetId, versionId, contentType, fallback }) => {
  // Mints start slightly ahead of the viewport, as the voice waveform's download does, so a card
  // scrolling in usually shows its thumbnail at once; cards far below never mint at all.
  const { ref, near } = useNearViewport<HTMLDivElement>('240px');
  const mint = useThumbnailDownload(assetId, versionId, near);
  const [failed, setFailed] = useState(false);
  const retriedRef = useRef(false);

  useEffect(() => {
    retriedRef.current = false;
    setFailed(false);
  }, [assetId, versionId]);

  const handleLoadFailure = () => {
    if (retriedRef.current) {
      setFailed(true);
      return;
    }
    retriedRef.current = true;
    const shown = mint.data?.url;
    // A re-mint within the same second signs the same URL, and a refused re-mint leaves the
    // shown URL in place: either way the element reloads nothing and fires no second error,
    // so the icon has to come from here, as the file preview does.
    void mint.refetch().then((res) => {
      if (res.isError || res.data?.url === shown) setFailed(true);
    });
  };

  const src = useMediaSrc(mint.data?.url ?? null, mint.data?.contentType ?? contentType, handleLoadFailure);

  return (
    <div ref={ref} data-drive-thumbnail={assetId} className="absolute inset-0">
      {src !== null && !failed ? (
        <img src={src} alt="" className="h-full w-full object-cover" onError={handleLoadFailure} />
      ) : (
        fallback
      )}
    </div>
  );
};
