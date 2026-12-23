import type { Message } from '../api/clients/chat';
import type { components } from '../api/schema.gen';
import { activeCallFor } from './callsView';
import chatFixture from './fixtures/chat.json';
import { lastMessagePreview } from './chatPreview';
import { ChatBuzzStore } from './chatStoreBuzz';
import { ChatCardStore } from './chatStoreCards';
import { ChatMessageExtrasStore } from './chatStoreMessages';
import type { GroupMentionNoticeResponse, MentionHashInput } from './handlers/chatMentions';
import { trimWhitespace } from './http';
import { unreadCountFor, wireHiddenThroughSeq } from './chatHistoryVisibility';
import type { DemoStore } from './store';

export type ConversationKind = components['schemas']['ConversationKind'];
export type ConversationResponse = components['schemas']['ConversationResponse'];
export type MessageResponse = components['schemas']['MessageResponse'];
export type AttachmentResponse = components['schemas']['AttachmentResponse'];
export type GroupRole = components['schemas']['MemberRole'];
export type MemberResponse = components['schemas']['MemberResponse'];
export type BlobResource = components['schemas']['BlobResource'];
export type BlobStatus = components['schemas']['BlobStatus'];
export type CardView = components['schemas']['CardView'];
export type SystemInfo = components['schemas']['SystemInfo'];
export type SystemMessageType = components['schemas']['SystemMessageType'];

export interface ConversationMemberRecord {
  orgId: string;
  userId: string;
  lastReadSeq: number;
  joinedOrder: number;
  role: GroupRole;
  /** W2-13: messages with a thread seq at or below this are hidden from the row. 0 hides nothing. */
  hiddenThroughSeq: number;
}

export interface ConversationRecord {
  id: string;
  orgId: string | null;
  kind: ConversationKind;
  /** PR3b: fixed at creation; true for external groups (a channel) and ext_dm. */
  isExternal: boolean;
  name: string | null;
  description: string;
  dmKey: string | null;
  createdBy: string;
  lastSeq: number;
  lastMessageAt: string | null;
  lastMessageOrder: number | null;
  createdAt: string;
  createdOrder: number;
  updatedAt: string;
  archivedAt: string | null;
  archivedBy: string | null;
  /** W2-11: the admin list's newest-first order; `nextOrder()` ticks are unique, so ties never happen. */
  archivedOrder: number | null;
  dissolvedAt: string | null;
  dissolvedBy: string | null;
  dissolvedOrder: number | null;
  /** W2-13: a channel's setting; always true for dm and ext_dm. */
  historyVisibleToNewMembers: boolean;
  members: ConversationMemberRecord[];
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  seq: number;
  /** W2-13: the root's seq for a reply, the message's own seq otherwise. */
  threadSeq: number;
  senderId: string;
  kind: Message['kind'];
  body: string;
  attachments: AttachmentResponse[];
  createdAt: string;
  /** PR3b: set only when kind is 'card'. */
  card: CardView | null;
  /** PR3b: set only when kind is 'system'. */
  system: SystemInfo | null;
}

export interface IdempotencyRecord {
  storedBody: string;
  attachmentIds: string[];
  /** W4-24: the media of the first send, as `attachmentMediaSignature` gives it. Absent or null when none. */
  attachmentMedia?: string | null;
  threadRootId: string | null;
  /** W2-17: the quoted message the first send named, compared like `threadRootId`. */
  quotedMessageId: string | null;
  mentionsHash: MentionHashInput | null;
  /** PR3b route 26: set when the record came from a card post; routes 8 and 26 share one key space. */
  cardHash: { cardType: string; inputKey: string } | null;
  messageId: string;
  message: Message;
  /** The first send's sender-only hints, returned again on a replay (W2-15). */
  groupMentionNotices: GroupMentionNoticeResponse[];
}

