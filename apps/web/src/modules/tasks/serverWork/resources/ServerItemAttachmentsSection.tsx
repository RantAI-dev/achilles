import React from 'react';
import { formatMutationError } from '../../../../api/errors';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import { AttachMenuButton } from '../../attachments/AttachMenuButton';
import {
  AttachmentsEmptyState,
  AttachmentTile,
  LoadingAttachmentTile,
  LockedAttachmentTile,
  UnavailableAttachmentTile,
} from '../../attachments/AttachmentTile';
import { hasDroppedFiles, ItemAttachmentModals } from '../../attachments/ItemAttachmentModals';
import { ItemUploadProgressList } from '../../attachments/ItemUploadManager';
import {
  canDetachServerLink,
  type ServerItemResourcesState,
} from './useServerItemResources';

export interface ServerItemAttachmentsSectionProps {
  state: ServerItemResourcesState;
}

/**
 * Attachments section for a server work item: directly under Description, above Acceptance
 * criteria. Shows every linked Workspace file (including restricted files), upload progress,
 * errors, notices, share warnings, and the Attach / drop controls.
 */
export const ServerItemAttachmentsSection: React.FC<ServerItemAttachmentsSectionProps> = ({
  state,
}) => {
  const {
    app,
    item,
    isGuest,
    canUseWorkspace,
    canAttach,
    linksQuery,
    refused,
    attachmentRows,
    attachmentCount,
    linkedAssets,
    alreadyLinkedAssetIds,
    addedByMap,
    pendingId,
    attachmentError,
    attachmentNotice,
    drivePickerOpen,
    setDrivePickerOpen,
    uploadOpen,
    changeUploadOpen,
    droppedFiles,
    openUploadWithDroppedFiles,
    previewAsset,
    setPreviewAsset,
    dragOver,
    setDragOver,
    shareable,
    uploads,
    attachFromDrive,
    unlink,
    sectionRef,
    attachTriggerRef,
    attachmentListRef,
  } = state;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label="Attachments"
      className={cn(
        'mt-7 space-y-2.5 rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40',
        dragOver && canAttach && 'border border-dashed border-primary bg-primary/5 p-2',
      )}
      onDragOver={(event) => {
        if (!canAttach || !hasDroppedFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragOver(false);
      }}
      onDrop={(event) => {
        if (!canAttach || !hasDroppedFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setDragOver(false);
        const files = Array.from(event.dataTransfer?.files ?? []);
        openUploadWithDroppedFiles(files);
      }}
    >
      <div className="flex min-h-8 items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[13px] font-semibold text-foreground">Attachments</h3>
          {attachmentCount > 0 && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-fg-2">
              {attachmentCount}
            </span>
          )}
        </div>
        {canAttach && (
          <AttachMenuButton
            triggerRef={attachTriggerRef}
            onPickFromDrive={() => setDrivePickerOpen(true)}
            onUpload={() => changeUploadOpen(true)}
          />
        )}
      </div>

      {dragOver && canAttach && attachmentRows.length > 0 && (
        <p className="text-xs font-medium text-primary">Drop files to upload and attach</p>
      )}

      <ItemUploadProgressList
        rows={uploads.rows}
        onCancel={uploads.cancel}
        onRetryUpload={uploads.retryUpload}
        onRetryLink={uploads.retryLink}
        onDismiss={uploads.dismiss}
      />

      {linksQuery.isPending ? (
        <p role="status" className="text-[13px] text-fg-3">
          Loading attachments…
        </p>
      ) : linksQuery.isError ? (
        refused ? (
          <p role="status" className="text-[13px] text-fg-3">
            Attachments are not available.
          </p>
        ) : (
          <div className="space-y-2">
            <p
              role="alert"
              className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
            >
              {formatMutationError(linksQuery.error)}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void linksQuery.refetch()}
              className="max-md:h-11"
            >
              Retry
            </Button>
          </div>
        )
      ) : attachmentRows.length === 0 ? (
        <AttachmentsEmptyState canAttach={canAttach} dragOver={dragOver} />
      ) : (
        <ul ref={attachmentListRef} className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          {attachmentRows.map((row, index) => {
            const source = row.source;
            const assetEntry = source ? linkedAssets.get(source.resourceId) : undefined;
            if (row.restricted || !source || !row.hasOpenAccess || !canUseWorkspace || assetEntry?.locked) {
              return (
                <LockedAttachmentTile
                  key={row.id ?? row.linkId ?? `locked-file-${index}`}
                />
              );
            }
            if (assetEntry?.asset) {
              return (
                <AttachmentTile
                  key={row.id ?? row.linkId ?? `file-${index}`}
                  asset={assetEntry.asset}
                  addedBy={addedByMap[assetEntry.asset.id] ?? assetEntry.asset.owner.displayName}
                  relationLabel={row.relation === 'origin' ? 'Source' : undefined}
                  canUnlink={canDetachServerLink(row, item, isGuest)}
                  unlinking={pendingId === row.linkId}
                  onPreview={setPreviewAsset}
                  onUnlink={() => void unlink(row, index)}
                />
              );
            }
            if (assetEntry?.isPending) {
              return (
                <LoadingAttachmentTile
                  key={row.id ?? row.linkId ?? `loading-file-${index}`}
                />
              );
            }
            return (
              <UnavailableAttachmentTile
                key={row.id ?? row.linkId ?? `unavailable-file-${index}`}
                title={row.title}
              />
            );
          })}
        </ul>
      )}

      {attachmentError && (
        <p
          role="alert"
          className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
        >
          {attachmentError}
        </p>
      )}
      {attachmentNotice && (
        <p role="status" className="text-xs text-fg-2">
          {attachmentNotice}
        </p>
      )}

      <ItemAttachmentModals
        itemLabel={item.key}
        people={shareable.people}
        peopleNote={shareable.note}
        currentUserId={app.currentUser.id}
        isGuest={isGuest}
        alreadyLinkedAssetIds={alreadyLinkedAssetIds}
        drivePickerOpen={drivePickerOpen}
        onDrivePickerOpenChange={setDrivePickerOpen}
        onAttachFromDrive={attachFromDrive}
        uploadOpen={uploadOpen}
        onUploadOpenChange={changeUploadOpen}
        droppedFiles={droppedFiles}
        onStartUpload={(files, share) => uploads.startUpload(files, share)}
        previewAsset={previewAsset}
        onClosePreview={() => setPreviewAsset(null)}
        onOpenInDrive={(assetId) => app.openWorkspaceAsset(assetId)}
        shareWarnings={uploads.shareWarnings}
        onDismissShareWarning={uploads.dismissShareWarning}
      />
    </section>
  );
};
