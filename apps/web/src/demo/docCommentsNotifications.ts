// The demo's docs notification source (crates/achilles-server/src/notifications/docs_source.rs):
// the three kinds, who may still read a row, and the recount after a delete.

import { personHolds } from './docCommentsAccess';
import type { DocCommentRecord } from './docCommentsStore';
import type { NotificationDraft, NotificationRecord } from './notificationsStore';
import type { DemoStore } from './store';
import type { AssetRecord } from './workspaceStore';

/** A comment row needs commenter on its document now; a body mention only needs view access. */
export function isDocsTargetVisible(store: DemoStore, row: NotificationRecord, orgId: string, userId: string): boolean {
  const { type, id, parentId } = row.target;
  const comment = type === 'doc_comment' ? store.docComments.comments.get(id) : undefined;
  if (type === 'doc_comment' && (!comment || comment.assetId !== parentId)) return false;
  const asset = store.workspace.assets.get(comment ? comment.assetId : id);
  if (!asset || asset.orgId !== orgId || asset.trashedAt !== null) return false;
  return personHolds(store, asset, userId, comment ? 'commenter' : 'viewer');
}

/** Like the server's consumer, writes no row for a person who could not read it. */
function ingestVisible(store: DemoStore, draft: NotificationDraft): void {
  const row = { target: draft.target } as NotificationRecord;
  if (isDocsTargetVisible(store, row, draft.recipientOrgId, draft.recipientUserId)) {
    store.notifications.ingestDraft(store, draft);
  }
}

export function notifyComment(
  store: DemoStore,
  kind: 'docs_comment_mention' | 'docs_comment_reply',
  comment: DocCommentRecord,
  actorId: string,
  recipients: Iterable<string>,
): void {
  for (const recipientUserId of recipients) {
    ingestVisible(store, {
      recipientOrgId: comment.orgId,
      recipientUserId,
      kind,
      source: 'docs',
      actorId,
      target: { type: 'doc_comment', id: comment.id, parentId: comment.assetId },
      preview: comment.body,
      groupKey: null,
      groupSeq: null,
    });
  }
}

export function notifyBodyMention(store: DemoStore, asset: AssetRecord, actorId: string, recipients: Iterable<string>): void {
  const groupSeq = store.nextSeq();
  for (const recipientUserId of recipients) {
    ingestVisible(store, {
      recipientOrgId: asset.orgId,
      recipientUserId,
      kind: 'docs_mention',
      source: 'docs',
      actorId,
      target: { type: 'asset', id: asset.id, parentId: null },
      preview: asset.title,
      groupKey: `mention:${asset.id}:${actorId}`,
      groupSeq,
    });
  }
}

/** Asks everyone with an unread row of a deleted comment to count again. */
export function recountDeletedComments(store: DemoStore, orgId: string, commentIds: readonly string[]): void {
  const ids = new Set(commentIds);
  const recipients = new Set(
    store.notifications.rows
      .filter((r) => r.orgId === orgId && r.source === 'docs' && !r.isRead && ids.has(r.target.id))
      .map((r) => r.recipientId),
  );
  for (const userId of recipients) store.notifications.publishRestricted(store, orgId, userId);
}