export interface BlobRecord {
  id: string;
  orgId: string;
  ownerUserId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  status: BlobStatus;
  createdAt: string;
  uploadedAt: string | null;
  expiresAt: string;
  expiresAtMs: number;
  stagedBytes: Uint8Array | null;
  finalBytes: Uint8Array | null;
  /** A `ready` upload in parts is held as a Blob, never as bytes: it may be far larger than memory. */
  finalBlob?: Blob | null;
  /** The first bytes of an image held as a Blob, for the dimension probe that cannot await. */
  headBytes?: Uint8Array | null;
  /** The type `detectMediaType` found in the bytes at complete; null before that (room media reads it). */
  detectedType: string | null;
  /** Fixture blobs: where the bytes are fetched on first download, instead of being uploaded. */
  sourceUrl: string | null;
}

export interface UploadTokenRecord {
  token: string;
  blobId: string;
  expiresAtMs: number;
}

export interface DownloadTokenRecord {
  token: string;
  blobId: string;
  expiresAtMs: number;
  /** Defaults to `attachment` when omitted, so existing callers stay unchanged. */
  disposition?: 'inline' | 'attachment';
  /** The clamped type the presigned URL signs; served instead of the declared type when set. */
  responseContentType?: string;
  /** The name the download serves when it is not the blob's own, as a file version's is. */
  filename?: string;
}

export interface WsTicketRecord {
  token: string;
  userId: string;
  orgId: string;
  assetId: string | null;
  sessionKey: string;
  sessionToken: string | null;
  /** The browser session's epoch at issue, or null for a cookie session. */
  browserEpoch: number | null;
  origin: string | null;
  expiresAtMs: number;
}

export const MAX_TICKETS_PER_SESSION = 8;
export const WS_TICKET_TTL_MS = 30_000;

export function orgDmKey(orgId: string, userA: string, userB: string): string {
  const [minU, maxU] = userA <= userB ? [userA, userB] : [userB, userA];
  return `org:${orgId}:${minU}:${maxU}`;
}

export function extDmKey(orgA: string, userA: string, orgB: string, userB: string): string {
  const pairA = `${orgA}/${userA}`;
  const pairB = `${orgB}/${userB}`;
  const [minP, maxP] = pairA <= pairB ? [pairA, pairB] : [pairB, pairA];
  return `ext:${minP}:${maxP}`;
}

function idempotencyMapKey(conversationId: string, senderId: string, key: string): string {
  return `${conversationId}:${senderId}:${key}`;
}

/** A channel create's first request under one `Idempotency-Key` (W3-32): its group and canonical body. */
export interface ChannelRequestRecord {
  conversationId: string;
  requestBody: string;
}

export class ChatStore {
  conversations = new Map<string, ConversationRecord>();
  conversationsByDmKey = new Map<string, string>();
  /** A channel create's `Idempotency-Key` (W3-32) to the conversation it made, per org and creator. */
  channelsByRequestKey = new Map<string, ChannelRequestRecord>();
  messagesByConversation = new Map<string, MessageRecord[]>();
  idempotency = new Map<string, IdempotencyRecord>();
  blobs = new Map<string, BlobRecord>();
  uploadTokens = new Map<string, UploadTokenRecord>();
  downloadTokens = new Map<string, DownloadTokenRecord>();
  wsTickets = new Map<string, WsTicketRecord>();
  readonly extras = new ChatMessageExtrasStore();
  readonly buzz = new ChatBuzzStore();
  readonly cards = new ChatCardStore();
  private ticketsBySession = new Map<string, string[]>();
  private orderCounter = 0;

  nextOrder(): number {
    this.orderCounter += 1;
    return this.orderCounter;
  }

  reset(store: DemoStore): void {
    this.conversations.clear();
    this.conversationsByDmKey.clear();
    this.channelsByRequestKey.clear();
    this.messagesByConversation.clear();
    this.idempotency.clear();
    this.blobs.clear();
    this.uploadTokens.clear();
    this.downloadTokens.clear();
    this.wsTickets.clear();
    this.extras.reset();
    this.buzz.reset();
    this.cards.reset();
    this.ticketsBySession.clear();
    this.orderCounter = 0;
    this.seedFixtures(store);
  }

