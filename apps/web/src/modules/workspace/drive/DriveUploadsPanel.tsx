import React from 'react';
import { X } from 'lucide-react';
import { ERROR_CODES } from '../../../api/error-codes.gen';
import type { UploadSource } from '../../../api/clients/blobs';
import { STORAGE_OFF_MESSAGE } from '../../../api/uploadLimits';
import { Button } from '../../../components/ui/button';
import type { DriveUploadsHandle } from '../uploads/driveUploadsHook';
import type { UploadItem } from '../uploads/useDriveUploads';
import { DriveUploadRow } from './DriveUploadRow';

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
  onResume?: (id: string, file: UploadSource) => void;
}

/** One row per queued file: name, progress, and the cancel / retry / dismiss its state allows. */
export const DriveUploadsPanel: React.FC<DriveUploadsPanelProps> = ({
  uploads,
  onCancel,
  onRetry,
  onDismiss,
  onOpenTrash,
  onResume,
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
        <DriveUploadRow
          key={upload.id}
          upload={upload}
          onCancel={onCancel}
          onRetry={onRetry}
          onDismiss={handleDismiss}
          onOpenTrash={onOpenTrash}
          onResume={onResume}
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
      onResume={driveUploads.resume}
    />
  </>
);
