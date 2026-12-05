import type { BlobRecord, ConversationMemberRecord, ConversationRecord, MessageRecord } from './chatStore';
import type { DemoStore } from './store';

/*
 * W2-13 "new members can see chat history" (docs/chat.md). One predicate: a member sees a message
 * when its thread seq is above the member's cut. A reply's thread seq is its root's seq, so a reply
 * to a hidden root is hidden too. The cut is a seq, never a time.
 */

/** The member's cut. Messages with a thread seq at or below it are hidden. 0 hides nothing. */
export function memberCut(member: ConversationMemberRecord | undefined): number {
  return member?.hiddenThroughSeq ?? 0;
}

/** Whether a roster row can see a message. A missing row sees nothing. */
export function isVisibleToMember(member: ConversationMemberRecord | undefined, msg: MessageRecord): boolean {
  return member !== undefined && msg.threadSeq > memberCut(member);
}

/** The cut a roster row gets when it joins now: 0 when history is visible, else the counter at the join. */
export function joinCut(conv: ConversationRecord): number {
  return conv.historyVisibleToNewMembers ? 0 : conv.lastSeq;
}

/** The thread seq of a message: its root's seq for a reply, its own seq otherwise. */
export function threadSeqFor(store: DemoStore, conversationId: string, seq: number, threadRootId: string | null): number {
  if (threadRootId === null) return seq;
  const root = store.chat.messagesByConversation.get(conversationId)?.find((m) => m.id === threadRootId);
  return root ? root.seq : seq;
}

/** `hiddenThroughSeq` as the wire shows it: `null` when nothing is hidden. */
export function wireHiddenThroughSeq(member: ConversationMemberRecord | undefined): number | null {
  const cut = memberCut(member);
  return cut > 0 ? cut : null;
}

/** The messages of a conversation that a roster row can see, in stored (seq) order. */
export function visibleMessages(
  store: DemoStore,
  conv: ConversationRecord,
  member: ConversationMemberRecord | undefined
): MessageRecord[] {
  const list = store.chat.messagesByConversation.get(conv.id) ?? [];
  return list.filter((m) => isVisibleToMember(member, m));
}

/** A message by id, or `undefined` when it is unknown or hidden from the roster row. */
export function findVisibleMessage(
  store: DemoStore,
  conv: ConversationRecord,
  member: ConversationMemberRecord | undefined,
  messageId: string
): MessageRecord | undefined {
  const msg = store.chat.messagesByConversation.get(conv.id)?.find((m) => m.id === messageId);
  return msg && isVisibleToMember(member, msg) ? msg : undefined;
}

/**
 * Unread messages for a roster row: the counter gap minus the hidden replies after its read cursor.
 * `last_read_seq` never sits below the cut, so every hidden message after it is a reply.
 */
export function unreadCountFor(store: DemoStore, conv: ConversationRecord, member: ConversationMemberRecord): number {
  const cut = memberCut(member);
  let hidden = 0;
  if (cut > 0) {
    const list = store.chat.messagesByConversation.get(conv.id) ?? [];
    for (const m of list) {
      if (m.seq > member.lastReadSeq && m.threadSeq <= cut) hidden += 1;
    }
  }
  return Math.max(0, conv.lastSeq - member.lastReadSeq - hidden);
}

/** Roster rows that may receive an event about a message with this thread seq. */
export function recipientsWhoSee(
  members: readonly ConversationMemberRecord[],
  threadSeq: number
): ConversationMemberRecord[] {
  return members.filter((m) => threadSeq > memberCut(m));
}

/** The attachment's blob when a message the roster row can see carries it; `undefined` otherwise. */
export function visibleAttachmentBlob(
  store: DemoStore,
  conv: ConversationRecord,
  member: ConversationMemberRecord,
  blobId: string
): BlobRecord | undefined {
  const list = store.chat.messagesByConversation.get(conv.id) ?? [];
  const carrier = list.some(
    (m) => isVisibleToMember(member, m) && m.attachments.some((a) => a.blobId === blobId)
  );
  return carrier ? store.chat.blobs.get(blobId) : undefined;
}

/** Turning the setting on uncuts every row that has a cut. Rows without one are left as they are. */
export function clearCutsOnEnable(conv: ConversationRecord): void {
  for (const member of conv.members) {
    member.hiddenThroughSeq = 0;
  }
}
