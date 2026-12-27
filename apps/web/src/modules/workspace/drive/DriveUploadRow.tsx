import React from 'react';
import type { UploadSource } from '../../../api/clients/blobs';
import { formatMutationError, isApiError } from '../../../api/errors';
import { Button } from '../../../components/ui/button';
import { formatBytes } from '../../../lib/formatBytes';
import { isSettled } from '../uploads/uploadQueueTypes';
import type { UploadItem } from '../uploads/useDriveUploads';

const STEP_LABELS: Record<string, string> = {
  hashing: 'Preparing upload…',
  starting: 'Starting upload…',
  finishing: 'Finishing upload…',
  checking: 'Checking the file',
  attaching: 'Adding to Drive…',
  interrupted: 'Interrupted. Choose the same file to go on',
};

function errorLine(upload: UploadItem): string {
  if (upload.message) return upload.message;
  if (isApiError(upload.error, 'payload_too_large')) return 'This file is too large to upload.';
  if (isApiError(upload.error) && upload.error.status === 503) {
    return 'Uploads are unavailable right now. Try again later.';
  }
  return formatMutationError(upload.error);
}

/** The state in words. It is what a screen reader hears, so it changes only when the state does. */
function stateLine(upload: UploadItem): string {
  if (upload.status === 'failed') return errorLine(upload);
  if (upload.status === 'done') {
    const done = upload.versionOf ? 'New version saved' : 'Added to Drive';
    return upload.note ? `${done}. ${upload.note}` : done;
  }
  if (upload.status === 'cancelled') return 'Upload cancelled';
  if (upload.cancelPending) return 'Cancelling…';
  if (upload.waiting) return 'Waiting for connection';
  if (upload.versionOf && upload.status === 'attaching') return 'Saving the new version…';
  return upload.message ?? STEP_LABELS[upload.status] ?? 'Uploading…';
}

interface DriveUploadRowProps {
  upload: UploadItem;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
  onResume?: (id: string, file: UploadSource) => void;
  onOpenTrash?: () => void;
}

export const DriveUploadRow: React.FC<DriveUploadRowProps> = ({
  upload: u,
  onCancel,
  onRetry,
  onDismiss,
  onResume,
  onOpenTrash,
}) => {
  const settled = isSettled(u.status);
  const percent = Math.round(u.progress * 100);
  const showBytes = u.large && (u.status === 'uploading' || u.status === 'interrupted');
  // Settling takes Cancel/Retry out of the DOM: without this, keyboard focus falls to the page
  // body. While focus is in the row, a cancel moves it to Dismiss, a cancel that failed (the
  // row returns as failed) moves it back to Retry, and a retry that runs moves it to Cancel
  // and then to Dismiss when the file lands. A sent version has no button until its answer is
  // here, and a large row none while it cancels: the row itself holds the focus meanwhile.
  const rowRef = React.useRef<HTMLLIElement>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const dismissRef = React.useRef<HTMLButtonElement>(null);
  const retryRef = React.useRef<HTMLButtonElement>(null);
  const chooseRef = React.useRef<HTMLButtonElement>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const rowHadFocusRef = React.useRef(false);
  const focusedRef = React.useRef<Element | null>(null);
  const prevStatusRef = React.useRef(u.status);
  React.useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = u.status;
    if (!rowHadFocusRef.current) return;
    if (prev === 'failed' && u.status === 'cancelled') dismissRef.current?.focus();
    if (prev === 'cancelled' && u.status === 'failed') retryRef.current?.focus();
    if (prev === 'failed' && u.status === 'attaching') cancelRef.current?.focus();
    if (prev === 'attaching' && u.status === 'done') dismissRef.current?.focus();
    if (u.status === 'attaching' && u.noCancel) rowRef.current?.focus();
    if (prev === 'attaching' && u.status === 'failed' && u.noCancel) (retryRef.current ?? dismissRef.current)?.focus();
    // Any other change that took the focused button away: the first one the row has now. A
    // button that is still there was left on purpose, by a click outside the row.
    const active = document.activeElement;
    if ((active === null || active === document.body) && focusedRef.current?.isConnected === false) {
      (chooseRef.current ?? retryRef.current ?? cancelRef.current ?? dismissRef.current ?? rowRef.current)?.focus();
    }
    if (document.activeElement === rowRef.current) dismissRef.current?.focus();
  }, [u.status, u.cancelPending, u.noCancel]);
  return (
    <li
      ref={rowRef}
      tabIndex={u.versionOf || u.large ? -1 : undefined}
      data-upload-id={u.id}
      className="rounded-lg border border-border bg-card px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      onFocus={(event) => {
        rowHadFocusRef.current = true;
        focusedRef.current = event.target;
      }}
      onBlur={(event) => {
        // A null relatedTarget here is the focused button unmounting, not focus leaving the
        // row: keep the flag so the settle effect above can still move focus inside the row.
        if (
          event.relatedTarget instanceof Node &&
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          rowHadFocusRef.current = false;
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 basis-40 truncate text-sm font-medium text-foreground">{u.name}</p>
        <div className="flex shrink-0 items-center gap-2">
          {u.status === 'interrupted' && (
            <>
              <input
                ref={fileRef}
                type="file"
                className="sr-only"
                tabIndex={-1}
                aria-hidden="true"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  // The same file chosen again must fire again.
                  event.target.value = '';
                  if (file) onResume?.(u.id, file);
                }}
              />
              <Button
                ref={chooseRef}
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Choose file to resume ${u.name}`}
                onClick={() => fileRef.current?.click()}
              >
                Choose file
              </Button>
            </>
          )}
          {!u.noCancel && ((!settled && u.assetId === null && !u.cancelPending) || u.status === 'failed') && (
            <Button
              ref={cancelRef}
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Cancel upload of ${u.name}`}
              onClick={() => onCancel(u.id)}
            >
              Cancel
            </Button>
          )}
          {u.status === 'failed' && u.retryable && (
            <Button
              ref={retryRef}
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Retry upload of ${u.name}`}
              onClick={() => onRetry(u.id)}
            >
              Retry
            </Button>
          )}
          {settled && (
            <Button
              ref={dismissRef}
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Dismiss upload of ${u.name}`}
              onClick={() => onDismiss(u.id)}
            >
              Dismiss
            </Button>
          )}
        </div>
      </div>
      {u.status === 'uploading' && (
        <div
          role="progressbar"
          aria-label={`Uploading ${u.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-150"
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      <p
        className={`mt-1 flex flex-wrap justify-between gap-x-3 text-sm ${
          u.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'
        }`}
      >
        <span aria-live="polite" aria-atomic="true">
          {stateLine(u)}
        </span>
        {u.status === 'failed' && u.offersTrash && onOpenTrash && (
          <button
            type="button"
            onClick={onOpenTrash}
            className="font-medium text-primary underline underline-offset-2 cursor-pointer"
          >
            Open Trash
          </button>
        )}
        {showBytes && (
          <span className="tabular-nums">
            {formatBytes(u.sentBytes, Math.floor)} of {formatBytes(u.sizeBytes)}
          </span>
        )}
      </p>
    </li>
  );
};
