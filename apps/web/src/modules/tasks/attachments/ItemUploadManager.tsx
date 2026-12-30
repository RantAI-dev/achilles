import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Upload } from 'lucide-react';
import type { UploadSource } from '../../../api/clients/blobs';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { Button } from '../../../components/ui/button';
import { Checkbox } from '../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { formatBytes } from '../../../lib/formatBytes';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { useAchilles } from '../../../store/AchillesContext';
import { driveUploadSession } from '../../workspace/uploads/driveUploadStore';
import { useDriveUploads } from '../../workspace/uploads/driveUploadsHook';
import { isSettled, type UploadItem } from '../../workspace/uploads/uploadQueueTypes';
import {
  itemUploadSessionStore,
  uploadFailureText,
  type LinkShareResult,
  type ShareWarningItem,
  type TrackedItemUpload,
} from './itemUploadStore';
import { describeShareRecipients, formatNameList, type WorkPerson } from './workPeople';

export type { LinkPhase, LinkShareResult, ShareWarningItem, TrackedItemUpload } from './itemUploadStore';

const STEP_LABELS: Record<string, string> = {
  hashing: 'Preparing upload…',
  starting: 'Starting upload…',
  finishing: 'Finishing upload…',
  checking: 'Checking the file…',
  attaching: 'Saving to Drive…',
  uploading: 'Uploading…',
  interrupted: 'Upload interrupted.',
};

function directLinkUploadStub(entry: TrackedItemUpload): UploadItem {
  return {
    id: entry.id,
    name: entry.directFileName ?? 'Drive file',
    sizeBytes: 0,
    sentBytes: 0,
    large: false,
    status: 'done',
    progress: 1,
    step: null,
    error: null,
    message: null,
    retryable: false,
    noCancel: true,
    cancelPending: false,
    spaceId: null,
    assetId: entry.assetId,
    offersTrash: false,
  };
}

export interface UseItemFileUploadsOptions {
  itemId: string;
  isGuest: boolean;
  /** Self-contained linker that does not depend on this component staying mounted. */
  makeLinker: () => (assetId: string, share: boolean) => Promise<LinkShareResult>;
}

/**
 * Binds work-item uploads to the session-scoped upload store so closing the panel or switching
 * items never cancels or drops linking/sharing, and reopening the item shows live status or retry.
 */
export function useItemFileUploads({
  itemId,
  isGuest,
  makeLinker,
}: UseItemFileUploadsOptions) {
  const drive = useDriveUploads();
  const transport = useFeatureTransport('workspace');
  const versionTransport = useFeatureTransport('drive.versions');
  const runtime = useRuntime();
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  const { currentUser, organization } = useAchilles();

  const scopeKey = `${epoch}|${organization.id}|${currentUser.id}`;
  const store = useMemo(() => itemUploadSessionStore(scopeKey), [scopeKey]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const driveSession = driveUploadSession(
    { epoch, userId: currentUser.id, orgId: organization.id },
    {
      transport,
      external: runtime.router.external('workspace'),
      versionDoor: {
        transport: versionTransport,
        external: runtime.router.external('drive.versions'),
      },
      ws: runtime.ws,
      queryClient,
    },
  );

  const makeLinkerRef = useRef(makeLinker);
  makeLinkerRef.current = makeLinker;

  const startUpload = useCallback(
    (files: readonly UploadSource[], shareWithWorkPeople: boolean) => {
      if (files.length === 0) return;
      const share = !isGuest && shareWithWorkPeople;
      const ids = drive.enqueue(files, null);
      const linkFn = makeLinkerRef.current();
      store.registerUploads(
        { queue: driveSession.queue, attach: () => driveSession.attach() },
        itemId,
        ids,
        share,
        linkFn,
      );
    },
    [drive, isGuest, store, driveSession, itemId],
  );

  const rows = useMemo(() => {
    const byId = new Map(drive.uploads.map((u) => [u.id, u]));
    return snapshot.entries
      .filter((entry) => entry.itemId === itemId)
      .map((entry) => ({
        entry,
        upload:
          entry.directFileName !== undefined
            ? directLinkUploadStub(entry)
            : (byId.get(entry.id) ?? null),
      }))
      .filter((pair): pair is { entry: TrackedItemUpload; upload: UploadItem } => pair.upload !== null);
  }, [snapshot.entries, itemId, drive.uploads]);

  const shareWarnings = useMemo<readonly ShareWarningItem[]>(
    () => snapshot.warningsByItem.get(itemId) ?? [],
    [snapshot.warningsByItem, itemId],
  );

  const dismiss = useCallback(
    (id: string) => {
      drive.dismiss(id);
      store.dismiss(id);
    },
    [drive, store],
  );

  const retryLink = useCallback(
    (id: string) => {
      store.retryLink(id);
    },
    [store],
  );

  const addShareWarning = useCallback(
    (id: string, text: string) => store.addShareWarning(itemId, id, text),
    [store, itemId],
  );

  const dismissShareWarning = useCallback(
    (id: string) => store.dismissShareWarning(itemId, id),
    [store, itemId],
  );

  const clearShareWarnings = useCallback(
    () => store.clearShareWarnings(itemId),
    [store, itemId],
  );

  return {
    scopeKey,
    store,
    rows,
    shareWarnings,
    addShareWarning,
    dismissShareWarning,
    clearShareWarnings,
    startUpload,
    cancel: drive.cancel,
    retryUpload: drive.retry,
    retryLink,
    dismiss,
  };
}

export interface ItemUploadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  itemLabel: string;
  /** Files dropped on the item: they wait here until the person says who may open them. */
  droppedFiles: readonly File[];
  people: readonly WorkPerson[];
  peopleNote?: string;
  isGuest: boolean;
  onStartUpload: (files: readonly File[], shareWithWorkPeople: boolean) => void;
}

