import React from 'react';
import { X } from 'lucide-react';
import { ERROR_CODES } from '../../../api/error-codes.gen';
import { STORAGE_OFF_MESSAGE } from '../../../api/uploadLimits';
import { formatMutationError, isApiError } from '../../../api/errors';
import { Button } from '../../../components/ui/button';
import type { DriveUploadsHandle } from '../uploads/driveUploadsHook';
import type { UploadItem } from '../uploads/useDriveUploads';

interface DriveStorageLimitBannerProps {
  visible: boolean;
  onDismiss: () => void;
  /** Opens the Trash view (not the purge itself), where space can be freed. */
  onOpenTrash?: () => void;
}

/** The one banner a storage-limit refusal raises above the file list, worded by the registry. */
export const DriveStorageLimitBanner: React.FC<DriveStorageLimitBannerProps> = ({
  visible,
  onDismiss,
  onOpenTrash,
}) => {
  if (!visible) return null;
  return (
    <div
      role="alert"
      className="mb-3 flex items-start justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3"
    >
      <p className="text-sm text-foreground">
        {ERROR_CODES.workspace_storage_limit_reached.message}{' '}
        {onOpenTrash && (
          <button
            type="button"
            onClick={onOpenTrash}
            className="font-medium text-primary underline underline-offset-2 cursor-pointer"
          >
            Empty Trash
          </button>
        )}
      </p>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label="Dismiss storage limit message"
        onClick={onDismiss}
        className="shrink-0"
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  );
};

const STEP_LABELS: Record<string, string> = {
  hashing: 'Preparing upload…',
  starting: 'Starting upload…',
  finishing: 'Finishing upload…',
  attaching: 'Adding to Drive…',
};

function stepLabel(upload: UploadItem): string {
  if (upload.cancelPending) return 'Cancelling…';
  if (upload.versionOf && upload.status === 'attaching') return 'Saving the new version…';
  return STEP_LABELS[upload.status] ?? 'Uploading…';
}

function errorLine(upload: UploadItem): string {
  if (upload.message) return upload.message;
  if (isApiError(upload.error, 'payload_too_large')) return 'This file is too large to upload.';
  if (isApiError(upload.error) && upload.error.status === 503) {
    return 'Uploads are unavailable right now. Try again later.';
  }
  return formatMutationError(upload.error);
}

interface UploadRowProps {
  upload: UploadItem;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
  onOpenTrash?: () => void;
}

const UploadRow: React.FC<UploadRowProps> = ({ upload: u, onCancel, onRetry, onDismiss, onOpenTrash }) => {
  const settled = u.status === 'done' || u.status === 'failed' || u.status === 'cancelled';
  const percent = Math.round(u.progress * 100);
  // Settling takes Cancel/Retry out of the DOM: without this, keyboard focus falls to the page
  // body. While focus is in the row, a cancel moves it to Dismiss, a cancel that failed (the
  // row returns as failed) moves it back to Retry, and a retry that runs moves it to Cancel
  // and then to Dismiss when the file lands. A sent version has no button until its answer is
  // here, so the row itself holds the focus meanwhile.
  const rowRef = React.useRef<HTMLLIElement>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const dismissRef = React.useRef<HTMLButtonElement>(null);
  const retryRef = React.useRef<HTMLButtonElement>(null);
  const rowHadFocusRef = React.useRef(false);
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
  }, [u.status, u.noCancel]);
  return (
    <li
      ref={rowRef}
      tabIndex={u.versionOf ? -1 : undefined}
      data-upload-id={u.id}
      className="rounded-lg border border-border bg-card px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      onFocus={() => {
        rowHadFocusRef.current = true;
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
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 truncate text-sm font-medium text-foreground">{u.name}</p>
        <div className="flex shrink-0 items-center gap-2">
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
      {u.status === 'failed' ? (
        <p className="mt-1 text-sm text-destructive">
          {errorLine(u)}{' '}
          {u.offersTrash && onOpenTrash && (
            <button
              type="button"
              onClick={onOpenTrash}
              className="font-medium text-primary underline underline-offset-2 cursor-pointer"
            >
              Open Trash
            </button>
          )}
        </p>
      ) : u.status === 'done' ? (
        <p className="mt-1 text-sm text-muted-foreground">
          {u.versionOf ? 'New version saved' : 'Added to Drive'}
          {u.note ? `. ${u.note}` : ''}
        </p>
      ) : u.status === 'cancelled' ? (
        <p className="mt-1 text-sm text-muted-foreground">Upload cancelled</p>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">
          {stepLabel(u)}
        </p>
      )}
    </li>
  );
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A control the browser will actually land focus on: connected, enabled, and not hidden by an
 * inert/hidden/aria-hidden ancestor or by display/visibility. A closed dock's inert resize
 * control matches the focusable selector but refuses focus, so it must never be picked.
 */
function isVisiblyFocusable(el: HTMLElement): boolean {
  if (!el.isConnected || (el as HTMLButtonElement).disabled) return false;
  let node: Node | null = el;
  while (node && node.nodeType === Node.ELEMENT_NODE) {
    const current = node as HTMLElement;
    if (
      current.hasAttribute('inert') ||
      (current as HTMLElement & { inert?: boolean }).inert === true ||
      current.hasAttribute('hidden') ||
      current.getAttribute('aria-hidden') === 'true'
    ) {
      return false;
    }
    try {
      const style = window.getComputedStyle(current);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse'
      ) {
        return false;
      }
    } catch {
      // A node mid-unmount can refuse a computed style; the focus check below decides.
    }
    node = node.parentNode;
  }
  return true;
}

