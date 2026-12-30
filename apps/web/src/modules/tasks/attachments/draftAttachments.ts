import type { AssetResponse } from '../../../api/clients/workspace';
import type { WorkPerson } from './workPeople';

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
  /** Ids of the people shown when the Drive picker share box was ticked. */
  shareRecipientIds: readonly string[];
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
  shareRecipientIds: readonly string[];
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
  shareRecipientIds: readonly string[] = [],
): StagedDriveAttachment {
  const uniqueIds = shareWithWorkPeople
    ? [...new Set(shareRecipientIds.filter((id) => id && id !== asset.owner.id))]
    : [];
  return {
    id: `drive:${asset.id}`,
    kind: 'drive',
    asset,
    shareWithWorkPeople: shareWithWorkPeople && uniqueIds.length > 0,
    shareRecipientIds: uniqueIds,
  };
}

/**
 * Returns the people a staged Drive file may still be shared with: only those who were shown
 * when the file was staged AND are still on the draft right now.
 */
export function resolveStagedDriveRecipients(
  entry: StagedDriveAttachment,
  currentRecipients: readonly WorkPerson[],
): WorkPerson[] {
  if (!entry.shareWithWorkPeople || entry.shareRecipientIds.length === 0) return [];
  const allowed = new Set(entry.shareRecipientIds);
  return currentRecipients.filter(
    (person) => person.id !== entry.asset.owner.id && allowed.has(person.id),
  );
}

/**
 * Resolves the per-file share choice when Create is submitted: uploads follow the upload share
 * checkbox (only when other recipients exist on the draft), while Drive files only share with
 * people who were both shown when staged and are still on the draft.
 */
export function resolveCreateAttachmentPlan(
  staged: readonly DraftAttachment[],
  shareUploads: boolean,
  recipients: readonly WorkPerson[],
): CreateAttachmentPlan[] {
  const hasOtherRecipients = recipients.length > 0;
  return staged.map((entry) => {
    if (entry.kind === 'upload') {
      return {
        kind: 'upload',
        file: entry.file,
        shareWithWorkPeople: shareUploads && hasOtherRecipients,
      };
    }
    const allowedIds = resolveStagedDriveRecipients(entry, recipients).map((person) => person.id);
    return {
      kind: 'drive',
      asset: entry.asset,
      shareWithWorkPeople: entry.shareWithWorkPeople && allowedIds.length > 0,
      shareRecipientIds: allowedIds,
    };
  });
}
