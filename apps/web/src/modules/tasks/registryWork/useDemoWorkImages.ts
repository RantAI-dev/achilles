import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { cancelBlob, createAbortError } from '../../../api/clients/blobs';
import { resolveInlineMediaSrc } from '../../../api/clients/fileDownload';
import { createMediaObjectUrl, holdObjectUrl } from '../../../api/queries/objectUrls';
import { useRuntime } from '../../../api/RuntimeProvider';
import { uploadRefusal } from '../../../api/uploadLimits';
import type { MarkdownImages } from '../../../components/markdown/types';
import { useAchilles } from '../../../store/AchillesContext';
import { registerWorkspaceReset } from '../../../store/resetRegistry';
import {
  BLOB_SRC_PREFIX,
  blobIdFromSrc,
  extractBlobIdsFromMarkdown,
  formatImageUploadError,
  isAbortFailure,
  readLocalImageDimensions,
  uploadWorkBlob,
} from '../workDetail/workImages';
import { visibleWorkItems } from '../workShell/workVisibility';

interface DemoBlobDownloadResponse {
  blob: { contentType: string };
  download: { url: string };
}

interface StoredDemoBlob {
  orgId: string;
  uploaderId: string;
  blob: Blob;
}

// Workspace-scoped read fallback when another demo persona views an image uploaded by a different
// persona (`/v1/blobs/{id}/download` in the demo transport is owner-scoped). Survives persona
// switches, clears on demo reset/logout/org change, and enforces item read visibility.
const demoUploadedBlobs = new Map<string, StoredDemoBlob>();
registerWorkspaceReset(() => demoUploadedBlobs.clear());

/**
 * `MarkdownImages` adapter for demo mode: stores images in the demo blob store (`/v1/blobs`),
 * references them by `/v1/blobs/<uuid>` (never data URLs), and tracks uncommitted uploads so
 * abandoned or removed images are cancelled cleanly.
 */
export function useDemoWorkImages() {
  const runtime = useRuntime();
  const access = useAccess();
  const app = useAchilles();
  const appRef = useRef(app);
  appRef.current = app;
  const limitsRef = useRef(access.uploadLimits);
  limitsRef.current = access.uploadLimits;
  const pendingIdsRef = useRef(new Set<string>());
  const transportRef = useRef(runtime.router.forFeature('tasks'));
  transportRef.current = runtime.router.forFeature('tasks');
  const externalRef = useRef(runtime.router.external('tasks'));
  externalRef.current = runtime.router.external('tasks');

  // Drop cached blobs from a previous organization when switching organizations.
  const orgId = app.organization.id;
  useEffect(() => {
    for (const [id, entry] of demoUploadedBlobs) {
      if (entry.orgId !== orgId) demoUploadedBlobs.delete(id);
    }
  }, [orgId]);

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

  /** The images uploaded in this form that the text still shows; other blob paths are only text. */
  const blobIdsIn = useCallback(
    (markdown: string) => extractBlobIdsFromMarkdown(markdown).filter((id) => pendingIdsRef.current.has(id)),
    [],
  );

  const currentUserId = app.currentUser.id;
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
          demoUploadedBlobs.set(normalized, {
            orgId: appRef.current.organization.id,
            uploaderId: appRef.current.currentUser.id,
            blob: file,
          });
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
          const normalized = blobId.toLowerCase();
          const entry = demoUploadedBlobs.get(normalized);
          const { organization, currentUser, tasks, projects, teams } = appRef.current;
          if (!entry || entry.orgId !== organization.id) throw err;
          // Uploader can preview their own uncommitted upload; any other persona must be able to read
          // an item referencing this blob.
          if (entry.uploaderId !== currentUser.id) {
            const referencing = tasks.filter(
              (task) =>
                [task.notes, ...(task.comments ?? []).map((comment) => comment.content)].some(
                  (text) => text && extractBlobIdsFromMarkdown(text).includes(normalized),
                ),
            );
            if (visibleWorkItems(currentUser, referencing, projects, teams).length === 0) {
              throw err;
            }
          }
          const url = createMediaObjectUrl(entry.blob, entry.blob.type || 'image/png');
          return { url, release: holdObjectUrl(url) };
        }
      },
    }),
    // Re-resolve images whenever persona or organization changes so ACL is re-checked.
    [currentUserId, orgId],
  );

  return { images, blobIdsIn, commitUsed, cancelPending };
}
