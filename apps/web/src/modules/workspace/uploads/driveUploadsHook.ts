import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { UploadSource } from '../../../api/clients/blobs';
import { isApiError } from '../../../api/errors';
import {
  invalidateAssetReads,
  invalidateStorageReads,
  useWorkspaceQueryClient,
} from '../../../api/queries/workspaceKeys';
import { fileVersionKeys } from '../../../api/queries/fileVersionKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { RefreshScheduler } from './refreshScheduler';
import { DriveUploadQueue } from './useDriveUploads';
import type { VersionTarget } from './versionUpload';

/**
 * The Drive's upload queue on the workspace door. Attaches and stored thumbnails ask a
 * scheduler to refresh the asset reads: the first landing after an idle period refreshes at
 * once, later landings while busy share at most one refresh per window, and emptying the
 * queue (or unmounting) flushes a pending refresh at once. A row settles after its first
 * thumbnail store answered, so the settle flush sees it; a refused store's retries run in
 * the background and refresh again if they land. The queue
 * and its scheduler belong to one session epoch and refresh that epoch only, so a discarded
 * queue never refreshes the next persona's reads; a persona switch cancels both and starts
 * fresh ones, and unmount cancels the queue after flushing.
 */
export function useDriveUploads() {
  const transport = useFeatureTransport('workspace');
  const router = useRuntime().router;
  const external = router.external('workspace');
  const versionTransport = useFeatureTransport('drive.versions');
  const { uploadLimits } = useAccess();
  const uploadLimitsRef = useRef(uploadLimits);
  uploadLimitsRef.current = uploadLimits;
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  const queueStateRef = useRef<{
    epoch: number;
    queue: DriveUploadQueue;
    scheduler: RefreshScheduler;
  } | null>(null);
  if (queueStateRef.current === null || queueStateRef.current.epoch !== epoch) {
    queueStateRef.current?.queue.cancelAll();
    queueStateRef.current?.scheduler.dispose(false);
    const scheduler = new RefreshScheduler(() => {
      void invalidateAssetReads(queryClient, epoch);
      void invalidateStorageReads(queryClient, epoch);
      void queryClient.invalidateQueries({ queryKey: fileVersionKeys.all(epoch) });
    });
    queueStateRef.current = {
      epoch,
      scheduler,
      queue: new DriveUploadQueue({
        transport,
        external,
        versionDoor: { transport: versionTransport, external: router.external('drive.versions') },
        onStale: () => scheduler.request(),
        getUploadLimits: () => uploadLimitsRef.current,
        onAttached: () => scheduler.request(),
        onBlobCancelled: () => scheduler.request(),
        onThumbnailStored: () => scheduler.request(),
      }),
    };
  }
  const queue = queueStateRef.current.queue;
  useEffect(() => {
    queueStateRef.current?.scheduler.activate();
    return () => {
      const state = queueStateRef.current;
      // Flush the pending refresh before cancelling: an attach landing after this still
      // requests on the disposed scheduler and refreshes at once, as an unmerged callback did.
      state?.scheduler.dispose();
      state?.queue.cancelAll();
    };
  }, []);
  const uploads = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  // The queue emptied (every row settled): a pending refresh runs now instead of waiting
  // out its window, and the next batch's first landing leads again.
  useEffect(() => {
    if (uploads.every((u) => u.status === 'done' || u.status === 'failed' || u.status === 'cancelled')) {
      queueStateRef.current?.scheduler.settle();
    }
  }, [uploads]);
  // Dismissal is per failed row: enqueueing more files never brings the banner back for a row
  // already dismissed, while a new storage-limit failure raises it again.
  const [dismissedQuotaRows, setDismissedQuotaRows] = useState<ReadonlySet<string>>(new Set());
  const quotaReached = uploads.some(
    (u) =>
      u.status === 'failed' &&
      isApiError(u.error, 'workspace_storage_limit_reached') &&
      !dismissedQuotaRows.has(u.id)
  );
  return {
    uploads,
    quotaReached,
    dismissQuotaBanner: () => {
      const ids = uploads
        .filter((u) => u.status === 'failed' && isApiError(u.error, 'workspace_storage_limit_reached'))
        .map((u) => u.id);
      setDismissedQuotaRows((previous) => new Set([...previous, ...ids]));
    },
    enqueue: (files: Iterable<UploadSource>, spaceId: string | null) => queue.enqueue(files, spaceId),
    enqueueVersion: (file: UploadSource, target: VersionTarget) => queue.enqueueVersion(file, target),
    cancel: (id: string) => queue.cancel(id),
    retry: (id: string) => queue.retry(id),
    dismiss: (id: string) => queue.dismiss(id),
    queue,
  };
}

export type DriveUploadsHandle = ReturnType<typeof useDriveUploads>;
