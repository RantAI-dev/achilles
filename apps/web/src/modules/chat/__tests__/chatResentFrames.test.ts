import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { Conversation, Member, Message } from '../../../api/clients/chat';
import type { PendingBuzz } from '../../../api/clients/chatBuzz';
import type { Transport, TransportRequest } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import { createFakeBrowserWs, tick, type FakeBrowserWs } from '../../../api/__tests__/fakeSocket';
import { createChatSync } from '../state/chatSync';
import type { MessageLog } from '../state/messageLog';
import { pinsQueryKey, type PinsLog } from '../state/threadLog';
import { pendingBuzzesQueryKey } from '../state/pendingBuzzes';

const EPOCH = 1;
const SELF = 'u-self';
const OTHER = 'u-other';
const AT = '2026-12-04T08:30:00.000Z';
const AT2 = '2026-12-04T09:00:00.000Z';

function makeConv(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    kind: 'channel',
    name: `Room ${id}`,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: null,
    lastMessage: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function makeMsg(conversationId: string, seq: number, senderId = OTHER, body = `m${seq}`): Message {
  return {
    id: `msg-${conversationId}-${seq}`,
    conversationId,
    seq,
    senderId,
    kind: 'text',
    body,
    attachments: [],
    createdAt: `2026-12-04T08:30:${String(seq).padStart(2, '0')}.000Z`,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    mentionUserIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    rev: 0,
  };
}

function makeMember(userId: string, overrides: Partial<Member> = {}): Member {
  return {
    userId,
    displayName: userId,
    role: 'member',
    isActive: true,
    isExternal: false,
    isGuest: false,
    lastReadSeq: 0,
    hiddenThroughSeq: null,
    ...overrides,
  };
}

const SEEDED_BUZZ: PendingBuzz = {
  buzzId: 'buzz-1',
  conversationId: 'c1',
  messageId: 'msg-c1-1',
  senderId: OTHER,
  preview: 'hi',
  createdAt: AT,
};

interface SetupOpts {
  conv?: Conversation;
  /** Cache state before the frame, when it differs from what the server now returns. */
  cacheConv?: Conversation;
  initialMessages?: Message[];
  loadLatest?: boolean;
  members?: Member[];
  pendingBuzzes?: PendingBuzz[];
  pins?: PinsLog;
}

interface Harness {
  qc: QueryClient;
  fake: FakeBrowserWs;
  sync: ReturnType<typeof createChatSync>;
  requests: TransportRequest[];
  invalidations: unknown[][];
}

function scriptedTransport(conv: Conversation, conv2: Conversation, initialMessages: Message[]) {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      if (req.path.startsWith('/v1/conversations?')) {
        return { data: [conv], nextCursor: null } as T;
      }
      if (req.path.startsWith('/v1/buzzes')) {
        return { data: [], nextCursor: null } as T;
      }
      if (req.path === '/v1/conversations/c1/messages?limit=50') {
        return { data: initialMessages, nextCursor: null } as T;
      }
      if (req.path === '/v1/conversations/c2') return conv2 as T;
      if (req.path === '/v1/conversations/c1') return conv as T;
      throw new Error(`unexpected ${req.method} ${req.path}`);
    },
  };
  return { transport, requests };
}

async function setup(opts: SetupOpts = {}): Promise<Harness> {
  const conv = opts.conv ?? makeConv('c1');
  const { transport, requests } = scriptedTransport(conv, makeConv('c2'), opts.initialMessages ?? []);
  const qc = new QueryClient();
  const invalidations: unknown[][] = [];
  const originalInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters, options) => {
    invalidations.push(filters?.queryKey ?? []);
    return originalInvalidate(filters, options);
  };
  const fake = createFakeBrowserWs();
  const sync = createChatSync({
    transport,
    ws: fake.ws,
    queryClient: qc,
    epoch: EPOCH,
    selfUserId: SELF,
    newKey: () => 'key-1',
    retryDelaysMs: [0],
  });
  sync.start();
  await fake.connectAndOpen();
  await sync.loadConversations();
  if (opts.loadLatest) await sync.loadLatest('c1');
  if (opts.cacheConv) qc.setQueryData(chatKeys.conversations(EPOCH), [opts.cacheConv]);
  if (opts.members) qc.setQueryData(chatKeys.members(EPOCH, 'c1'), opts.members);
  if (opts.pendingBuzzes) qc.setQueryData(pendingBuzzesQueryKey(EPOCH), opts.pendingBuzzes);
  if (opts.pins) qc.setQueryData(pinsQueryKey(EPOCH, 'c1'), opts.pins);
  requests.length = 0;
  invalidations.length = 0;
  return { qc, fake, sync, requests, invalidations };
}

