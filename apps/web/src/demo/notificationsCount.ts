import { isVisibleToMember } from './chatHistoryVisibility';
import { NIL_UUID, requireConversationMember } from './handlers/chatShared';
import type { NotificationRecord } from './notificationsStore';
import type { DemoStore } from './store';
import { isWorkTargetVisible } from './workNotifications';
import { canViewAsset } from './workspaceAccess';

/**
 * The same visibility question the list asks (docs/notifications.md, W2-14): a chat row counts
 * only while its viewer is still on the conversation's roster. Writers from unmigrated modules
 * (`demo` source) are never restricted. A `calls` row targets its conversation, so it follows the same
 * roster rule.
 */
export function isTargetVisible(
  store: DemoStore,
  row: NotificationRecord,
  orgId: string,
  userId: string
): boolean {
  // A meeting invite stays readable while the viewer's row is seated: a kick keeps the row, so it reads restricted.
  if (row.source === 'calls' && row.target.type === 'meeting') {
    const meeting = store.meetings.meetings.get(row.target.id);
    const participant = meeting ? store.meetings.findParticipantOf(meeting, orgId, userId) : undefined;
    return participant !== undefined && participant.admissionState !== 'rejected';
  }
  if (row.source === 'chat' || row.source === 'calls') {
    const convId = row.target.type === 'conversation' ? row.target.id : row.target.parentId;
    if (!convId || convId === NIL_UUID) return false;
    const conv = requireConversationMember(store, convId, orgId, userId);
    if (!conv) return false;
    if (row.target.type !== 'message') return true;
    // W2-13: a message row stays restricted while the viewer's current roster row cannot see the message.
    const msg = store.chat.messagesByConversation.get(conv.id)?.find((m) => m.id === row.target.id);
    return msg === undefined || isVisibleToMember(store.chat.findMember(conv, orgId, userId), msg);
  }
  if (row.source === 'calendar') {
    // A calendar row stays readable while the viewer is still on the event (the organizer or an attendee).
    const ev = store.calendar.events.get(row.target.id);
    return ev !== undefined && ev.orgId === orgId && (ev.organizerId === userId || ev.attendees.some((a) => a.userId === userId));
  }
  if (row.source === 'workspace' && row.target.type === 'asset') {
    // A share row stays readable while its asset is live and the viewer may still view it.
    const asset = store.workspace.assets.get(row.target.id);
    if (!asset || asset.orgId !== orgId || asset.trashedAt !== null) return false;
    const user = store.users.get(userId);
    const membership = store.findMembership(orgId, userId);
    const org = store.orgs.get(orgId);
    if (!user || !membership || !org) return false;
    return canViewAsset(store, asset, { userId, orgId, role: membership.role, user, membership, org });
  }
  if (row.source === 'docs') {
    // An old document row stays readable while its file is live and the viewer may still view it.
    const assetId = row.target.type === 'doc_comment' ? row.target.parentId : row.target.id;
    const asset = assetId ? store.workspace.assets.get(assetId) : undefined;
    if (!asset || asset.orgId !== orgId || asset.trashedAt !== null) return false;
    const user = store.users.get(userId);
    const membership = store.findMembership(orgId, userId);
    const org = store.orgs.get(orgId);
    if (!user || !membership || !org) return false;
    return canViewAsset(store, asset, { userId, orgId, role: membership.role, user, membership, org });
  }
  if (row.source === 'work' || row.target.type === 'work_item') return isWorkTargetVisible(store, row, orgId, userId);
  return row.source === 'demo';
}

/** Every `unreadCount` uses this rule: unread rows the list would show unrestricted. */
export function countVisibleUnread(
  store: DemoStore,
  rows: readonly NotificationRecord[],
  orgId: string,
  userId: string
): number {
  let count = 0;
  for (const r of rows) {
    if (r.orgId === orgId && r.recipientId === userId && !r.isRead && isTargetVisible(store, r, orgId, userId)) {
      count += 1;
    }
  }
  return count;
}