  private seedFixtures(store: DemoStore): void {
    const now = store.nowIso();

    for (const c of chatFixture.conversations) {
      const kind = c.kind as ConversationKind;
      const creatorMem = store.oldestActiveMembership(c.createdBy);
      const convOrgId = kind === 'ext_dm' ? null : (creatorMem?.orgId ?? null);

      const members: ConversationMemberRecord[] = [];
      for (const uid of c.memberIds) {
        const memOrgId =
          kind === 'ext_dm' ? store.oldestActiveMembership(uid)?.orgId : convOrgId;
        if (!memOrgId) continue;
        members.push({
          orgId: memOrgId,
          userId: uid,
          lastReadSeq: 0,
          joinedOrder: this.nextOrder(),
          role: 'member',
          hiddenThroughSeq: 0,
        });
      }

      let dmKey: string | null = null;
      if (kind === 'dm' && convOrgId && members.length >= 2) {
        dmKey = orgDmKey(convOrgId, members[0].userId, members[1].userId);
      } else if (kind === 'ext_dm' && members.length >= 2) {
        dmKey = extDmKey(
          members[0].orgId,
          members[0].userId,
          members[1].orgId,
          members[1].userId
        );
      }

      const conv: ConversationRecord = {
        id: c.id,
        orgId: convOrgId,
        kind,
        isExternal: kind === 'ext_dm',
        name: c.name,
        description: c.description,
        dmKey,
        createdBy: c.createdBy,
        lastSeq: 0,
        lastMessageAt: null,
        lastMessageOrder: null,
        createdAt: now,
        createdOrder: this.nextOrder(),
        updatedAt: now,
        archivedAt: null,
        archivedBy: null,
        archivedOrder: null,
        dissolvedAt: null,
        dissolvedBy: null,
        dissolvedOrder: null,
        historyVisibleToNewMembers: true,
        members,
      };
      if (kind === 'channel') {
        assignBackfillOwner(store, conv);
      }
      this.conversations.set(conv.id, conv);
      if (dmKey) {
        this.conversationsByDmKey.set(dmKey, conv.id);
      }
      this.messagesByConversation.set(conv.id, []);
    }

    const seededAt = seededMessageTimes(chatFixture, now);
    for (const m of chatFixture.messages) {
      const conv = this.conversations.get(m.conversationId);
      if (!conv) continue;
      const at = seededAt.get(m.id) ?? now;
      conv.lastSeq += 1;
      const seq = conv.lastSeq;
      const body = trimWhitespace(m.body);
      const msg: MessageRecord = {
        id: m.id,
        conversationId: m.conversationId,
        seq,
        threadSeq: seq,
        senderId: m.senderId,
        kind: 'text',
        body,
        attachments: [],
        createdAt: at,
        card: null,
        system: null,
      };
      this.extras.initMessage(msg.id, null);
      this.messagesByConversation.get(conv.id)?.push(msg);
      this.setIdempotency(conv.id, m.senderId, m.id, {
        storedBody: body,
        attachmentIds: [],
        threadRootId: null,
        quotedMessageId: null,
        mentionsHash: null,
        cardHash: null,
        messageId: msg.id,
        message: this.extras.toMessageResponse(msg),
        groupMentionNotices: [],
      });
      conv.lastMessageAt = at;
      conv.lastMessageOrder = this.nextOrder();
      conv.updatedAt = at;
    }

    for (const c of chatFixture.conversations) {
      const conv = this.conversations.get(c.id);
      if (!conv) continue;
      const unreadMap = c.unreadByUser as Record<string, number>;
      for (const member of conv.members) {
        const unread = unreadMap[member.userId] ?? 0;
        member.lastReadSeq = Math.max(0, conv.lastSeq - unread);
      }
    }
  }

  getChannelByRequestKey(orgId: string, creatorId: string, key: string): ChannelRequestRecord | undefined {
    return this.channelsByRequestKey.get(`${orgId}:${creatorId}:${key}`);
  }

  setChannelByRequestKey(orgId: string, creatorId: string, key: string, record: ChannelRequestRecord): void {
    this.channelsByRequestKey.set(`${orgId}:${creatorId}:${key}`, record);
  }

  getIdempotency(conversationId: string, senderId: string, key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(idempotencyMapKey(conversationId, senderId, key));
  }

