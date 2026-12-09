import type { Message } from '../api/clients/chat';
import {
  type ConversationRecord,
  type MessageRecord,
  type SystemMessageType,
} from './chatStore';
import { onDemoMessageCreated } from './chatNotificationSource';
import { publishMessageCreated } from './handlers/chatEvents';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

/** Up to three target display names appear in the body; a longer list ends with "and N others". */
const MAX_SYSTEM_BODY_NAMES = 3;

type RosterSystemMessageType = 'members_added' | 'member_removed' | 'member_left';

const VERBS: Record<RosterSystemMessageType, string> = {
  members_added: 'added',
  member_removed: 'removed',
  member_left: 'left',
};

function formatCallDuration(durationSeconds: number): string {
  const total = Math.max(0, Math.floor(durationSeconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours >= 1) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

/**
 * The body sentence both doors build the same way (docs/chat.md PR3b "system messages (producers)"):
 * the actor's display name, the verb, then up to three target names sorted by lower-case display
 * name and then user id, then "and N others". `member_left` names nobody: "Sam Rivera left.".
 * Call system messages use the same bodies as the server: "Missed audio call from Sam Rivera." and
 * "Audio call ended (1:05)." (h:mm:ss from one hour).
 */
export function buildSystemMessageBody(
  store: DemoStore,
  type: SystemMessageType,
  actorId: string,
  userIds: readonly string[],
  options: { mediaKind?: string; durationSeconds?: number } = {}
): string {
  const actorName = store.users.get(actorId)?.displayName ?? 'Someone';
  if (type === 'call_missed' || type === 'call_declined') {
    const kindLabel = options.mediaKind === 'video' ? 'video' : 'audio';
    const verb = type === 'call_missed' ? 'Missed' : 'Declined';
    return `${verb} ${kindLabel} call from ${actorName}.`;
  }
  if (type === 'call_ended') {
    const kindLabel = options.mediaKind === 'video' ? 'Video' : 'Audio';
    const duration = formatCallDuration(options.durationSeconds ?? 0);
    return `${kindLabel} call ended (${duration}).`;
  }
  if (type === 'member_left') {
    return `${actorName} left.`;
  }
  const names = userIds
    .map((id) => ({ id, name: store.users.get(id)?.displayName ?? 'Someone' }))
    .sort((a, b) => {
      const aName = a.name.toLowerCase();
      const bName = b.name.toLowerCase();
      if (aName !== bName) return aName < bName ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .map((entry) => entry.name);

  const head = names.slice(0, MAX_SYSTEM_BODY_NAMES);
  const others = names.length - head.length;
  // Two names join with "and". Three join with commas and "and". Longer lists show three
  // comma-separated names, then "and N others" (the Rust name_list shape).
  let list: string;
  if (head.length <= 2) {
    list = head.join(' and ');
  } else if (others > 0) {
    list = head.join(', ');
  } else {
    list = `${head.slice(0, -1).join(', ')} and ${head[head.length - 1]}`;
  }
  const tail =
    others === 1 ? ' and 1 other' : others > 1 ? ` and ${others} others` : '';
  return `${actorName} ${VERBS[type]} ${list}${tail}.`;
}

/**
 * Writes one `system` message in `conv` (PR3b producers): it takes the next `seq`, counts in
 * `unreadCount` for everyone but its actor (the actor's cursor moves when still a member), can be
 * `lastMessage`, and arrives as `message.created`. Call after the roster change it reports.
 */
export function appendSystemMessage(
  store: DemoStore,
  conv: ConversationRecord,
  info: {
    type: SystemMessageType;
    actorId: string;
    userIds: readonly string[];
    mediaKind?: 'audio' | 'video';
    durationSeconds?: number;
  }
): Message {
  const body = buildSystemMessageBody(store, info.type, info.actorId, info.userIds, {
    mediaKind: info.mediaKind,
    durationSeconds: info.durationSeconds,
  });
  conv.lastSeq += 1;
  const seq = conv.lastSeq;
  const now = store.nowIso();
  const record: MessageRecord = {
    id: randomUuid(),
    conversationId: conv.id,
    seq,
    threadSeq: seq,
    senderId: info.actorId,
    kind: 'system',
    body,
    attachments: [],
    createdAt: now,
    card: null,
    system: {
      type: info.type,
      actorId: info.actorId,
      userIds: [...info.userIds],
      ...(info.mediaKind !== undefined ? { mediaKind: info.mediaKind } : {}),
      ...(info.durationSeconds !== undefined ? { durationSeconds: info.durationSeconds } : {}),
    },
  };

  const list = store.chat.messagesByConversation.get(conv.id);
  if (list) {
    list.push(record);
  } else {
    store.chat.messagesByConversation.set(conv.id, [record]);
  }
  store.chat.extras.initMessage(record.id, null);

  const actorRow = conv.members.find((m) => m.userId === info.actorId);
  if (actorRow) {
    actorRow.lastReadSeq = Math.max(actorRow.lastReadSeq, seq);
  }
  conv.lastMessageAt = now;
  conv.lastMessageOrder = store.chat.nextOrder();
  conv.updatedAt = now;

  const wire = store.chat.extras.toMessageResponse(record);
  publishMessageCreated(store, conv, wire);
  onDemoMessageCreated(store, conv, record);
  return wire;
}
