import React, { useMemo, useRef, useState } from 'react';
import { FolderOpen, Paperclip, Upload, X } from 'lucide-react';
import type { AssetResponse } from '../../../api/clients/workspace';
import { Button } from '../../../components/ui/button';
import { Checkbox } from '../../../components/ui/checkbox';
import { cn } from '../../../lib/cn';
import { formatBytes } from '../../../lib/formatBytes';
import { DriveFilePickerDialog } from './DriveFilePickerDialog';
import { hasDroppedFiles } from './ItemAttachmentModals';
import {
  resolveStagedDriveRecipients,
  stageDriveAsset,
  stageUploadFiles,
  type DraftAttachment,
} from './draftAttachments';
import {
  describeShareRecipients,
  formatNameList,
  KEEP_DRIVE_ACCESS_NOTICE,
  type WorkPerson,
} from './workPeople';

export interface CreateWorkAttachmentsFieldProps {
  attachments: readonly DraftAttachment[];
  onAttachmentsChange: React.Dispatch<React.SetStateAction<DraftAttachment[]>>;
  shareUploads: boolean;
  onShareUploadsChange: (checked: boolean) => void;
  /** People named on the draft other than the current user. */
  recipients: readonly WorkPerson[];
  currentUserId: string;
  isGuest: boolean;
  itemLabel: string;
  disabled?: boolean;
}

function attachmentName(entry: DraftAttachment): string {
  if (entry.kind === 'upload') return entry.file.name;
  return entry.asset.currentVersion?.filename ?? entry.asset.title;
}

function attachmentMeta(entry: DraftAttachment, recipients: readonly WorkPerson[]): string {
  if (entry.kind === 'upload') {
    return formatBytes(entry.file.size) || '0 B';
  }
  const sizeBytes =
    entry.asset.currentVersion?.sizeBytes ?? entry.asset.fileSummary?.sizeBytes ?? null;
  const size = sizeBytes !== null ? formatBytes(sizeBytes) : '';
  const base = size ? `${size} · From Drive` : 'From Drive';
  const shareRecipients = resolveStagedDriveRecipients(entry, recipients);
  if (shareRecipients.length > 0) {
    return `${base} · Viewer access for ${formatNameList(shareRecipients.map((person) => person.name))}`;
  }
  if (entry.shareWithWorkPeople) {
    return `${base} · Not shared (work people changed)`;
  }
  return `${base} · Not shared`;
}

/**
 * Attachments picker for the New work form. Stages device uploads and Drive picks locally without
 * uploading or linking anything until the work item exists.
 */
export const CreateWorkAttachmentsField: React.FC<CreateWorkAttachmentsFieldProps> = ({
  attachments,
  onAttachmentsChange,
  shareUploads,
  onShareUploadsChange,
  recipients,
  currentUserId,
  isGuest,
  itemLabel,
  disabled = false,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [drivePickerOpen, setDrivePickerOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const stagedDriveIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of attachments) {
      if (entry.kind === 'drive') ids.add(entry.asset.id);
    }
    return ids;
  }, [attachments]);

  const hasUploadFiles = useMemo(
    () => attachments.some((entry) => entry.kind === 'upload'),
    [attachments],
  );

  const hasSharedDriveAttachments = useMemo(
    () =>
      attachments.some(
        (entry) =>
          entry.kind === 'drive' &&
          resolveStagedDriveRecipients(entry, recipients).length > 0,
      ),
    [attachments, recipients],
  );

  const addFiles = (fileList: FileList | readonly File[] | null) => {
    if (!fileList || fileList.length === 0 || disabled) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    onAttachmentsChange((previous) => [...previous, ...stageUploadFiles(files)]);
  };

  const addDriveAsset = async (
    asset: AssetResponse,
    shareWithWorkPeople: boolean,
  ): Promise<string | null> => {
    const recipientIds = recipients
      .filter((person) => person.id !== asset.owner.id)
      .map((person) => person.id);
    onAttachmentsChange((previous) => {
      if (previous.some((entry) => entry.kind === 'drive' && entry.asset.id === asset.id)) {
        return previous;
      }
      return [...previous, stageDriveAsset(asset, shareWithWorkPeople, recipientIds)];
    });
    return null;
  };

  const removeAttachment = (id: string) => {
    onAttachmentsChange((previous) => previous.filter((entry) => entry.id !== id));
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">Attachments</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
            className="h-8 gap-1.5 px-2.5 text-xs max-md:h-11"
          >
            <Upload className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>Choose files</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => setDrivePickerOpen(true)}
            className="h-8 gap-1.5 px-2.5 text-xs max-md:h-11"
          >
            <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>From Drive</span>
          </Button>
        </div>
      </div>

      <input
        ref={inputRef}
        type="file"
        multiple
        disabled={disabled}
        aria-label="Choose files to attach"
        className="hidden"
        onChange={(event) => {
          addFiles(event.target.files);
          event.target.value = '';
        }}
      />

      <div
        data-create-attachments-drop=""
        onDragOver={(event) => {
          if (disabled || !hasDroppedFiles(event)) return;
          event.preventDefault();
          event.stopPropagation();
          setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDragOver(false);
        }}
        onDrop={(event) => {
          if (disabled || !hasDroppedFiles(event)) return;
          event.preventDefault();
          event.stopPropagation();
          setDragOver(false);
          addFiles(event.dataTransfer?.files ?? null);
        }}
        className={cn(
          'rounded-md border border-dashed px-3 py-2.5 transition-colors',
          dragOver
            ? 'border-primary bg-primary/5'
            : 'border-border/80 bg-muted/20',
        )}
      >
        {attachments.length === 0 ? (
          <p className="py-1 text-center text-xs text-fg-3">
            {dragOver
              ? 'Drop files to add them to this work'
              : 'Drop files here, choose files, or pick from Drive'}
          </p>
        ) : (
          <ul aria-label="Selected attachments" className="space-y-1">
            {attachments.map((entry) => {
              const name = attachmentName(entry);
              return (
                <li
                  key={entry.id}
                  className="flex items-center gap-2 rounded-md px-1 py-1 text-xs"
                >
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-foreground">{name}</span>
                    <span className="block truncate text-[11px] tabular-nums text-muted-foreground">
                      {attachmentMeta(entry, recipients)}
                    </span>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    aria-label={`Remove ${name}`}
                    onClick={() => removeAttachment(entry.id)}
                    className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground max-md:h-11"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Remove</span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {hasUploadFiles && recipients.length > 0 && (
        <div className="space-y-1">
          <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs font-medium text-foreground max-md:min-h-11">
            <Checkbox
              checked={shareUploads}
              onCheckedChange={onShareUploadsChange}
              disabled={disabled}
              aria-label="Let people on this work open the files"
            />
            <span>Let people on this work open the files</span>
          </label>
          <p className="pl-6 text-xs text-muted-foreground">
            {describeShareRecipients(recipients)}
          </p>
        </div>
      )}

      {!(hasUploadFiles && recipients.length > 0) && hasSharedDriveAttachments && (
        <p className="text-xs text-muted-foreground">{KEEP_DRIVE_ACCESS_NOTICE}</p>
      )}

      <DriveFilePickerDialog
        open={drivePickerOpen}
        onOpenChange={setDrivePickerOpen}
        itemLabel={itemLabel}
        people={recipients}
        currentUserId={currentUserId}
        isGuest={isGuest}
        alreadyLinkedAssetIds={stagedDriveIds}
        onAttach={addDriveAsset}
      />
    </div>
  );
};
