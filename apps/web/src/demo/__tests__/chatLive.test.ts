import { describe, expect, it } from 'bun:test';
import { createDemoRuntime } from '../index';
import { createContractSocketClass } from '../socket';
import { DemoStore } from '../store';
import { contractFetch, contractFixtures, contractSocket } from '../transport';

const COOKIE_NAME = 'achilles_session';
const ORIGIN = 'http://web.allowed.test';

async function login(email: string, password: string): Promise<string> {
  const res = await contractFetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith(`${COOKIE_NAME}=`));
  if (!line) throw new Error('missing session cookie');
  return line.split(';')[0].slice(COOKIE_NAME.length + 1);
}

async function issueTicket(cookie: string): Promise<string> {
  const res = await contractFetch('/v1/ws-ticket', {
    method: 'POST',
    headers: { cookie: `${COOKIE_NAME}=${cookie}`, origin: ORIGIN },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { ticket: string }).ticket;
}

class TestSocket {
  readonly ws: WebSocket;
  readonly frames: Array<Record<string, unknown>> = [];
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;
  private waiters: Array<() => void> = [];

  constructor(
    SocketClass: typeof WebSocket = contractSocket,
    opts?: { headers?: Record<string, string>; url?: string }
  ) {
    const Ctor = SocketClass as unknown as new (
      url: string,
      opts?: { headers?: Record<string, string> }
    ) => WebSocket;
    this.ws = opts?.headers
      ? new Ctor(opts.url ?? 'ws://demo.invalid/v1/ws', { headers: opts.headers })
      : new Ctor(opts?.url ?? 'ws://demo.invalid/v1/ws');

    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('socket failed')), { once: true });
    });
    this.closed = new Promise((resolve) => {
      this.ws.addEventListener('close', (ev) => {
        const ce = ev as CloseEvent;
        resolve({ code: ce.code, reason: ce.reason });
        this.wake();
      });
    });
    this.ws.addEventListener('message', (ev) => {
      this.frames.push(JSON.parse(String((ev as MessageEvent).data)) as Record<string, unknown>);
      this.wake();
    });
  }

  private wake(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) w();
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  async next(
    match: (f: Record<string, unknown>) => boolean = () => true,
    timeoutMs = 2000
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = this.frames.findIndex(match);
      if (idx >= 0) return this.frames.splice(idx, 1)[0];
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for frame; got ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.ws.close(1000);
  }
}

async function connectAs(cookie: string): Promise<TestSocket> {
  const ticket = await issueTicket(cookie);
  const sock = new TestSocket(contractSocket, { headers: { origin: ORIGIN } });
  await sock.opened;
  sock.send({ type: 'auth', ticket });
  const ready = await sock.next((f) => f.type === 'ready');
  expect(ready.type).toBe('ready');
  return sock;
}

