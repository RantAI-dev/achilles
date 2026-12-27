import { useMemo, useRef } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { resolveInlineMediaSrc } from '../../../api/clients/fileDownload';
import { createMediaObjectUrl, holdObjectUrl } from '../../../api/queries/objectUrls';
import { useRuntime } from '../../../api/RuntimeProvider';
import { uploadRefusal } from '../../../api/uploadLimits';
import type { MarkdownImages } from '../../../components/markdown/types';
import { registerStoreReset } from '../../../store/resetRegistry';
import {
  BLOB_SRC_PREFIX,
  blobIdFromSrc,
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
 * `MarkdownImages` adapter for demo mode: stores images in the demo blob store (`/v1/blobs`)
 * and references them by `/v1/blobs/<uuid>` so no data URLs are ever written into descriptions.
 */
export function useDemoWorkImages(): MarkdownImages {
  const runtime = useRuntime();
  const access = useAccess();
  const limitsRef = useRef(access.uploadLimits);
  limitsRef.current = access.uploadLimits;

  return useMemo<MarkdownImages>(() => {
    const transport = runtime.router.forFeature('tasks');
    const external = runtime.router.external('tasks');
    return {
      refusal: (file) => uploadRefusal(file, limitsRef.current),
      async upload(file, { signal, onProgress }) {
        try {
          const blob = await uploadWorkBlob(transport, external, file, { signal, onProgress });
          demoUploadedBlobs.set(blob.id.toLowerCase(), file);
          const { width, height } = await readLocalImageDimensions(file);
          return { src: `${BLOB_SRC_PREFIX}${blob.id}`, width, height };
        } catch (err) {
          if (isAbortFailure(err, signal)) throw err;
          throw new Error(formatImageUploadError(err));
        }
      },
      async resolve(src, signal) {
        const blobId = blobIdFromSrc(src);
        if (!blobId) throw new Error('Invalid image address.');
        try {
          const res = await transport.request<DemoBlobDownloadResponse>({
            method: 'GET',
            path: `/v1/blobs/${encodeURIComponent(blobId)}/download`,
            signal,
          });
          const resolved = await resolveInlineMediaSrc(
            external,
            res.download.url,
            res.blob.contentType || 'image/png',
            signal,
          );
          return { url: resolved.src, release: resolved.revoke };
        } catch (err) {
          if (isAbortFailure(err, signal)) throw err;
          const fallback = demoUploadedBlobs.get(blobId.toLowerCase());
          if (!fallback) throw err;
          const url = createMediaObjectUrl(fallback, fallback.type || 'image/png');
          return { url, release: holdObjectUrl(url) };
        }
      },
    };
  }, [runtime]);
}
