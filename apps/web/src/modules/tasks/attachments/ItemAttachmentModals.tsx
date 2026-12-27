import React from 'react';
import { X } from 'lucide-react';
import type { AssetResponse } from '../../../api/clients/workspace';
import { DriveFilePickerDialog } from './DriveFilePickerDialog';
import { FilePreviewDialog } from './FilePreviewDialog';
import { ItemUploadDialog, type ShareWarningItem } from './ItemUploadManager';
import type { WorkPerson } from './workPeople';

export function hasDroppedFiles(event: React.DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

export function focusNextRowOrTrigger(
  list: HTMLUListElement | null,
  targetIndex: number,
  trigger: HTMLButtonElement | null,
) {
  if (list && list.children.length > 0) {
    const idx = Math.min(targetIndex, list.children.length - 1);
    const candidate = list.children[idx]?.querySelector<HTMLElement>(
      'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    );
    if (candidate) {
      candidate.focus();
      return;
    }
  }
  trigger?.focus();
}

export interface ItemAttachmentModalsProps {
  itemLabel: string;
  /** The people on the item, without the viewer, who can open the item. */
  people: readonly WorkPerson[];
  /** Shown in place of their names while they are not known. */
  peopleNote?: string;
  currentUserId: string;
  isGuest: boolean;
  alreadyLinkedAssetIds: ReadonlySet<string>;
  drivePickerOpen: boolean;
  onDrivePickerOpenChange: (open: boolean) => void;
  onAttachFromDrive: (asset: AssetResponse, shareWithWorkPeople: boolean) => Promise<string | null>;
  uploadOpen: boolean;
  onUploadOpenChange: (open: boolean) => void;
  droppedFiles: readonly File[];
  onStartUpload: (files: readonly File[], shareWithWorkPeople: boolean) => void;
  previewAsset: AssetResponse | null;
  onClosePreview: () => void;
  onOpenInDrive: (assetId: string) => void;
  shareWarnings: readonly ShareWarningItem[];
  onDismissShareWarning: (id: string) => void;
  warningClassName?: string;
}

/** Shared share-warning banners and Drive picker / Upload / Preview dialogs for server and demo. */
export const ItemAttachmentModals: React.FC<ItemAttachmentModalsProps> = ({
  itemLabel,
  people,
  peopleNote,
  currentUserId,
  isGuest,
  alreadyLinkedAssetIds,
  drivePickerOpen,
  onDrivePickerOpenChange,
  onAttachFromDrive,
  uploadOpen,
  onUploadOpenChange,
  droppedFiles,
  onStartUpload,
  previewAsset,
  onClosePreview,
  onOpenInDrive,
  shareWarnings,
  onDismissShareWarning,
  warningClassName,
}) => (
  <>
    {shareWarnings.map((warning) => (
      <div
        key={warning.id}
        role="alert"
        className={`cal-tone-orange flex items-start justify-between gap-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)] ${warningClassName ?? ''}`}
      >
        <span>{warning.text}</span>
        <button
          type="button"
          aria-label="Dismiss sharing warning"
          onClick={() => onDismissShareWarning(warning.id)}
          className="grid h-6 w-6 shrink-0 place-items-center rounded hover:bg-black/10 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    ))}

    <DriveFilePickerDialog
      open={drivePickerOpen}
      onOpenChange={onDrivePickerOpenChange}
      itemLabel={itemLabel}
      people={people}
      peopleNote={peopleNote}
      currentUserId={currentUserId}
      isGuest={isGuest}
      alreadyLinkedAssetIds={alreadyLinkedAssetIds}
      onAttach={onAttachFromDrive}
    />

    <ItemUploadDialog
      open={uploadOpen}
      onOpenChange={onUploadOpenChange}
      droppedFiles={droppedFiles}
      itemLabel={itemLabel}
      people={people}
      peopleNote={peopleNote}
      isGuest={isGuest}
      onStartUpload={onStartUpload}
    />

    <FilePreviewDialog
      asset={previewAsset}
      onClose={onClosePreview}
      onOpenInDrive={onOpenInDrive}
    />
  </>
);
