import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useAccess } from '../../../../api/AccessProvider';
import { cancelBlob } from '../../../../api/clients/blobs';
import { resolveInlineMediaSrc } from '../../../../api/clients/fileDownload';
import { createMediaObjectUrl, holdObjectUrl } from '../../../../api/queries/objectUrls';
import { useRuntime } from '../../../../api/RuntimeProvider';
import { uploadRefusal } from '../../../../api/uploadLimits';
import type { MarkdownImages } from '../../../../components/markdown/types';
import { INLINE_URL_GC_MS, INLINE_URL_STALE_MS } from '../../../workspace/drive/useInlineFileUrl';
import {
  BLOB_SRC_PREFIX,
  blobIdFromSrc,
  extractBlobIdsFromMarkdown,
  formatImageUploadError,
  isAbortFailure,
  readLocalImageDimensions,
  uploadWorkBlob,
} from '../../workDetail/workImages';
import { useWorkClients, useWorkQueryClient, useWorkScope, workKeys } from './api';

/**
 * `MarkdownImages` adapter for an existing server work item:
 * uploads via `/v1/blobs`, attaches via `POST /v1/work-items/{id}/images`, and resolves via
 * `GET /v1/work-items/{id}/images/{blobId}/download`.
 */
export function useServerItemImages(itemId: string): MarkdownImages {
  const { transport, items } = useWorkClients();
  const runtime = useRuntime();
  const access = useAccess();
  const queryClient = useWorkQueryClient();
  const scope = useWorkScope();

  const limitsRef = useRef(access.uploadLimits);
  limitsRef.current = access.uploadLimits;

  return useMemo<MarkdownImages>(
    () => ({
      refusal: (file) => uploadRefusal(file, limitsRef.current),
      async upload(file, { signal, onProgress }) {
        let completedBlobId: string | null = null;
        try {
          const blob = await uploadWorkBlob(transport, runtime.router.external('tasks'), file, {
            signal,
            onProgress,
          });
          completedBlobId = blob.id;
          const registered = await items.registerWorkItemImage(itemId, { blobId: blob.id }, signal);
          return {
            src: `${BLOB_SRC_PREFIX}${registered.blobId}`,
            width: registered.width,
            height: registered.height,
          };
        } catch (err) {
          if (completedBlobId) {
            void cancelBlob(transport, completedBlobId).catch(() => {});
          }
          if (isAbortFailure(err, signal)) throw err;
          throw new Error(formatImageUploadError(err));
        }
      },
      async resolve(src, signal) {
        const blobId = blobIdFromSrc(src);
        if (!blobId) throw new Error('Invalid image address.');
        const download = await queryClient.fetchQuery({
          queryKey: workKeys.imageUrl(scope, itemId, blobId),
          queryFn: ({ signal: querySignal }) => items.getWorkItemImageDownload(itemId, blobId, querySignal),
          staleTime: INLINE_URL_STALE_MS,
          gcTime: INLINE_URL_GC_MS,
        });
        const resolved = await resolveInlineMediaSrc(
          runtime.router.external('tasks'),
          download.url,
          download.contentType ?? 'image/png',
          signal,
        );
        return { url: resolved.src, release: resolved.revoke };
      },
    }),
    [itemId, items, queryClient, runtime, scope, transport],
  );
}

/**
 * `MarkdownImages` adapter for the server create-work dialog (item does not exist yet):
 * uploads blobs via `/v1/blobs`, previews from the local file, and reports `imageBlobIds`
 * only for uploaded images still present in the description when creating.
 */
export function useServerCreateImages() {
  const { transport } = useWorkClients();
  const runtime = useRuntime();
  const access = useAccess();
  const limitsRef = useRef(access.uploadLimits);
  limitsRef.current = access.uploadLimits;
  const localFilesRef = useRef(new Map<string, File>());

  useEffect(() => {
    const map = localFilesRef.current;
    return () => {
      map.clear();
    };
  }, []);

  const images = useMemo<MarkdownImages>(
    () => ({
      refusal: (file) => uploadRefusal(file, limitsRef.current),
      async upload(file, { signal, onProgress }) {
        try {
          const blob = await uploadWorkBlob(transport, runtime.router.external('tasks'), file, {
            signal,
            onProgress,
          });
          localFilesRef.current.set(blob.id.toLowerCase(), file);
          const { width, height } = await readLocalImageDimensions(file);
          return { src: `${BLOB_SRC_PREFIX}${blob.id}`, width, height };
        } catch (err) {
          if (isAbortFailure(err, signal)) throw err;
          throw new Error(formatImageUploadError(err));
        }
      },
      async resolve(src) {
        const blobId = blobIdFromSrc(src)?.toLowerCase();
        if (!blobId) throw new Error('Invalid image address.');
        const file = localFilesRef.current.get(blobId);
        if (!file) throw new Error('Local preview unavailable.');
        const url = createMediaObjectUrl(file, file.type || 'image/png');
        const release = holdObjectUrl(url);
        return { url, release };
      },
    }),
    [runtime, transport],
  );

  const blobIdsIn = useCallback((markdown: string): string[] => {
    const uploaded = localFilesRef.current;
    return extractBlobIdsFromMarkdown(markdown).filter((id) => uploaded.has(id));
  }, []);

  const reset = useCallback(() => {
    localFilesRef.current.clear();
  }, []);

  return { images, blobIdsIn, reset };
}
