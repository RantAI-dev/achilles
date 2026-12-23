import type { RequestContext } from './auth';

/**
 * Whether any demo record still references the blob: a Drive version or thumbnail, a chat
 * attachment (voice messages are attachments with duration/waveform), room media or its
 * thumbnail, a meeting recording, or an image registered on a Doc or Slide. The server answers
 * the same question with the foreign keys `blob.reclaim` relies on; the demo does not model CRDT
 * snapshot pins.
 */
export function demoBlobInUse(ctx: RequestContext, orgId: string, blobId: string): boolean {
  if (ctx.store.workspaceFiles.imageRegistered(orgId, blobId)) return true;
  for (const version of ctx.store.workspaceFiles.versionsByAsset.values()) {
    if (version.orgId === orgId && (version.blobId === blobId || version.thumbnailBlobId === blobId)) {
      return true;
    }
  }
  for (const messages of ctx.store.chat.messagesByConversation.values()) {
    for (const message of messages) {
      if (message.attachments.some((attachment) => attachment.blobId === blobId)) {
        return true;
      }
    }
  }
  for (const item of ctx.store.calendar.roomMedia.values()) {
    if (item.orgId === orgId && (item.blobId === blobId || item.thumbnailBlobId === blobId)) {
      return true;
    }
  }
  for (const recordings of ctx.store.meetings.recordingsByMeeting.values()) {
    if (recordings.some((recording) => recording.orgId === orgId && recording.blobId === blobId)) {
      return true;
    }
  }
  return false;
}
