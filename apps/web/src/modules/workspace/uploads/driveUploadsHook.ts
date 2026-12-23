import { useEffect, useState, useSyncExternalStore } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { UploadSource } from '../../../api/clients/blobs';
import { isApiError } from '../../../api/errors';
import { useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { driveUploadSession } from './driveUploadStore';
import { isSettled } from './uploadQueueTypes';
import type { VersionTarget } from './versionUpload';

/**
 * The Drive's upload queue on the workspace door. Attaches and stored thumbnails ask a
 * scheduler to refresh the asset reads: the first landing after an idle period refreshes at
 * once, later landings while busy share at most one refresh per window, and emptying the
 * queue (or leaving the Drive) flushes a pending refresh at once. A row settles after its first
 * thumbnail store answered, so the settle flush sees it; a refused store's retries run in
 * the background and refresh again if they land. The queue
 * and its scheduler belong to one session epoch and refresh that epoch only, so a discarded
 * queue never refreshes the next persona's reads. They live in the store, not here: leaving
 * the Drive stops only the small uploads.
 */
export function useDriveUploads() {
  const transport = useFeatureTransport('workspace');
  const runtime = useRuntime();
  const versionTransport = useFeatureTransport('drive.versions');
  const { uploadLimits } = useAccess();
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  const { currentUser, organization } = useAchilles();
  const session = driveUploadSession(
    { epoch, userId: currentUser.id, orgId: organization.id },
    {
      transport,
      external: runtime.router.external('workspace'),
      versionDoor: { transport: versionTransport, external: runtime.router.external('drive.versions') },
      ws: runtime.ws,
      queryClient,
    }
  );
  session.limits = uploadLimits;
  const { queue, scheduler } = session;
  useEffect(() => session.attach(), [session]);
  const uploads = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  // The queue emptied (every row settled): a pending refresh runs now instead of waiting
  // out its window, and the next batch's first landing leads again.
  useEffect(() => {
    if (uploads.every((u) => isSettled(u.status))) scheduler.settle();
  }, [uploads, scheduler]);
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
    resume: (id: string, file: UploadSource) => queue.resume(id, file),
    dismiss: (id: string) => queue.dismiss(id),
    queue,
  };
}

export type DriveUploadsHandle = ReturnType<typeof useDriveUploads>;
