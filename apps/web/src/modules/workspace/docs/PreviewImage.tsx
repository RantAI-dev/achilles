import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getAssetImageDownload } from '../../../api/clients/workspaceFiles';
import { useWorkspaceQueryClient, workspaceKeys, workspaceReadRetry } from '../../../api/queries/workspaceKeys';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useNearViewport } from '../../../lib/useNearViewport';
import { useMediaSrc } from '../drive/FilePreview';
import { INLINE_URL_GC_MS, INLINE_URL_STALE_MS } from '../drive/useInlineFileUrl';

const BLOB_PREFIX = '/v1/blobs/';

/** The signed URL of one image of the document, minted once the image is near the viewport. */
function useImageDownload(assetId: string, blobId: string, enabled: boolean) {
  const transport = useFeatureTransport('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useQuery(
    {
      queryKey: workspaceKeys.fileUrl(epoch, assetId, blobId, null, 'inline', 'image'),
      queryFn: ({ signal }) => getAssetImageDownload(transport, assetId, blobId, signal),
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

interface PreviewImageProps {
  assetId: string;
  /** The document's blob reference, `/v1/blobs/{id}`. */
  src: string;
  alt: string | null;
  title: string | null;
  width: number | null;
  height: number | null;
}

/** One image of a version: a box of its size while it loads, its alt text when it cannot. */
export const PreviewImage: React.FC<PreviewImageProps> = ({ assetId, src, alt, title, width, height }) => {
  const { ref, near } = useNearViewport<HTMLDivElement>('240px');
  const download = useImageDownload(assetId, src.slice(BLOB_PREFIX.length), near);
  const [broken, setBroken] = useState(false);
  const shown = useMediaSrc(download.data?.url ?? null, download.data?.contentType ?? 'image/png', () => setBroken(true));
  const box: React.CSSProperties = {
    width: width ?? '100%',
    maxWidth: '100%',
    aspectRatio: width && height ? `${width} / ${height}` : '16 / 9',
  };

  if (broken || download.isError) {
    return (
      <div
        role="img"
        aria-label={alt || 'Image not available'}
        style={box}
        className="flex min-h-16 items-center justify-center rounded-md border border-border bg-muted/40 p-3 text-center text-xs text-muted-foreground"
      >
        {alt || 'Image not available'}
      </div>
    );
  }
  return (
    <div ref={ref}>
      {shown ? (
        <img
          src={shown}
          alt={alt ?? ''}
          title={title ?? undefined}
          width={width ?? undefined}
          height={height ?? undefined}
          onError={() => setBroken(true)}
          className="h-auto max-w-full rounded-md"
        />
      ) : (
        <div role="img" aria-label={alt || 'Loading image'} style={box} className="rounded-md bg-muted/60" />
      )}
    </div>
  );
};
