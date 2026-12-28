import type { AssetResponse } from '../../../api/clients/workspace';

export interface StagedUploadAttachment {
  id: string;
  kind: 'upload';
  file: File;
}

export interface StagedDriveAttachment {
  id: string;
  kind: 'drive';
  asset: AssetResponse;
  shareWithWorkPeople: boolean;
}

export type DraftAttachment = StagedUploadAttachment | StagedDriveAttachment;

export interface ResolvedCreateAttachment {
  kind: 'upload';
  file: File;
  shareWithWorkPeople: boolean;
}

export interface ResolvedCreateDriveAttachment {
  kind: 'drive';
  asset: AssetResponse;
  shareWithWorkPeople: boolean;
}

export type CreateAttachmentPlan = ResolvedCreateAttachment | ResolvedCreateDriveAttachment;

let draftAttachmentSeq = 0;

export function stageUploadFiles(files: readonly File[]): StagedUploadAttachment[] {
  return files.map((file) => {
    draftAttachmentSeq += 1;
    return {
      id: `upload-${draftAttachmentSeq}`,
      kind: 'upload',
      file,
    };
  });
}

export function stageDriveAsset(
  asset: AssetResponse,
  shareWithWorkPeople: boolean,
): StagedDriveAttachment {
  return {
    id: `drive:${asset.id}`,
    kind: 'drive',
    asset,
    shareWithWorkPeople,
  };
}

/**
 * Resolves the per-file share choice when Create is submitted: uploads follow the upload share
 * checkbox (only when other recipients exist on the draft), while Drive files keep the choice
 * made in the Drive picker.
 */
export function resolveCreateAttachmentPlan(
  staged: readonly DraftAttachment[],
  shareUploads: boolean,
  hasOtherRecipients: boolean,
): CreateAttachmentPlan[] {
  return staged.map((entry) =>
    entry.kind === 'upload'
      ? {
          kind: 'upload',
          file: entry.file,
          shareWithWorkPeople: shareUploads && hasOtherRecipients,
        }
      : {
          kind: 'drive',
          asset: entry.asset,
          shareWithWorkPeople: entry.shareWithWorkPeople && hasOtherRecipients,
        },
  );
}