function tryFocus(el: HTMLElement): boolean {
  if (!isVisiblyFocusable(el)) return false;
  el.focus();
  return document.activeElement === el;
}

/** Where focus goes once the dismissed row (and maybe its banner) has committed away. */
interface DismissFocusPlan {
  dismissedId: string;
  followingRowIds: string[];
  precedingRowIds: string[];
  outsideCandidates: HTMLElement[];
}

function applyDismissFocus(plan: DismissFocusPlan): void {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-upload-id]'));
  for (const id of [...plan.followingRowIds, ...plan.precedingRowIds]) {
    const row = rows.find((candidate) => candidate.dataset.uploadId === id);
    if (!row) continue;
    for (const el of Array.from(row.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))) {
      if (tryFocus(el)) return;
    }
  }
  // Candidates were captured before the dismissal: one that unmounted with the row (the
  // storage banner's own Dismiss) is disconnected now and skipped for the next survivor.
  for (const el of plan.outsideCandidates) {
    if (tryFocus(el)) return;
  }
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))) {
    if (tryFocus(el)) return;
  }
}

interface DriveUploadsPanelProps {
  uploads: UploadItem[];
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
  onOpenTrash?: () => void;
}

/** One row per queued file: name, progress, and the cancel / retry / dismiss its state allows. */
export const DriveUploadsPanel: React.FC<DriveUploadsPanelProps> = ({
  uploads,
  onCancel,
  onRetry,
  onDismiss,
  onOpenTrash,
}) => {
  const listRef = React.useRef<HTMLUListElement>(null);
  const pendingFocusRef = React.useRef<DismissFocusPlan | null>(null);
  // Dismiss unmounts the focused button, which drops focus to the body, and may unmount the
  // storage banner in the same commit. The plan is therefore applied here, after that commit,
  // and this hook sits above the empty return so it still runs when the last row dismisses
  // and the panel itself returns null.
  React.useLayoutEffect(() => {
    const plan = pendingFocusRef.current;
    if (!plan) return;
    pendingFocusRef.current = null;
    if (uploads.some((upload) => upload.id === plan.dismissedId)) return;
    applyDismissFocus(plan);
  }, [uploads]);
  // When focus is in the row being dismissed, record every following row's id, then every
  // preceding row's, then the visible controls outside the panel (following first, then
  // preceding nearest-first). The layout effect above resolves them against the committed
  // DOM, so a candidate that unmounted with the dismissal is skipped.
  const handleDismiss = (id: string) => {
    const list = listRef.current;
    const active = document.activeElement;
    if (list && active instanceof Node) {
      const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-upload-id]'));
      const index = rows.findIndex((row) => row.dataset.uploadId === id);
      if (index >= 0 && rows[index].contains(active)) {
        const rowIds = rows.map((row) => row.dataset.uploadId ?? '');
        const outside = (el: HTMLElement) =>
          !(list.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_CONTAINED_BY);
        const focusables = Array.from(
          document.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter(isVisiblyFocusable);
        const followingOutside = focusables.filter(
          (el) =>
            outside(el) && list.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING
        );
        const precedingOutside = focusables
          .filter(
            (el) =>
              outside(el) && list.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING
          )
          .reverse();
        pendingFocusRef.current = {
          dismissedId: id,
          followingRowIds: rowIds.slice(index + 1),
          precedingRowIds: rowIds.slice(0, index).reverse(),
          outsideCandidates: [...followingOutside, ...precedingOutside],
        };
      }
    }
    onDismiss(id);
  };
  if (uploads.length === 0) return null;
  return (
    <ul ref={listRef} aria-label="Uploads" className="mb-3 space-y-2">
      {uploads.map((upload) => (
        <UploadRow
          key={upload.id}
          upload={upload}
          onCancel={onCancel}
          onRetry={onRetry}
          onDismiss={handleDismiss}
          onOpenTrash={onOpenTrash}
        />
      ))}
    </ul>
  );
};

/** Why Upload is not offered at all: the server has no object storage configured. */
export const DriveStorageUnavailableNote: React.FC = () => (
  <p className="mb-3 text-sm text-muted-foreground">{STORAGE_OFF_MESSAGE}</p>
);

/** The banner and the uploads panel sit above the file list while any upload is in flight or failed. */
export const DriveUploadsFeedback: React.FC<{
  driveUploads: DriveUploadsHandle;
  onOpenTrash?: () => void;
}> = ({ driveUploads, onOpenTrash }) => (
  <>
    <DriveStorageLimitBanner
      visible={driveUploads.quotaReached}
      onDismiss={driveUploads.dismissQuotaBanner}
      onOpenTrash={onOpenTrash}
    />
    <DriveUploadsPanel
      uploads={driveUploads.uploads}
      onCancel={driveUploads.cancel}
      onRetry={driveUploads.retry}
      onDismiss={driveUploads.dismiss}
      onOpenTrash={onOpenTrash}
    />
  </>
);