describe('demo chat live socket and idempotency', () => {
  it('delivers message.created to another session once, replays idempotently, and rejects conflicting key with 409', async () => {
    const orgId = await contractFixtures.createOrg();
    const userA = await contractFixtures.createUser({ orgId, role: 'member' });
    const userB = await contractFixtures.createUser({ orgId, role: 'member' });
    const cookieA = await login(userA.email, userA.password);
    const cookieB = await login(userB.email, userB.password);

    const sockA = await connectAs(cookieA);
    const sockB = await connectAs(cookieB);
    try {
      const createRes = await contractFetch('/v1/conversations', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${COOKIE_NAME}=${cookieA}`,
        },
        body: JSON.stringify({ kind: 'channel', name: 'live', memberIds: [userB.userId] }),
      });
      expect(createRes.status).toBe(201);
      const room = (await createRes.json()) as { id: string };

      const createdEvtB = await sockB.next(
        (f) => f.type === 'event' && (f.event as { type: string }).type === 'conversation.created'
      );
      expect((createdEvtB.event as { tenantId: string }).tenantId).toBe(orgId);

      // A sends a message with Idempotency-Key k1
      const sendRes = await contractFetch(`/v1/conversations/${room.id}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${COOKIE_NAME}=${cookieA}`,
          'idempotency-key': 'k-live-1',
        },
        body: JSON.stringify({ body: '  hello B  ' }),
      });
      expect(sendRes.status).toBe(201);
      const msg1 = (await sendRes.json()) as { id: string; seq: number; body: string };
      expect(msg1.body).toBe('hello B');
      expect(msg1.seq).toBe(1);

      // B receives exactly one message.created
      const msgEvtB = await sockB.next(
        (f) => f.type === 'event' && (f.event as { type: string }).type === 'message.created'
      );
      expect((msgEvtB.event as { data: { message: { id: string } } }).data.message.id).toBe(msg1.id);

      // Idempotent replay: same key + same trimmed body -> same message, NO second event
      const replayRes = await contractFetch(`/v1/conversations/${room.id}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${COOKIE_NAME}=${cookieA}`,
          'idempotency-key': 'k-live-1',
        },
        body: JSON.stringify({ body: 'hello B' }),
      });
      expect(replayRes.status).toBe(201);
      expect(await replayRes.json()).toEqual(msg1);

      await new Promise((r) => setTimeout(r, 30));
      const extraMsgEvents = sockB.frames.filter(
        (f) => f.type === 'event' && (f.event as { type: string }).type === 'message.created'
      );
      expect(extraMsgEvents).toHaveLength(0);

      // Same key + different body -> 409 conflict
      const conflictRes = await contractFetch(`/v1/conversations/${room.id}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${COOKIE_NAME}=${cookieA}`,
          'idempotency-key': 'k-live-1',
        },
        body: JSON.stringify({ body: 'different body' }),
      });
      expect(conflictRes.status).toBe(409);
      expect(((await conflictRes.json()) as { error: { code: string } }).error.code).toBe('conflict');
    } finally {
      sockA.close();
      sockB.close();
    }
  });

  it('rejects a fractional lastReadSeq token with 400 and accepts an integer', async () => {
    const orgId = await contractFixtures.createOrg();
    const userA = await contractFixtures.createUser({ orgId, role: 'member' });
    const cookieA = await login(userA.email, userA.password);
    const createRes = await contractFetch('/v1/conversations', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${COOKIE_NAME}=${cookieA}` },
      body: JSON.stringify({ kind: 'channel', name: 'read-token' }),
    });
    expect(createRes.status).toBe(201);
    const room = (await createRes.json()) as { id: string };

    // Route 10: lastReadSeq is a JSON integer (serde_json as_i64); a float or exponent
    // token is a 400 even though JS parses 2.0 and 2e0 into the same number as 2.
    const put = (raw: string) =>
      contractFetch(`/v1/conversations/${room.id}/read`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: `${COOKIE_NAME}=${cookieA}` },
        body: raw,
      });
    const floatRes = await put('{"lastReadSeq":2.0}');
    expect(floatRes.status).toBe(400);
    expect(((await floatRes.json()) as { error: { code: string } }).error.code).toBe('invalid_request');
    expect((await put('{"lastReadSeq":2e0}')).status).toBe(400);
    expect((await put('{"lastReadSeq":2}')).status).toBe(200);
  });

  it('closes 4401 when no valid auth frame arrives before the auth timeout', async () => {
    const store = new DemoStore();
    const FastTimeoutSocket = createContractSocketClass(store, { authTimeoutMs: 25 });
    const sock = new TestSocket(FastTimeoutSocket);
    await sock.opened;

    const errFrame = await sock.next((f) => f.type === 'error');
    expect((errFrame.error as { code: string }).code).toBe('unauthenticated');
    const closed = await sock.closed;
    expect(closed.code).toBe(4401);
  });

  it('handles ping, presence.watch, and closes 4400 on bad frames after ready', async () => {
    const orgId = await contractFixtures.createOrg();
    const userA = await contractFixtures.createUser({ orgId, role: 'member' });
    const userB = await contractFixtures.createUser({ orgId, role: 'member' });
    const cookieA = await login(userA.email, userA.password);
    const cookieB = await login(userB.email, userB.password);

    const sockA = await connectAs(cookieA);
    const sockB = await connectAs(cookieB);
    try {
      sockA.send({ type: 'ping' });
      const pong = await sockA.next((f) => f.type === 'pong');
      expect(pong).toEqual({ type: 'pong' });

      sockA.send({ type: 'presence.watch', userIds: [userB.userId] });
      const snap = await sockA.next((f) => f.type === 'presence.snapshot');
      expect(snap).toEqual({
        type: 'presence.snapshot',
        users: [{ userId: userB.userId, status: 'online' }],
      });

      sockA.send({ type: 'unknown.frame' });
      const errFrame = await sockA.next((f) => f.type === 'error');
      expect((errFrame.error as { code: string }).code).toBe('invalid_request');
      const closed = await sockA.closed;
      expect(closed.code).toBe(4400);
    } finally {
      sockA.close();
      sockB.close();
    }
  });

  it('delivers conversation.members_added, conversation.read, and Door 1 runtime events', async () => {
    const orgId = await contractFixtures.createOrg();
    const userA = await contractFixtures.createUser({ orgId, role: 'member' });
    const userB = await contractFixtures.createUser({ orgId, role: 'member' });
    const cookieA = await login(userA.email, userA.password);
    const cookieB = await login(userB.email, userB.password);

    const sockA = await connectAs(cookieA);
    const sockB = await connectAs(cookieB);
    try {
      const createRes = await contractFetch('/v1/conversations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${COOKIE_NAME}=${cookieA}` },
        body: JSON.stringify({ kind: 'channel', name: 'team', memberIds: [] }),
      });
      const room = (await createRes.json()) as { id: string };
      await sockA.next((f) => f.type === 'event');

      const addRes = await contractFetch(`/v1/conversations/${room.id}/members`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `${COOKIE_NAME}=${cookieA}` },
        body: JSON.stringify({ userIds: [userB.userId] }),
      });
      expect(addRes.status).toBe(200);
      const addedEvt = await sockB.next(
        (f) => f.type === 'event' && (f.event as { type: string }).type === 'conversation.members_added'
      );
      expect((addedEvt.event as { data: { userIds: string[] } }).data.userIds).toEqual([userB.userId]);

      await contractFetch(`/v1/conversations/${room.id}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${COOKIE_NAME}=${cookieA}`,
          'idempotency-key': 'k-read-1',
        },
        body: JSON.stringify({ body: 'hi' }),
      });
      await sockB.next((f) => f.type === 'event' && (f.event as { type: string }).type === 'message.created');

      const readRes = await contractFetch(`/v1/conversations/${room.id}/read`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: `${COOKIE_NAME}=${cookieB}` },
        body: JSON.stringify({ lastReadSeq: 1 }),
      });
      expect(readRes.status).toBe(200);
      const readEvt = await sockB.next(
        (f) => f.type === 'event' && (f.event as { type: string }).type === 'conversation.read'
      );
      expect((readEvt.event as { data: { lastReadSeq: number } }).data.lastReadSeq).toBe(1);
    } finally {
      sockA.close();
      sockB.close();
    }

    // Door 1 runtime connects with browserSession and receives live events for seeded conversations
    const runtime = createDemoRuntime();
    const frames: Array<{ type?: string; event?: { type: string } }> = [];
    const off = runtime.ws.onFrame((f) => frames.push(f as { type?: string; event?: { type: string } }));
    runtime.ws.connect();
    const deadline = Date.now() + 2000;
    while (!frames.some((f) => f.type === 'ready') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(frames.some((f) => f.type === 'ready')).toBe(true);

    const listRes = await runtime.fetch('/v1/conversations');
    const list = (await listRes.json()) as { data: Array<{ id: string }> };
    expect(list.data.length).toBeGreaterThan(0);

    const sendRes = await runtime.fetch(`/v1/conversations/${list.data[0].id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'k-door1' },
      body: JSON.stringify({ body: 'door 1 message' }),
    });
    expect(sendRes.status).toBe(201);
    await new Promise((r) => setTimeout(r, 10));
    expect(frames.some((f) => f.type === 'event' && f.event?.type === 'message.created')).toBe(true);
    off();
    runtime.ws.disconnect();
  });
});