export const ItemUploadDialog: React.FC<ItemUploadDialogProps> = ({
  open,
  onOpenChange,
  itemLabel,
  droppedFiles,
  people,
  peopleNote,
  isGuest,
  onStartUpload,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [shareChecked, setShareChecked] = useState(true);
  const [dragging, setDragging] = useState(false);
  usePhoneBack(open, () => onOpenChange(false));

  useEffect(() => {
    if (!open) return;
    setShareChecked(!isGuest);
    setDragging(false);
  }, [open, isGuest]);

  const pickFiles = (fileList: FileList | readonly File[] | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    onStartUpload(files, !isGuest && shareChecked);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={`Upload files to ${itemLabel}`}
        description="Files are saved to your Drive and linked to this work item."
      >
        <div className="space-y-3 p-4">
          {droppedFiles.length > 0 ? (
            <p className="text-[13px] text-foreground [overflow-wrap:anywhere]">
              {formatNameList(droppedFiles.map((file) => file.name))}
            </p>
          ) : (
            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                pickFiles(event.dataTransfer?.files ?? null);
              }}
              className={`flex flex-col items-center justify-center gap-2 rounded-md border border-dashed px-4 py-6 text-center transition-colors ${
                dragging ? 'border-primary bg-primary/10' : 'border-border bg-muted/30'
              }`}
            >
              <Upload className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
              <p className="text-xs text-muted-foreground">
                Drop one or more files here, or choose from your device. Any Drive file type is supported.
              </p>
              <input
                ref={inputRef}
                type="file"
                multiple
                aria-label="Choose files to upload"
                className="sr-only"
                onChange={(event) => {
                  pickFiles(event.target.files);
                  event.target.value = '';
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 max-md:h-11"
                onClick={() => inputRef.current?.click()}
              >
                Choose files
              </Button>
            </div>
          )}

          {!isGuest && (
            <div className="space-y-1">
              <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs font-medium text-foreground max-md:min-h-11">
                <Checkbox
                  checked={shareChecked}
                  onCheckedChange={setShareChecked}
                  aria-label="Let people on this work open the file"
                />
                <span>Let people on this work open the file</span>
              </label>
              <p className="pl-6 text-xs text-muted-foreground">
                {peopleNote ?? describeShareRecipients(people)}
              </p>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 max-md:h-11"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            {droppedFiles.length > 0 && (
              <Button type="button" size="sm" className="h-8 max-md:h-11" onClick={() => pickFiles(droppedFiles)}>
                Upload
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

export interface ItemUploadProgressListProps {
  rows: readonly { entry: TrackedItemUpload; upload: UploadItem }[];
  onCancel: (id: string) => void;
  onRetryUpload: (id: string) => void;
  onRetryLink: (id: string) => void;
  onDismiss: (id: string) => void;
}

export const ItemUploadProgressList: React.FC<ItemUploadProgressListProps> = ({
  rows,
  onCancel,
  onRetryUpload,
  onRetryLink,
  onDismiss,
}) => {
  // A linked file is a row of the resource list already; here it is only announced.
  const open = rows.filter(({ entry }) => entry.linkPhase !== 'linked');
  const linked = rows.filter(({ entry }) => entry.linkPhase === 'linked');
  if (rows.length === 0) return null;

  return (
    <>
      <p role="status" className="sr-only">
        {linked.length > 0 && `${linked.map(({ upload }) => upload.name).join(', ')} uploaded and linked`}
      </p>
      {open.length > 0 && (
        <ul aria-label="File uploads" className="space-y-1.5">
          {open.map(({ entry, upload }) => {
            const settled = isSettled(upload.status);
            const percent = Math.round(upload.progress * 100);
            const isLinkFailed = entry.linkPhase === 'link_failed';
            const isLinking = entry.linkPhase === 'linking';
            const isDirectLink = entry.directFileName !== undefined;
            const statusText = isLinkFailed
              ? isDirectLink
                ? `Linking failed: ${entry.linkError ?? 'Could not link file.'}`
                : `Uploaded to Drive, but linking failed: ${entry.linkError ?? 'Could not link file.'}`
              : isLinking
                ? 'Linking to this work…'
                : upload.status === 'failed'
                  ? uploadFailureText(upload)
                  : upload.status === 'cancelled'
                    ? 'Upload cancelled'
                    : upload.cancelPending
                      ? 'Cancelling…'
                      : upload.message ?? STEP_LABELS[upload.status] ?? 'Uploading…';
            const isError = upload.status === 'failed' || isLinkFailed;

            return (
              <li
                key={upload.id}
                className="rounded-md border border-border bg-muted/20 px-2.5 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {upload.name}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!upload.noCancel &&
                      ((!settled && upload.assetId === null && !upload.cancelPending) ||
                        upload.status === 'failed') && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 max-md:h-11"
                          aria-label={`Cancel upload of ${upload.name}`}
                          onClick={() => onCancel(upload.id)}
                        >
                          Cancel
                        </Button>
                      )}
                    {upload.status === 'failed' && upload.retryable && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 max-md:h-11"
                        aria-label={`Retry upload of ${upload.name}`}
                        onClick={() => onRetryUpload(upload.id)}
                      >
                        Retry
                      </Button>
                    )}
                    {isLinkFailed && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 max-md:h-11"
                        aria-label={isDirectLink ? `Retry linking ${upload.name}` : `Link again ${upload.name}`}
                        onClick={() => onRetryLink(upload.id)}
                      >
                        {isDirectLink ? 'Retry' : 'Link again'}
                      </Button>
                    )}
                    {settled && !isLinking && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 max-md:h-11"
                        aria-label={`Dismiss upload of ${upload.name}`}
                        onClick={() => onDismiss(upload.id)}
                      >
                        Dismiss
                      </Button>
                    )}
                  </div>
                </div>

                {upload.status === 'uploading' && (
                  <div
                    role="progressbar"
                    aria-label={`Uploading ${upload.name}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-150"
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                )}

                <p
                  role={isError ? 'alert' : 'status'}
                  aria-live="polite"
                  className={`mt-1 flex flex-wrap justify-between gap-2 ${
                    isError ? 'text-destructive' : 'text-muted-foreground'
                  }`}
                >
                  <span>{statusText}</span>
                  {upload.large && upload.status === 'uploading' && (
                    <span className="tabular-nums">
                      {formatBytes(upload.sentBytes, Math.floor)} of {formatBytes(upload.sizeBytes)}
                    </span>
                  )}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
};