  setIdempotency(conversationId: string, senderId: string, key: string, record: IdempotencyRecord): void {
    this.idempotency.set(idempotencyMapKey(conversationId, senderId, key), record);
  }

  findMember(conv: ConversationRecord, orgId: string, userId: string): ConversationMemberRecord | undefined {
    return conv.members.find((m) => m.orgId === orgId && m.userId === userId);
  }

  issueWsTicket(opts: {
    token: string;
    userId: string;
    orgId: string;
    assetId?: string | null;
    sessionKey: string;
    sessionToken: string | null;
    browserEpoch: number | null;
    origin: string | null;
  }): WsTicketRecord {
    const now = Date.now();
    this.purgeExpiredTickets(now);

    let queue = this.ticketsBySession.get(opts.sessionKey);
    if (!queue) {
      queue = [];
      this.ticketsBySession.set(opts.sessionKey, queue);
    }
    while (queue.length >= MAX_TICKETS_PER_SESSION) {
      const oldest = queue.shift();
      if (oldest) this.wsTickets.delete(oldest);
    }

    const record: WsTicketRecord = {
      token: opts.token,
      userId: opts.userId,
      orgId: opts.orgId,
      assetId: opts.assetId ?? null,
      sessionKey: opts.sessionKey,
      sessionToken: opts.sessionToken,
      browserEpoch: opts.browserEpoch,
      origin: opts.origin,
      expiresAtMs: now + WS_TICKET_TTL_MS,
    };
    this.wsTickets.set(opts.token, record);
    queue.push(opts.token);
    return record;
  }

  redeemWsTicket(token: string): WsTicketRecord | undefined {
    const now = Date.now();
    this.purgeExpiredTickets(now);
    const record = this.wsTickets.get(token);
    if (!record) return undefined;
    this.wsTickets.delete(token);
    const queue = this.ticketsBySession.get(record.sessionKey);
    if (queue) {
      const idx = queue.indexOf(token);
      if (idx !== -1) queue.splice(idx, 1);
      if (queue.length === 0) this.ticketsBySession.delete(record.sessionKey);
    }
    if (record.expiresAtMs <= now) return undefined;
    return record;
  }

  private purgeExpiredTickets(now: number): void {
    for (const [tok, rec] of this.wsTickets) {
      if (rec.expiresAtMs <= now) {
        this.wsTickets.delete(tok);
        const queue = this.ticketsBySession.get(rec.sessionKey);
        if (queue) {
          const idx = queue.indexOf(tok);
          if (idx !== -1) queue.splice(idx, 1);
          if (queue.length === 0) this.ticketsBySession.delete(rec.sessionKey);
        }
      }
    }
  }
}

export function toMessageResponse(msg: MessageRecord): Message {
  return {
    id: msg.id,
    conversationId: msg.conversationId,
    seq: msg.seq,
    senderId: msg.senderId,
    kind: msg.kind,
    body: msg.body,
    attachments: msg.attachments.map((a) => ({ ...a })),
    createdAt: msg.createdAt,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    mentionUserIds: [],
    mentionGroupIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    rev: 0,
    card: null,
    system: null,
    quotedMessage: null,
  };
}

