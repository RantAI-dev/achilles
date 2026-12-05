import { NIL_UUID, requireConversationMember } from './handlers/chatShared';
import type { NotificationRecord } from './notificationsStore';
import type { DemoStore } from './store';

/**
 * The same visibility question the list asks (docs/notifications.md, W2-14): a chat row counts
 * only while its viewer is still on the conversation's roster. Writers from unmigrated modules
 * (`demo` source) are never restricted.
 */
export function isTargetVisible(
  store: DemoStore,
  row: NotificationRecord,
  orgId: string,
  userId: string
): boolean {
  if (row.source === 'chat') {
    const convId = row.target.type === 'conversation' ? row.target.id : row.target.parentId;
    if (!convId || convId === NIL_UUID) return false;
    return requireConversationMember(store, convId, orgId, userId) !== null;
  }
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