interface Snapshot {
  conversations: Array<{
    id: string;
    lastSeq: number;
    lastReadSeq: number;
    unreadCount: number;
    archivedAt: string | null;
    historyVisibleToNewMembers: boolean | null;
  }>;
  messageBodies: string[] | null;
  members: Array<{
    userId: string;
    isActive: boolean;
    lastReadSeq: number;
    hiddenThroughSeq: number | null;
  }> | null;
  pendingBuzzIds: string[];
  conversationFetches: number;
  conversationListFetches: number;
  memberInvalidations: number;
  conversationInvalidations: number;
  pinsInvalidations: number;
  /** Every transport request as `method path`, so run B cannot hide an extra fetch. */
  allRequests: string[];
  /** Every invalidateQueries queryKey, so run B cannot hide an extra invalidation of any key. */
  allInvalidations: string[];
  toastTitles: string[];
}

function observe(h: Harness, toastTitles: string[]): Snapshot {
  const convs = h.qc.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH)) ?? [];
  const log = h.qc.getQueryData<MessageLog>(chatKeys.messages(EPOCH, 'c1'));
  const members = h.qc.getQueryData<Member[]>(chatKeys.members(EPOCH, 'c1'));
  const buzzes = h.qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(EPOCH)) ?? [];
  const countKey = (key: unknown) =>
    h.invalidations.filter((k) => JSON.stringify(k) === JSON.stringify(key)).length;
  return {
    conversations: convs.map((c) => ({
      id: c.id,
      lastSeq: c.lastSeq,
      lastReadSeq: c.lastReadSeq,
      unreadCount: c.unreadCount,
      archivedAt: c.archivedAt ?? null,
      historyVisibleToNewMembers: c.historyVisibleToNewMembers ?? null,
    })),
    messageBodies: log ? log.messages.map((m) => m.body) : null,
    members: members
      ? members.map((m) => ({
          userId: m.userId,
          isActive: m.isActive,
          lastReadSeq: m.lastReadSeq,
          hiddenThroughSeq: m.hiddenThroughSeq ?? null,
        }))
      : null,
    pendingBuzzIds: buzzes.map((b) => b.buzzId),
    conversationFetches: h.requests.filter((r) => /^\/v1\/conversations\/[^/?]+$/.test(r.path)).length,
    conversationListFetches: h.requests.filter((r) => r.path.startsWith('/v1/conversations?')).length,
    memberInvalidations: countKey(chatKeys.members(EPOCH, 'c1')),
    conversationInvalidations: countKey(chatKeys.conversations(EPOCH)),
    pinsInvalidations: countKey(pinsQueryKey(EPOCH, 'c1')),
    allRequests: h.requests.map((r) => `${r.method} ${r.path}`),
    allInvalidations: h.invalidations.map((k) => JSON.stringify(k)),
    toastTitles,
  };
}

async function flush(h: Harness): Promise<void> {
  await h.sync.idle();
  await tick();
  await tick();
  await h.sync.idle();
}