export function renderConversation(
  store: DemoStore,
  conv: ConversationRecord,
  viewerOrgId: string,
  viewerUserId: string
): ConversationResponse | null {
  const me = store.chat.findMember(conv, viewerOrgId, viewerUserId);
  if (!me) return null;

  let peer: ConversationResponse['peer'] = null;
  if (conv.kind === 'dm' || conv.kind === 'ext_dm') {
    const other = conv.members.find((m) => !(m.orgId === viewerOrgId && m.userId === viewerUserId));
    const otherUser = other ? store.users.get(other.userId) : undefined;
    if (other && otherUser) {
      peer = { userId: otherUser.id, displayName: otherUser.displayName };
    }
  }

  // PR3b shapes (queries.rs): ext_dm keeps hasExternalGuests false. Any other conversation is true
  // when a roster row's user is a guest of its org; an external group is also true when a roster
  // row lives in an org other than the host (conv.orgId).
  const isExternal = conv.kind === 'ext_dm' || conv.isExternal;
  let hasExternalGuests = false;
  if (conv.kind !== 'ext_dm') {
    const hasGuestRow = conv.members.some((m) => {
      const mem = store.findMembership(m.orgId, m.userId);
      return mem?.role === 'guest';
    });
    const hasForeignRow = conv.isExternal && conv.members.some((m) => m.orgId !== conv.orgId);
    hasExternalGuests = hasGuestRow || hasForeignRow;
  }

  return {
    id: conv.id,
    kind: conv.kind,
    name: conv.name,
    description: conv.description,
    peer,
    hasExternalGuests,
    isExternal,
    createdBy: conv.createdBy,
    memberCount: conv.members.length,
    lastSeq: conv.lastSeq,
    lastReadSeq: me.lastReadSeq,
    hiddenThroughSeq: wireHiddenThroughSeq(me),
    historyVisibleToNewMembers: conv.historyVisibleToNewMembers,
    unreadCount: unreadCountFor(store, conv, me),
    lastMessageAt: conv.lastMessageAt,
    archivedAt: conv.archivedAt,
    archivedBy: conv.archivedBy,
    activeCall: activeCallFor(store, conv, viewerOrgId, viewerUserId),
    lastMessage: lastMessagePreview(store, conv, me),
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
  };
}

export function activeEligibleMembers(
  store: DemoStore,
  conv: ConversationRecord
): ConversationMemberRecord[] {
  return conv.members.filter((m) => {
    const user = store.users.get(m.userId);
    const membership = store.findMembership(m.orgId, m.userId);
    return user !== undefined && membership !== undefined && user.status === 'active' && membership.deactivatedAt === null;
  });
}

/** Eligible to hold owner or admin: internal to the conversation, not a guest, and active. */
export function isEligibleGroupMember(
  store: DemoStore,
  conv: ConversationRecord,
  member: ConversationMemberRecord
): boolean {
  if (conv.orgId === null || member.orgId !== conv.orgId) return false;
  const user = store.users.get(member.userId);
  const membership = store.findMembership(member.orgId, member.userId);
  return (
    user !== undefined &&
    membership !== undefined &&
    membership.role !== 'guest' &&
    membership.deactivatedAt === null &&
    user.status === 'active'
  );
}

/**
 * The demo's chats look lived in: rooms were last active at different times, a few minutes apart
 * inside a room. Message order inside every room stays the fixture's.
 */
function seededMessageTimes(
  fixture: { conversations: readonly { id: string }[]; messages: readonly { id: string; conversationId: string }[] },
  nowIso: string
): Map<string, string> {
  const now = Date.parse(nowIso);
  const times = new Map<string, string>();
  fixture.conversations.forEach((c, room) => {
    const ids = fixture.messages.filter((m) => m.conversationId === c.id).map((m) => m.id);
    ids.forEach((id, i) => {
      const minutesAgo = 2 + room * 17 + (ids.length - 1 - i) * 4;
      times.set(id, new Date(now - minutesAgo * 60_000).toISOString());
    });
  });
  return times;
}

/** The fixture backfill: the creator if eligible, else the first eligible member in roster order. */
function assignBackfillOwner(store: DemoStore, conv: ConversationRecord): void {
  const creator = conv.members.find(
    (m) => m.userId === conv.createdBy && isEligibleGroupMember(store, conv, m)
  );
  const owner = creator ?? conv.members.find((m) => isEligibleGroupMember(store, conv, m));
  if (owner) owner.role = 'owner';
}

/** One roster row as the member list returns it, or null when the user or membership is missing. */
export function renderMember(
  store: DemoStore,
  member: ConversationMemberRecord,
  viewerOrgId: string
): MemberResponse | null {
  const user = store.users.get(member.userId);
  const membership = store.findMembership(member.orgId, member.userId);
  if (!user || !membership) return null;
  return {
    userId: user.id,
    displayName: user.displayName,
    isGuest: membership.role === 'guest',
    isExternal: member.orgId !== viewerOrgId,
    isActive: membership.deactivatedAt === null && user.status === 'active',
    lastReadSeq: member.lastReadSeq,
    hiddenThroughSeq: wireHiddenThroughSeq(member),
    role: member.role,
  };
}
