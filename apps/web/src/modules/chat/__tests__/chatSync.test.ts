// W1-9 acceptance: two sessions on one demo store see each other's messages live, with idempotent
// sends, gap fill and catch-up after a reconnect (docs/chat.md "Client rule"). The sessions use the
// contract target (cookie sessions, the in-process socket), the same door the contract suite checks.
// Written by the lead before the build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { createFetchTransport, type FetchLike, type Transport } from '../../../api/http';
import { createBrowserWs, type WsTransport } from '../../../api/ws';
import { createConversation, sendMessage, type Conversation, type Message } from '../../../api/clients/chat';
import { chatKeys } from '../../../api/queries/chatKeys';
import { contractFetch, contractFixtures, contractSocket } from '../../../demo/transport';
import { createChatSync, type ChatSync } from '../state/chatSync';
import type { MessageLog } from '../state/messageLog';

const EPOCH = 0;

async function login(email: string, password: string): Promise<string> {
  const res = await contractFetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const raw = res.headers.getSetCookie().find((line) => line.startsWith('achilles_session='));
  if (!raw) throw new Error('no session cookie');
  return raw.split(';')[0].slice('achilles_session='.length);
}

interface Session {
  userId: string;
  transport: Transport;
  ws: WsTransport;
  queryClient: QueryClient;
  sync: ChatSync;
  /** When set, the next request reaches the store but its answer is lost, like a dropped connection. */
  loseNextAnswer: boolean;
}

async function session(orgId: string, keys: string[] = []): Promise<Session> {
  const user = await contractFixtures.createUser({ orgId, role: 'member' });
  const cookie = await login(user.email, user.password);
  const s = { userId: user.userId, loseNextAnswer: false } as Session;
  const fetch: FetchLike = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('cookie', `achilles_session=${cookie}`);
    const res = await contractFetch(input, { ...init, headers });
    if (s.loseNextAnswer) {
      s.loseNextAnswer = false;
      throw new TypeError('network connection lost');
    }
    return res;
  };
  s.transport = createFetchTransport({ fetch, baseUrl: '' });
  s.ws = createBrowserWs({
    url: 'ws://demo.invalid/v1/ws',
    fetchTicket: async () =>
      (await s.transport.request<{ ticket: string }>({ method: 'POST', path: '/v1/ws-ticket' })).ticket,
    WebSocketImpl: contractSocket as unknown as typeof WebSocket,
    backoff: { schedule: (fn, ms) => setTimeout(fn, Math.min(ms, 5)), cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), random: () => 0.5 },
  });
  s.queryClient = new QueryClient();
  s.sync = createChatSync({
    transport: s.transport,
    ws: s.ws,
    queryClient: s.queryClient,
    epoch: EPOCH,
    selfUserId: s.userId,
    newKey: keys.length > 0 ? () => keys.shift() ?? `k-${crypto.randomUUID()}` : undefined,
    retryDelaysMs: [0, 0],
  });
  return s;
}

const log = (s: Session, id: string) => s.queryClient.getQueryData<MessageLog>(chatKeys.messages(EPOCH, id));
const bodies = (s: Session, id: string) => (log(s, id)?.messages ?? []).map((m) => m.body);
const conversations = (s: Session) => s.queryClient.getQueryData<Conversation[]>(chatKeys.conversations(EPOCH)) ?? [];

