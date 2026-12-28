import React from 'react';
import { cn } from '../../../lib/cn';
import { AttachMenuButton } from '../attachments/AttachMenuButton';
import {
  AttachmentsEmptyState,
  AttachmentTile,
  LoadingAttachmentTile,
  LockedAttachmentTile,
  UnavailableAttachmentTile,
} from '../attachments/AttachmentTile';
import { hasDroppedFiles, ItemAttachmentModals } from '../attachments/ItemAttachmentModals';
import { ItemUploadProgressList } from '../attachments/ItemUploadManager';
import type { DemoItemResourcesState } from './useDemoItemResources';

export interface ItemAttachmentsSectionProps {
  state: DemoItemResourcesState;
}

/**
 * Attachments section for a demo work item: directly under Description, above Acceptance
 * criteria. Shows linked Workspace files (including restricted files), upload progress,
 * share warnings, notices, and the Attach / drop controls.
 */
export const ItemAttachmentsSection: React.FC<ItemAttachmentsSectionProps> = ({ state }) => {
  const {
    app,
    item,
    isGuest,
    canEdit,
    canAttach,
    attachmentLinks,
    attachmentCount,
    alreadyLinkedAssetIds,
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
    attachmentNotice,
    modalPeople,
    uploads,
    attachFromDrive,
    unlinkRow,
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

      {dragOver && canAttach && attachmentLinks.length > 0 && (
        <p className="text-xs font-medium text-primary">Drop files to upload and attach</p>
      )}

      {uploads.rows.length > 0 && (
        <ItemUploadProgressList
          rows={uploads.rows}
          onCancel={uploads.cancel}
          onRetryUpload={uploads.retryUpload}
          onRetryLink={uploads.retryLink}
          onDismiss={uploads.dismiss}
        />
      )}

      {attachmentLinks.length === 0 ? (
        <AttachmentsEmptyState canAttach={canAttach} dragOver={dragOver} />
      ) : (
        <ul ref={attachmentListRef} className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          {attachmentLinks.map(({ link, asset, locked, isPending }, index) => {
            if (locked) {
              return <LockedAttachmentTile key={link.id} />;
            }
            if (isPending) {
              return <LoadingAttachmentTile key={link.id} />;
            }
            if (!asset) {
              return <UnavailableAttachmentTile key={link.id} />;
            }
            return (
              <AttachmentTile
                key={link.id}
                asset={asset}
                addedBy={link.addedByName ?? asset.owner.displayName}
                canUnlink={canEdit && !isGuest && link.relation !== 'origin'}
                onPreview={setPreviewAsset}
                onUnlink={() => unlinkRow(link.id, true, index)}
              />
            );
          })}
        </ul>
      )}

      {attachmentNotice && (
        <p role="status" className="text-xs text-muted-foreground">
          {attachmentNotice}
        </p>
      )}

      <ItemAttachmentModals
        itemLabel={item.key ?? item.title}
        people={modalPeople}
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
        warningClassName="mt-2"
      />
    </section>
  );
};
