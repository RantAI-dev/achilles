import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useAccess } from '../../../../api/AccessProvider';
import { cancelBlob, createAbortError } from '../../../../api/clients/blobs';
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

function linkSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  a.addEventListener('abort', abort, { once: true });
  b.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener('abort', abort);
      b.removeEventListener('abort', abort);
    },
  };
}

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

  // Keep fresh client refs so `images` stays stable across renders (useWorkTransport creates a new object each render).
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const limitsRef = useRef(access.uploadLimits);
  limitsRef.current = access.uploadLimits;
  // Blobs whose cached download URL was previously returned and released (e.g. failed img -> Retry)
  // bypass the stale cache on the next resolve so an expired presigned URL is replaced.
  const releasedRef = useRef(new Set<string>());

  useEffect(() => {
    releasedRef.current.clear();
  }, [itemId, scope]);

  return useMemo<MarkdownImages>(
    () => ({
      refusal: (file) => uploadRefusal(file, limitsRef.current),
      async upload(file, { signal, onProgress }) {
        let completedBlobId: string | null = null;
        try {
          const blob = await uploadWorkBlob(transportRef.current, runtimeRef.current.router.external('tasks'), file, {
            signal,
            onProgress,
          });
          completedBlobId = blob.id;
          if (signal.aborted) throw createAbortError();
          const registered = await itemsRef.current.registerWorkItemImage(itemId, { blobId: blob.id }, signal);
          completedBlobId = null;
          if (signal.aborted) throw createAbortError();
          return {
            src: `${BLOB_SRC_PREFIX}${registered.blobId}`,
            width: registered.width,
            height: registered.height,
          };
        } catch (err) {
          if (completedBlobId) {
            void cancelBlob(transportRef.current, completedBlobId).catch(() => {});
          }
          if (isAbortFailure(err, signal)) throw err;
          throw new Error(formatImageUploadError(err));
        }
      },
      async resolve(src, signal) {
        if (signal.aborted) throw createAbortError();
        const blobId = blobIdFromSrc(src);
        if (!blobId) throw new Error('Invalid image address.');
        const key = workKeys.imageUrl(scope, itemId, blobId);
        const shouldRefresh = releasedRef.current.delete(blobId);
        const cached = queryClient.getQueryData<{ expiresAt?: string }>(key);
        const expired = Boolean(cached?.expiresAt && Date.parse(cached.expiresAt) <= Date.now());

        const fetchFresh = shouldRefresh || expired;
        const download = await queryClient.fetchQuery({
          queryKey: key,
          queryFn: ({ signal: querySignal }) => {
            const linked = linkSignals(querySignal, signal);
            return itemsRef.current.getWorkItemImageDownload(itemId, blobId, linked.signal).finally(linked.dispose);
          },
          staleTime: fetchFresh ? 0 : INLINE_URL_STALE_MS,
          gcTime: INLINE_URL_GC_MS,
        });
        if (signal.aborted) throw createAbortError();

        let resolved: { src: string; revoke: () => void };
        try {
          resolved = await resolveInlineMediaSrc(
            runtimeRef.current.router.external('tasks'),
            download.url,
            download.contentType ?? 'image/png',
            signal,
          );
        } catch (err) {
          // Drop a cached URL that failed to fetch so a retry asks the server for a fresh one.
          if (!isAbortFailure(err, signal)) {
            queryClient.removeQueries({ queryKey: key, exact: true });
          }
          throw err;
        }
        if (signal.aborted) {
          resolved.revoke();
          throw createAbortError();
        }
        return {
          url: resolved.src,
          release: () => {
            releasedRef.current.add(blobId);
            resolved.revoke();
          },
        };
      },
    }),
    [itemId, queryClient, scope],
  );
}

/**
 * `MarkdownImages` adapter for the server create-work dialog (item does not exist yet):
 * uploads blobs via `/v1/blobs`, previews from the local file, reports `imageBlobIds` only for
 * images still in the description, and cancels orphaned blobs when the dialog closes or after
 * creation succeeds.
 */
export function useServerCreateImages() {
  const { transport } = useWorkClients();
  const runtime = useRuntime();
  const access = useAccess();
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const limitsRef = useRef(access.uploadLimits);
  limitsRef.current = access.uploadLimits;
  const localFilesRef = useRef(new Map<string, File>());
  const pendingIdsRef = useRef(new Set<string>());

  const cancelAll = useCallback(() => {
    for (const id of pendingIdsRef.current) {
      void cancelBlob(transportRef.current, id).catch(() => {});
    }
    pendingIdsRef.current.clear();
    localFilesRef.current.clear();
  }, []);

  useEffect(() => cancelAll, [cancelAll]);

  const images = useMemo<MarkdownImages>(
    () => ({
      refusal: (file) => uploadRefusal(file, limitsRef.current),
      async upload(file, { signal, onProgress }) {
        let uploadedId: string | null = null;
        try {
          const blob = await uploadWorkBlob(transportRef.current, runtimeRef.current.router.external('tasks'), file, {
            signal,
            onProgress,
          });
          uploadedId = blob.id;
          if (signal.aborted) throw createAbortError();
          const { width, height } = await readLocalImageDimensions(file);
          if (signal.aborted) throw createAbortError();
          const normalized = blob.id.toLowerCase();
          localFilesRef.current.set(normalized, file);
          pendingIdsRef.current.add(normalized);
          uploadedId = null;
          return { src: `${BLOB_SRC_PREFIX}${blob.id}`, width, height };
        } catch (err) {
          if (uploadedId) {
            void cancelBlob(transportRef.current, uploadedId).catch(() => {});
          }
          if (isAbortFailure(err, signal)) throw err;
          throw new Error(formatImageUploadError(err));
        }
      },
      async resolve(src, signal) {
        if (signal.aborted) throw createAbortError();
        const blobId = blobIdFromSrc(src)?.toLowerCase();
        if (!blobId) throw new Error('Invalid image address.');
        const file = localFilesRef.current.get(blobId);
        if (!file) throw new Error('Local preview unavailable.');
        const url = createMediaObjectUrl(file, file.type || 'image/png');
        const release = holdObjectUrl(url);
        return { url, release };
      },
    }),
    [],
  );

  const blobIdsIn = useCallback((markdown: string): string[] => {
    const uploaded = localFilesRef.current;
    return extractBlobIdsFromMarkdown(markdown).filter((id) => uploaded.has(id));
  }, []);

  /** Call only after create succeeded: cancels uploaded blobs no longer referenced in the text. */
  const onCreateSuccess = useCallback((usedBlobIds: readonly string[]) => {
    const used = new Set(usedBlobIds.map((id) => id.toLowerCase()));
    for (const id of pendingIdsRef.current) {
      if (!used.has(id)) {
        void cancelBlob(transportRef.current, id).catch(() => {});
      }
    }
    pendingIdsRef.current.clear();
    localFilesRef.current.clear();
  }, []);

  return { images, blobIdsIn, onCreateSuccess, cancelAll };
}
