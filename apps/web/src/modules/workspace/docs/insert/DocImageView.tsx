// One image of the open document. The look and the cache entry are those of a version's preview; this
// one asks again when the signed address has expired. The address is only ever on the element.
import { useQuery } from '@tanstack/react-query';
import React, { useRef, useState } from 'react';
import { getAssetImageDownload } from '../../../../api/clients/workspaceFiles';
import { useWorkspaceQueryClient, workspaceKeys, workspaceReadRetry } from '../../../../api/queries/workspaceKeys';
import { useFeatureTransport, useSessionEpoch } from '../../../../api/RuntimeProvider';
import { cn } from '../../../../lib/cn';
import { useNearViewport } from '../../../../lib/useNearViewport';
import { useMediaSrc } from '../../drive/FilePreview';
import { INLINE_URL_GC_MS, INLINE_URL_STALE_MS } from '../../drive/useInlineFileUrl';
import { BLOB_PREFIX } from '../editor/attributeRules';

export interface DocImageViewProps {
  assetId: string;
  src: string;
  alt: string | null;
  title: string | null;
  width: number | null;
  height: number | null;
  selected: boolean;
}

function useImageSource(assetId: string, blobId: string, enabled: boolean) {
  const transport = useFeatureTransport('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const download = useQuery(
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
  // The blob whose address already was asked again, and the one that will not load.
  const retried = useRef<string | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const url = download.data?.url ?? null;
  const failed = () => {
    if (retried.current === blobId) {
      setBroken(blobId);
      return;
    }
    retried.current = blobId;
    void download.refetch().then((next) => {
      // The same address would not fire another error.
      if ((next.data?.url ?? null) === url) setBroken(blobId);
    });
  };
  const src = useMediaSrc(url, download.data?.contentType ?? 'image/png', failed);
  return {
    src,
    broken: broken === blobId || download.isError,
    failed,
    loaded: () => {
      retried.current = null;
    },
  };
}

export const DocImageView: React.FC<DocImageViewProps> = ({ assetId, src, alt, title, width, height, selected }) => {
  const { ref, near } = useNearViewport<HTMLDivElement>('240px');
  const image = useImageSource(assetId, src.slice(BLOB_PREFIX.length), near);
  const box: React.CSSProperties = {
    width: width ?? '100%',
    maxWidth: '100%',
    aspectRatio: width && height ? `${width} / ${height}` : '16 / 9',
  };
  const ring = selected && 'ring-2 ring-ring ring-offset-2 ring-offset-background';

  return (
    <div ref={ref}>
      {image.broken ? (
        <div
          role="img"
          aria-label={alt || 'Image not available'}
          style={box}
          className={cn(
            'flex min-h-16 items-center justify-center rounded-md border border-border bg-muted/40 p-3 text-center text-xs text-muted-foreground',
            ring,
          )}
        >
          {alt || 'Image not available'}
        </div>
      ) : image.src ? (
        <img
          src={image.src}
          alt={alt ?? ''}
          title={title ?? undefined}
          width={width ?? undefined}
          height={height ?? undefined}
          // A drag of the element would carry the signed address out of the page.
          draggable={false}
          onError={image.failed}
          onLoad={image.loaded}
          className={cn('h-auto max-w-full rounded-md', ring)}
        />
      ) : (
        <div role="img" aria-label={alt || 'Loading image'} style={box} className={cn('rounded-md bg-muted/60', ring)} />
      )}
    </div>
  );
};
