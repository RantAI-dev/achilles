import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { cancelBlob, createAbortError } from '../../../api/clients/blobs';
import { resolveInlineMediaSrc } from '../../../api/clients/fileDownload';
import { createMediaObjectUrl, holdObjectUrl } from '../../../api/queries/objectUrls';
import { useRuntime } from '../../../api/RuntimeProvider';
import { uploadRefusal } from '../../../api/uploadLimits';
import type { MarkdownImages } from '../../../components/markdown/types';
import { registerStoreReset } from '../../../store/resetRegistry';
import {
  BLOB_SRC_PREFIX,
  blobIdFromSrc,
  extractBlobIdsFromMarkdown,
  formatImageUploadError,
  isAbortFailure,
  readLocalImageDimensions,
  uploadWorkBlob,
} from '../workDetail/workImages';

interface DemoBlobDownloadResponse {
  blob: { contentType: string };
  download: { url: string };
}

// Read fallback when another demo persona views an image uploaded by a different persona:
// `/v1/blobs/{id}/download` in the demo transport is owner-scoped and `src/demo` is out of scope.
const demoUploadedBlobs = new Map<string, Blob>();
registerStoreReset(() => demoUploadedBlobs.clear());

/**
 * `MarkdownImages` adapter for demo mode: stores images in the demo blob store (`/v1/blobs`),
 * references them by `/v1/blobs/<uuid>` (never data URLs), and tracks uncommitted uploads so
 * abandoned or removed images are cancelled cleanly.
 */
export function useDemoWorkImages() {
  const runtime = useRuntime();
  const access = useAccess();
  const limitsRef = useRef(access.uploadLimits);
  limitsRef.current = access.uploadLimits;
  const pendingIdsRef = useRef(new Set<string>());
  const transportRef = useRef(runtime.router.forFeature('tasks'));
  transportRef.current = runtime.router.forFeature('tasks');
  const externalRef = useRef(runtime.router.external('tasks'));
  externalRef.current = runtime.router.external('tasks');

  const cancelPending = useCallback(() => {
    for (const id of pendingIdsRef.current) {
      demoUploadedBlobs.delete(id);
      void cancelBlob(transportRef.current, id).catch(() => {});
    }
    pendingIdsRef.current.clear();
  }, []);

  useEffect(() => cancelPending, [cancelPending]);

  const commitUsed = useCallback((markdown: string) => {
    const used = new Set(extractBlobIdsFromMarkdown(markdown));
    for (const id of pendingIdsRef.current) {
      if (!used.has(id)) {
        demoUploadedBlobs.delete(id);
        void cancelBlob(transportRef.current, id).catch(() => {});
      }
    }
    pendingIdsRef.current.clear();
  }, []);

  const images = useMemo<MarkdownImages>(
    () => ({
      refusal: (file) => uploadRefusal(file, limitsRef.current),
      async upload(file, { signal, onProgress }) {
        let uploadedId: string | null = null;
        try {
          const blob = await uploadWorkBlob(transportRef.current, externalRef.current, file, {
            signal,
            onProgress,
          });
          uploadedId = blob.id;
          if (signal.aborted) throw createAbortError();
          const { width, height } = await readLocalImageDimensions(file);
          if (signal.aborted) throw createAbortError();
          const normalized = blob.id.toLowerCase();
          demoUploadedBlobs.set(normalized, file);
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
        const blobId = blobIdFromSrc(src);
        if (!blobId) throw new Error('Invalid image address.');
        try {
          const res = await transportRef.current.request<DemoBlobDownloadResponse>({
            method: 'GET',
            path: `/v1/blobs/${encodeURIComponent(blobId)}/download`,
            signal,
          });
          if (signal.aborted) throw createAbortError();
          const resolved = await resolveInlineMediaSrc(
            externalRef.current,
            res.download.url,
            res.blob.contentType || 'image/png',
            signal,
          );
          if (signal.aborted) {
            resolved.revoke();
            throw createAbortError();
          }
          return { url: resolved.src, release: resolved.revoke };
        } catch (err) {
          if (isAbortFailure(err, signal)) throw err;
          const fallback = demoUploadedBlobs.get(blobId.toLowerCase());
          if (!fallback) throw err;
          const url = createMediaObjectUrl(fallback, fallback.type || 'image/png');
          return { url, release: holdObjectUrl(url) };
        }
      },
    }),
    [],
  );

  return { images, commitUsed, cancelPending };
}
