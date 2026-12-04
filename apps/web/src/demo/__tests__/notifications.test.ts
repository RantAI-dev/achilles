import { describe, expect, it } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { demoNotify } from '../notifyBridge';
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

describe('demo notifications routes and chat source', () => {
  it('returns default DND settings, creates grouped chat_dm on DM send, and marks read on chat read', async () => {
    const orgId = await contractFixtures.createOrg();
    const sender = await contractFixtures.createUser({ orgId, role: 'member' });
    const recipient = await contractFixtures.createUser({ orgId, role: 'member' });
    const senderCookie = await login(sender.email, sender.password);
    const recipientCookie = await login(recipient.email, recipient.password);

    const settingsRes = await contractFetch('/v1/notification-settings', {
      headers: { cookie: `${COOKIE_NAME}=${recipientCookie}` },
    });
    expect(settingsRes.status).toBe(200);
    expect(await settingsRes.json()).toEqual({
      isDndEnabled: false,
      dndEndsAt: null,
      isDndActive: false,
    });

    const dmRes = await contractFetch('/v1/conversations', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${senderCookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'dm', userId: recipient.userId }),
    });
    expect(dmRes.status).toBe(201);
    const dm = (await dmRes.json()) as { id: string };

    const msg1Res = await contractFetch(`/v1/conversations/${dm.id}/messages`, {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${senderCookie}`,
        'content-type': 'application/json',
        'Idempotency-Key': 'notify-dm-1',
      },
      body: JSON.stringify({ body: '  Hello from demo  ' }),
    });
    expect(msg1Res.status).toBe(201);

    const msg2Res = await contractFetch(`/v1/conversations/${dm.id}/messages`, {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${senderCookie}`,
        'content-type': 'application/json',
        'Idempotency-Key': 'notify-dm-2',
      },
      body: JSON.stringify({ body: 'Second message' }),
    });
    expect(msg2Res.status).toBe(201);
    const msg2 = (await msg2Res.json()) as { seq: number };

    const listRes = await contractFetch('/v1/notifications', {
      headers: { cookie: `${COOKIE_NAME}=${recipientCookie}` },
    });
    expect(listRes.status).toBe(200);
    const page = (await listRes.json()) as {
      data: Array<{ id: string; kind: string; count: number; preview: string | null; isRead: boolean }>;
      nextCursor: string | null;
    };
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      kind: 'chat_dm',
      count: 2,
      preview: 'Second message',
      isRead: false,
    });

    const countRes = await contractFetch('/v1/notifications/unread-count', {
      headers: { cookie: `${COOKIE_NAME}=${recipientCookie}` },
    });
    expect(countRes.status).toBe(200);
    expect(await countRes.json()).toEqual({ unreadCount: 1 });

    // Reading only seq 1 leaves seq 2 unread.
    const partialRead = await contractFetch(`/v1/conversations/${dm.id}/read`, {
      method: 'PUT',
      headers: {
        cookie: `${COOKIE_NAME}=${recipientCookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ lastReadSeq: 1 }),
    });
    expect(partialRead.status).toBe(200);

    const stillUnread = await contractFetch('/v1/notifications/unread-count', {
      headers: { cookie: `${COOKIE_NAME}=${recipientCookie}` },
    });
    expect(await stillUnread.json()).toEqual({ unreadCount: 1 });

    // Reading up to seq 2 marks it read.
    const fullRead = await contractFetch(`/v1/conversations/${dm.id}/read`, {
      method: 'PUT',
      headers: {
        cookie: `${COOKIE_NAME}=${recipientCookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ lastReadSeq: msg2.seq }),
    });
    expect(fullRead.status).toBe(200);

    const afterRead = await contractFetch('/v1/notifications/unread-count', {
      headers: { cookie: `${COOKIE_NAME}=${recipientCookie}` },
    });
    expect(await afterRead.json()).toEqual({ unreadCount: 0 });
  });

  it('rejects unauthenticated callers and validates settings and read-all payloads', async () => {
    const unauth = await contractFetch('/v1/notifications');
    expect(unauth.status).toBe(401);

    const orgId = await contractFixtures.createOrg();
    const user = await contractFixtures.createUser({ orgId, role: 'member' });
    const cookie = await login(user.email, user.password);

    const badPut = await contractFetch('/v1/notification-settings', {
      method: 'PUT',
      headers: {
        cookie: `${COOKIE_NAME}=${cookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ isDndEnabled: false, dndEndsAt: '2099-01-01T00:00:00.000Z' }),
    });
    expect(badPut.status).toBe(400);

    const badReadAll = await contractFetch('/v1/notifications/read-all', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${cookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ upToOccurredAt: 'not-a-timestamp' }),
    });
    expect(badReadAll.status).toBe(400);
  });

  it('emits notification.created with isSilent matching DND over the demo socket', async () => {
    const orgId = await contractFixtures.createOrg();
    const sender = await contractFixtures.createUser({ orgId, role: 'member' });
    const recipient = await contractFixtures.createUser({ orgId, role: 'member' });
    const senderCookie = await login(sender.email, sender.password);
    const recipientCookie = await login(recipient.email, recipient.password);

    const putDnd = await contractFetch('/v1/notification-settings', {
      method: 'PUT',
      headers: {
        cookie: `${COOKIE_NAME}=${recipientCookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ isDndEnabled: true, dndEndsAt: null }),
    });
    expect(putDnd.status).toBe(200);

    const ticketRes = await contractFetch('/v1/ws-ticket', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${recipientCookie}`, origin: ORIGIN },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const ws = new (contractSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(
      'ws://demo.invalid/v1/ws',
      { headers: { origin: ORIGIN } }
    );
    const frames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('ws open failed')), { once: true });
    });
    ws.addEventListener('message', (ev) => {
      frames.push(JSON.parse(String((ev as MessageEvent).data)) as Record<string, unknown>);
    });
    ws.send(JSON.stringify({ type: 'auth', ticket }));
    await new Promise((r) => setTimeout(r, 20));

    const dmRes = await contractFetch('/v1/conversations', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${senderCookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'dm', userId: recipient.userId }),
    });
    const dm = (await dmRes.json()) as { id: string };

    await contractFetch(`/v1/conversations/${dm.id}/messages`, {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${senderCookie}`,
        'content-type': 'application/json',
        'Idempotency-Key': 'ws-notify-1',
      },
      body: JSON.stringify({ body: 'Silent hello' }),
    });
    await new Promise((r) => setTimeout(r, 20));
    ws.close(1000);

    const created = frames.find(
      (f) => f.type === 'event' && (f.event as { type: string }).type === 'notification.created'
    ) as { event: { data: { notification: { isSilent: boolean }; unreadCount: number } } } | undefined;
    expect(created).toBeDefined();
    expect(created!.event.data.notification.isSilent).toBe(true);
    expect(created!.event.data.unreadCount).toBe(1);
  });

  it('demoNotify writes to the demo notification store only when route is demo', () => {
    const store = new DemoStore();
    const actorId = usersFixture[0].id;
    const recipientId = usersFixture[1].id;
    const target = { type: 'task', id: 'task-1', parentId: null };

    demoNotify(
      { recipientId, kind: 'task_triage', actorId, target, preview: 'Ignored in api route' },
      { store, route: 'api' }
    );
    expect(store.notifications.rows).toHaveLength(0);

    demoNotify(
      { recipientId, kind: 'task_triage', actorId, target, preview: 'Ignored in hidden route' },
      { store, route: 'hidden' }
    );
    expect(store.notifications.rows).toHaveLength(0);

    demoNotify(
      { recipientId, kind: 'task_triage', actorId, target, preview: '  Triaged issue  ' },
      { store, route: 'demo' }
    );
    expect(store.notifications.rows).toHaveLength(1);
    expect(store.notifications.rows[0]).toMatchObject({
      recipientId,
      kind: 'task_triage',
      source: 'demo',
      actorId,
      preview: 'Triaged issue',
      isRead: false,
    });
  });
});