async function eventually(check: () => void, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

async function online(s: Session): Promise<void> {
  const frames: unknown[] = [];
  const off = s.ws.onFrame((f) => frames.push(f));
  s.ws.connect();
  await eventually(() => expect(frames.some((f) => (f as { type?: string }).type === 'ready')).toBe(true));
  off();
  await s.sync.idle();
}

async function pair(): Promise<{ a: Session; b: Session; room: Conversation }> {
  const orgId = await contractFixtures.createOrg();
  const a = await session(orgId, ['k-first', 'k-second', 'k-third']);
  const b = await session(orgId);
  const room = await createConversation(a.transport, { kind: 'channel', name: 'live room', memberIds: [b.userId] });
  for (const s of [a, b]) {
    s.sync.start();
    await s.sync.loadConversations();
    await s.sync.loadLatest(room.id);
    await online(s);
  }
  return { a, b, room };
}

function stop(...sessions: Session[]): void {
  for (const s of sessions) {
    s.sync.stop();
    s.ws.disconnect();
  }
}

describe('chat sync over the demo transport', () => {
  it('B2: a message from one session appears once in the other, live', async () => {
    const { a, b, room } = await pair();
    try {
      const sent = await a.sync.send(room.id, 'hello from a');
      expect(sent?.seq).toBe(1);
      await eventually(() => expect(bodies(b, room.id)).toEqual(['hello from a']));
      expect(bodies(a, room.id)).toEqual(['hello from a']);
      expect(log(b, room.id)?.loadedSeq).toBe(1);
      expect(conversations(b).find((c) => c.id === room.id)?.lastSeq).toBe(1);
    } finally {
      stop(a, b);
    }
  });

  it('B1: a lost answer is retried with the same key and posts once', async () => {
    const { a, b, room } = await pair();
    try {
      a.loseNextAnswer = true;
      const sent = await a.sync.send(room.id, 'only once');
      expect(sent?.body).toBe('only once');
      await eventually(() => expect(bodies(b, room.id)).toEqual(['only once']));
      expect(bodies(a, room.id)).toEqual(['only once']);
      expect(log(a, room.id)?.pending).toEqual([]);
      // The key the sync used (k-first) replays the same message, so the store holds one.
      const replay = await sendMessage(a.transport, room.id, 'k-first', 'only once');
      expect(replay.id).toBe(sent!.id);
      await new Promise((r) => setTimeout(r, 50));
      expect(bodies(b, room.id)).toEqual(['only once']);
    } finally {
      stop(a, b);
    }
  });

  it('B3: after a reconnect, the session catches up on what it missed, in order and once', async () => {
    const { a, b, room } = await pair();
    try {
      await a.sync.send(room.id, 'one');
      await eventually(() => expect(bodies(b, room.id)).toEqual(['one']));
      b.ws.disconnect();
      await a.sync.send(room.id, 'two');
      await a.sync.send(room.id, 'three');
      await online(b);
      await eventually(() => expect(bodies(b, room.id)).toEqual(['one', 'two', 'three']));
      expect(log(b, room.id)?.loadedSeq).toBe(3);
    } finally {
      stop(a, b);
    }
  });

  it('B4: an event past a gap fills the gap with afterSeq paging', async () => {
    const { a, b, room } = await pair();
    try {
      b.sync.stop();
      for (const text of ['m1', 'm2', 'm3']) {
        await sendMessage(a.transport, room.id, `k-${crypto.randomUUID()}`, text);
      }
      b.sync.start();
      await sendMessage(a.transport, room.id, `k-${crypto.randomUUID()}`, 'm4');
      await eventually(() => expect(bodies(b, room.id)).toEqual(['m1', 'm2', 'm3', 'm4']));
      await b.sync.idle();
      expect((log(b, room.id)?.messages ?? []).map((m: Message) => m.seq)).toEqual([1, 2, 3, 4]);
      expect(log(b, room.id)?.loadedSeq).toBe(4);
    } finally {
      stop(a, b);
    }
  });

  it('B5: a conversation created by someone else appears in the list without a reload', async () => {
    const { a, b } = await pair();
    try {
      const fresh = await createConversation(a.transport, { kind: 'channel', name: 'second room', memberIds: [b.userId] });
      await eventually(() => expect(conversations(b).map((c) => c.id)).toContain(fresh.id));
      expect(new Set(conversations(b).map((c) => c.id)).size).toBe(conversations(b).length);
    } finally {
      stop(a, b);
    }
  });
});
