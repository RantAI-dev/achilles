import { parseUuid } from '../../http';
import { canSeeEvent } from '../../handlers/calendarRsvp';
import { findVisibleMessage } from '../../chatHistoryVisibility';
import { requireConversationMember } from '../../handlers/chatShared';
import { viewedAsset } from '../../workspaceAccess';
import type { WorkScope } from '../items/access';
import type { Schema } from '../state';

export interface ResolvedSource {
  title: string;
}

/** Live asset metadata only when the caller may view the asset and it is not trashed. */
export function resolveAssetByCaller(
  store: WorkScope['ctx']['store'],
  caller: WorkScope['caller'],
  assetId: string,
): ResolvedSource | undefined {
  const id = parseUuid(assetId);
  if (!id) return undefined;
  const asset = viewedAsset(store, caller, id);
  if (!asset || asset.trashedAt !== null) return undefined;
  return { title: asset.title };
}

/** Live asset metadata only when the caller may view the asset and it is not trashed. */
export function resolveAsset(work: WorkScope, assetId: string): ResolvedSource | undefined {
  return resolveAssetByCaller(work.ctx.store, work.caller, assetId);
}

function chatTitle(work: WorkScope, conversationId: string): string {
  const conv = work.ctx.store.chat.conversations.get(conversationId);
  if (!conv) return 'Conversation';
  if (conv.name !== null && conv.name !== '') return conv.name;
  const peer = conv.members.find(
    (m) => !(m.orgId === work.caller.orgId && m.userId === work.caller.userId),
  );
  const user = peer ? work.ctx.store.users.get(peer.userId) : undefined;
  return user ? user.displayName : 'Conversation';
}

function resolveChat(work: WorkScope, source: Schema['ResourceRef']): ResolvedSource | undefined {
  const { store } = work.ctx;
  const { caller } = work;
  if (source.resourceType === 'message') {
    const messageId = parseUuid(source.resourceId);
    if (!messageId) return undefined;
    for (const conv of store.chat.conversations.values()) {
      const message = store.chat.messagesByConversation
        .get(conv.id)
        ?.find((row) => row.id === messageId);
      if (!message) continue;
      const visibleConv = requireConversationMember(store, conv.id, caller.orgId, caller.userId);
      if (!visibleConv) return undefined;
      const member = store.chat.findMember(visibleConv, caller.orgId, caller.userId);
      if (!findVisibleMessage(store, visibleConv, member, messageId)) return undefined;
      return { title: chatTitle(work, visibleConv.id) };
    }
    return undefined;
  }
  const conversationId = parseUuid(source.resourceId);
  if (!conversationId) return undefined;
  const conv = requireConversationMember(store, conversationId, caller.orgId, caller.userId);
  if (!conv) return undefined;
  if ((source.partType ?? null) !== null) {
    const partId = source.partId ?? null;
    if (partId === null) return undefined;
    const messageId = parseUuid(partId);
    if (!messageId) return undefined;
    const member = store.chat.findMember(conv, caller.orgId, caller.userId);
    if (!findVisibleMessage(store, conv, member, messageId)) return undefined;
  }
  return { title: chatTitle(work, conv.id) };
}

function resolveMeeting(work: WorkScope, source: Schema['ResourceRef']): ResolvedSource | undefined {
  if (source.resourceType !== 'meeting') return undefined;
  const id = parseUuid(source.resourceId);
  if (!id) return undefined;
  const { store } = work.ctx;
  const { caller } = work;
  const meeting = store.meetings.meetings.get(id);
  if (!meeting) return undefined;
  const reachable = meeting.orgId === caller.orgId || (meeting.orgId === null && meeting.kind === 'call');
  if (!reachable) return undefined;
  const participant = store.meetings.findParticipantOf(meeting, caller.orgId, caller.userId);
  if (!participant || participant.admissionState === 'rejected') return undefined;
  const membership = store.findMembership(caller.orgId, caller.userId);
  const user = store.users.get(caller.userId);
  if (!membership || membership.deactivatedAt !== null || !user || user.status !== 'active') {
    return undefined;
  }
  if (meeting.kind === 'call') {
    if (!meeting.conversationId) return undefined;
    if (!requireConversationMember(store, meeting.conversationId, caller.orgId, caller.userId)) {
      return undefined;
    }
  }
  return { title: meeting.title };
}

function resolveCalendar(work: WorkScope, source: Schema['ResourceRef']): ResolvedSource | undefined {
  if (source.resourceType !== 'event') return undefined;
  const id = parseUuid(source.resourceId);
  if (!id) return undefined;
  const event = work.ctx.store.calendar.events.get(id);
  if (!event) return undefined;
  if (!canSeeEvent(work.ctx.store, work.caller, event)) return undefined;
  return { title: event.title };
}

/** Resolves live source metadata under the caller's current ACL; hidden or unsupported sources are absent. */
export function resolveSource(
  work: WorkScope,
  source: Schema['ResourceRef'],
): ResolvedSource | undefined {
  switch (source.sourceModule) {
    case 'workspace':
      return resolveAsset(work, source.resourceId);
    case 'chat':
      return resolveChat(work, source);
    case 'meetings':
      return resolveMeeting(work, source);
    case 'calendar':
      return resolveCalendar(work, source);
    default:
      return undefined;
  }
}