/** Runs one frame type through the real socket and chat sync, `times` times with one event id. */
async function runOnce(
  opts: SetupOpts,
  type: string,
  data: Record<string, unknown>,
  times: number
): Promise<Snapshot> {
  const h = await setup(opts);
  const toastBaseline = toast.getToasts().length;
  const frame = {
    type: 'event',
    event: { id: 'ev-resent', type, occurredAt: AT, tenantId: 'org-1', data },
  };
  try {
    const socket = h.fake.socket();
    // The resend arrives after the first delivery finished — the crash-and-reconnect shape.
    for (let i = 0; i < times; i++) {
      socket.receive(frame);
      await flush(h);
    }
    const titles = toast
      .getToasts()
      .slice(toastBaseline)
      .map((t) => String((t as { title?: unknown }).title ?? ''));
    return observe(h, titles);
  } finally {
    // No dismiss: sonner's dismiss path needs a DOM, and each run slices from its own baseline.
    h.sync.stop();
    h.fake.ws.disconnect();
  }
}

interface ResentCase {
  type: string;
  setup?: SetupOpts;
  data: Record<string, unknown>;
  check: (snap: Snapshot) => void;
}

const CASES: ResentCase[] = [
  {
    type: 'message.created',
    setup: { loadLatest: true },
    data: { conversationId: 'c1', message: makeMsg('c1', 1, OTHER, 'hello') },
    check: (snap) => {
      expect(snap.messageBodies).toEqual(['hello']);
      expect(snap.conversations[0]).toMatchObject({ lastSeq: 1, unreadCount: 1 });
    },
  },
  {
    type: 'message.updated',
    setup: {
      loadLatest: true,
      initialMessages: [makeMsg('c1', 1, OTHER, 'orig')],
      // Loaded pins cache without the message: a pinned update invalidates the pins key
      // (chatEvents.ts handleMessageUpdated), and run B must not invalidate it twice.
      pins: { pins: [], nextCursor: null, loaded: true },
    },
    data: {
      conversationId: 'c1',
      message: { ...makeMsg('c1', 1, OTHER, 'edited'), rev: 1, pinnedAt: AT },
    },
    check: (snap) => {
      expect(snap.messageBodies).toEqual(['edited']);
      expect(snap.pinsInvalidations).toBe(1);
    },
  },
  {
    type: 'message.buzzed',
    setup: { pendingBuzzes: [] },
    data: {
      conversationId: 'c1',
      messageId: 'msg-c1-1',
      senderId: OTHER,
      buzzId: 'buzz-1',
      recipientId: SELF,
      preview: 'hi',
      createdAt: AT,
    },
    check: (snap) => {
      expect(snap.pendingBuzzIds).toEqual(['buzz-1']);
    },
  },
  {
    type: 'message.buzz_acknowledged',
    setup: { pendingBuzzes: [SEEDED_BUZZ] },
    data: {
      conversationId: 'c1',
      messageId: 'msg-c1-1',
      buzzId: 'buzz-1',
      userId: SELF,
      acknowledgedAt: AT,
    },
    check: (snap) => {
      expect(snap.pendingBuzzIds).toEqual([]);
    },
  },
  {
    type: 'conversation.created',
    data: { conversationId: 'c2', conversation: makeConv('c2') },
    check: (snap) => {
      expect(snap.conversations.map((c) => c.id).sort()).toEqual(['c1', 'c2']);
      expect(snap.conversationFetches).toBe(1);
    },
  },
  {
    type: 'conversation.read',
    setup: { conv: makeConv('c1', { lastSeq: 5, lastReadSeq: 0, unreadCount: 5 }) },
    data: { conversationId: 'c1', lastReadSeq: 5, unreadCount: 0 },
    check: (snap) => {
      expect(snap.conversations[0]).toMatchObject({ lastReadSeq: 5, unreadCount: 0 });
    },
  },
  {
    type: 'conversation.members_added',
    setup: { members: [makeMember(SELF)] },
    data: { conversationId: 'c1', userIds: ['u-new'] },
    check: (snap) => {
      expect(snap.conversationFetches).toBe(1);
      expect(snap.memberInvalidations).toBe(1);
    },
  },
  {
    type: 'conversation.members_removed',
    setup: { members: [makeMember(OTHER), makeMember(SELF)] },
    data: { conversationId: 'c1', userIds: [OTHER] },
    check: (snap) => {
      expect(snap.members?.map((m) => m.userId)).toEqual([SELF]);
      expect(snap.conversationFetches).toBe(1);
    },
  },
  {
    type: 'conversation.member_updated',
    setup: { members: [makeMember(OTHER)] },
    data: { conversationId: 'c1', userId: OTHER, isActive: false },
    check: (snap) => {
      expect(snap.members).toEqual([
        { userId: OTHER, isActive: false, lastReadSeq: 0, hiddenThroughSeq: null },
      ]);
    },
  },
  {
    type: 'conversation.member_read',
    setup: { members: [makeMember(OTHER)] },
    data: { conversationId: 'c1', userId: OTHER, lastReadSeq: 4 },
    check: (snap) => {
      expect(snap.members?.[0].lastReadSeq).toBe(4);
    },
  },
  {
    type: 'conversation.member_role_changed',
    data: { conversationId: 'c1' },
    check: (snap) => {
      expect(snap.memberInvalidations).toBe(1);
    },
  },
  {
    type: 'conversation.owner_transferred',
    data: { conversationId: 'c1', fromUserId: OTHER, toUserId: SELF },
    check: (snap) => {
      expect(snap.memberInvalidations).toBe(1);
    },
  },
  {
    type: 'conversation.archived',
    data: { conversationId: 'c1', archivedAt: AT2, archivedBy: 'u-admin' },
    check: (snap) => {
      expect(snap.conversations[0].archivedAt).toBe(AT2);
      expect(snap.conversationInvalidations).toBe(1);
    },
  },
  {
    type: 'conversation.unarchived',
    setup: { conv: makeConv('c1', { archivedAt: AT, archivedBy: 'u-admin' }) },
    data: { conversationId: 'c1', unarchivedBy: 'u-admin' },
    check: (snap) => {
      expect(snap.conversations[0].archivedAt).toBeNull();
      expect(snap.conversationInvalidations).toBe(1);
    },
  },
  {
    type: 'conversation.history_visibility_changed',
    setup: {
      conv: makeConv('c1', { historyVisibleToNewMembers: true }),
      cacheConv: makeConv('c1', { historyVisibleToNewMembers: false }),
      members: [makeMember(OTHER, { hiddenThroughSeq: 3 })],
    },
    data: { conversationId: 'c1', historyVisibleToNewMembers: true },
    check: (snap) => {
      expect(snap.conversations[0].historyVisibleToNewMembers).toBe(true);
      expect(snap.members?.[0].hiddenThroughSeq).toBeNull();
      expect(snap.conversationListFetches).toBe(1);
    },
  },
  {
    type: 'conversation.left',
    data: { conversationId: 'c1', reason: 'removed' },
    check: (snap) => {
      expect(snap.conversations).toEqual([]);
      expect(snap.toastTitles).toEqual(['You were removed from Room c1']);
    },
  },
];

/** One delivery must never invalidate a key twice or repeat a request: a doubled call inside a
 * handler looks identical in run A and run B (the resend is dropped before the handler), so only
 * an absolute per-run count catches it. */
function assertNoDuplicateSideEffects(snap: Snapshot): void {
  expect(new Set(snap.allInvalidations).size).toBe(snap.allInvalidations.length);
  expect(new Set(snap.allRequests).size).toBe(snap.allRequests.length);
}

describe('chat resent frames (same event.id twice changes nothing)', () => {
  for (const c of CASES) {
    it(`${c.type}: sent twice has the same effect as sent once`, async () => {
      const once = await runOnce(c.setup ?? {}, c.type, c.data, 1);
      const twice = await runOnce(c.setup ?? {}, c.type, c.data, 2);
      expect(twice).toEqual(once);
      assertNoDuplicateSideEffects(once);
      assertNoDuplicateSideEffects(twice);
      c.check(twice);
    });
  }
});
