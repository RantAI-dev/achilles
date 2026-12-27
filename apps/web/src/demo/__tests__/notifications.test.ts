import { describe, expect, it } from 'bun:test';
import usersFixture from '../fixtures/users.json';
import { setDemoWorkVisibilityChecker } from '../../lib/demoWorkVisibility';
import { toWireNotification } from '../notificationsStore';
import { demoNotify, setDemoNotifyStore } from '../notifyBridge';
import { onDemoMessageCreated } from '../chatNotificationSource';
import type { AttachmentResponse, MessageRecord } from '../chatStore';
import { DemoStore } from '../store';
import {
  contractFetch,
  contractFixtures,
  contractSocket,
  createDemoFetchWithStore,
} from '../transport';

const COOKIE_NAME = 'achilles_session';
const ORIGIN = 'http://web.allowed.test';

type FetchFn = (path: string, init?: RequestInit) => Promise<Response>;

async function login(
  fetchFn: FetchFn,
  email: string,
  password: string
): Promise<string> {
  const res = await fetchFn('/v1/auth/login', {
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
    const senderCookie = await login(contractFetch, sender.email, sender.password);
    const recipientCookie = await login(contractFetch, recipient.email, recipient.password);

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
    const cookie = await login(contractFetch, user.email, user.password);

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
    const senderCookie = await login(contractFetch, sender.email, sender.password);
    const recipientCookie = await login(contractFetch, recipient.email, recipient.password);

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

  it('demoNotify writes to the given store, or to the registered active store', () => {
    const store = new DemoStore();
    const otherStore = new DemoStore();
    const actorId = usersFixture[0].id;
    const recipientId = usersFixture[1].id;
    const target = { type: 'task', id: 'task-1', parentId: null };

    demoNotify({ recipientId, kind: 'task_triage', actorId, target, preview: '  Triaged issue  ' }, { store });
    expect(store.notifications.rows).toHaveLength(1);
    expect(store.notifications.rows[0]).toMatchObject({
      recipientId,
      kind: 'task_triage',
      source: 'demo',
      actorId,
      preview: 'Triaged issue',
      isRead: false,
    });
    expect(otherStore.notifications.rows).toHaveLength(0);

    setDemoNotifyStore(otherStore);
    try {
      demoNotify({ recipientId, kind: 'task_triage', actorId, target, preview: 'Via active store' });
      expect(otherStore.notifications.rows).toHaveLength(1);
      expect(store.notifications.rows).toHaveLength(1);
    } finally {
      setDemoNotifyStore(null);
    }
  });

  it('demoNotify groups work notifications by groupKey/groupSeq and restricts them when local access is revoked', () => {
    const store = new DemoStore();
    const orgId = store.orgs.keys().next().value!;
    const actorId = usersFixture[0].id;
    const recipientId = usersFixture[1].id;
    let canRead = true;
    setDemoWorkVisibilityChecker((itemId, userId) => itemId === 'tsk-demo-1' && userId === recipientId && canRead);
    try {
      demoNotify(
        {
          recipientId,
          kind: 'work_comment',
          source: 'work',
          actorId,
          target: { type: 'work_item', id: 'tsk-demo-1', parentId: null },
          preview: 'WRK-1: First comment',
          groupKey: 'comment:tsk-demo-1',
          groupSeq: 1,
          once: false,
        },
        { store },
      );
      demoNotify(
        {
          recipientId,
          kind: 'work_comment',
          source: 'work',
          actorId,
          target: { type: 'work_item', id: 'tsk-demo-1', parentId: null },
          preview: 'WRK-1: Second comment',
          groupKey: 'comment:tsk-demo-1',
          groupSeq: 2,
          once: false,
        },
        { store },
      );

      expect(store.notifications.rows).toHaveLength(1);
      expect(store.notifications.rows[0]!.count).toBe(2);
      expect(store.notifications.rows[0]!.preview).toBe('WRK-1: Second comment');
      expect(store.notifications.unreadCount(store, orgId, recipientId)).toBe(1);
      const visibleWire = toWireNotification(store, store.notifications.rows[0]!, orgId, recipientId);
      expect(visibleWire.isRestricted).toBe(false);
      expect(visibleWire.preview).toBe('WRK-1: Second comment');

      // Once the recipient loses access to the item, it becomes restricted and drops from unreadCount.
      canRead = false;
      expect(store.notifications.unreadCount(store, orgId, recipientId)).toBe(0);
      const restrictedWire = toWireNotification(store, store.notifications.rows[0]!, orgId, recipientId);
      expect(restrictedWire.isRestricted).toBe(true);
      expect(restrictedWire.preview).toBeNull();
      expect(restrictedWire.target).toBeNull();
      expect(restrictedWire.actorId).toBeNull();
    } finally {
      setDemoWorkVisibilityChecker(null);
    }
  });

  it('restricts a chat row after the viewer leaves the conversation and isolates reads by recipient', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, {
      capabilities: ['admin', 'chat', 'contacts', 'notifications'],
      browserSession: false,
    });
    const fixtures = store.contractFixtures();

    const orgId = await fixtures.createOrg();
    const memberA = await fixtures.createUser({ orgId, role: 'member' });
    const memberB = await fixtures.createUser({ orgId, role: 'member' });
    const guest = await fixtures.createUser({ orgId, role: 'guest' });

    const memberACookie = await login(fetch, memberA.email, memberA.password);
    const memberBCookie = await login(fetch, memberB.email, memberB.password);
    const guestCookie = await login(fetch, guest.email, guest.password);

    // member A opens a DM with the guest and sends a message.
    const dmRes = await fetch('/v1/conversations', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${memberACookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'dm', userId: guest.userId }),
    });
    expect(dmRes.status).toBe(201);
    const dm = (await dmRes.json()) as { id: string };

    const msgRes = await fetch(`/v1/conversations/${dm.id}/messages`, {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${memberACookie}`,
        'content-type': 'application/json',
        'Idempotency-Key': 'restricted-guest-1',
      },
      body: JSON.stringify({ body: 'secret plans' }),
    });
    expect(msgRes.status).toBe(201);

    interface Row {
      id: string;
      kind: string;
      source: string;
      recipientId: string;
      actorId: string | null;
      target: unknown;
      preview: string | null;
      isRead: boolean;
      isRestricted: boolean;
    }
    const listAs = async (cookie: string): Promise<Row[]> => {
      const res = await fetch('/v1/notifications', {
        headers: { cookie: `${COOKIE_NAME}=${cookie}` },
      });
      expect(res.status).toBe(200);
      const page = (await res.json()) as { data: Row[]; nextCursor: string | null };
      return page.data;
    };
    const unreadAs = async (cookie: string): Promise<number> => {
      const res = await fetch('/v1/notifications/unread-count', {
        headers: { cookie: `${COOKIE_NAME}=${cookie}` },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { unreadCount: number }).unreadCount;
    };

    const before = await listAs(guestCookie);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      kind: 'chat_dm',
      source: 'chat',
      recipientId: guest.userId,
      actorId: memberA.userId,
      isRestricted: false,
      preview: 'secret plans',
    });

    // Removing the membership leaves the conversation; the row stays but no longer counts (W2-14).
    const conv = store.chat.conversations.get(dm.id);
    expect(conv).toBeDefined();
    conv!.members = conv!.members.filter((m) => m.userId !== guest.userId);

    const after = await listAs(guestCookie);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: before[0].id,
      recipientId: guest.userId,
      kind: 'chat_dm',
      isRestricted: true,
      actorId: null,
      target: null,
      preview: null,
      isRead: false,
    });
    expect(JSON.stringify(after[0])).not.toContain(dm.id);
    expect(await unreadAs(guestCookie)).toBe(0);

    // member B cannot read the guest's notification.
    const readRes = await fetch(`/v1/notifications/${before[0].id}/read`, {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${memberBCookie}` },
    });
    expect(readRes.status).toBe(404);
    const readErr = (await readRes.json()) as { error: { code: string; message: string; requestId: string } };
    expect(readErr.error.code).toBe('not_found');

    // The guest's read-all leaves member B's rows alone: A writes to B too.
    const dmBRes = await fetch('/v1/conversations', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${memberACookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'dm', userId: memberB.userId }),
    });
    expect(dmBRes.status).toBe(201);
    const dmB = (await dmBRes.json()) as { id: string };
    const msgBRes = await fetch(`/v1/conversations/${dmB.id}/messages`, {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${memberACookie}`,
        'content-type': 'application/json',
        'Idempotency-Key': 'restricted-member-b-1',
      },
      body: JSON.stringify({ body: 'for member B' }),
    });
    expect(msgBRes.status).toBe(201);
    expect(await listAs(memberBCookie)).toHaveLength(1);

    const readAllRes = await fetch('/v1/notifications/read-all', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${guestCookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ upToOccurredAt: null }),
    });
    expect(readAllRes.status).toBe(200);
    expect(await readAllRes.json()).toEqual({ unreadCount: 0 });

    const bRows = await listAs(memberBCookie);
    expect(bRows).toHaveLength(1);
    expect(bRows[0].isRead).toBe(false);
    expect(await unreadAs(memberBCookie)).toBe(1);
  });
});

describe('demo chat notification preview', () => {
  it('previews an attachment-only message with the W2-14 file preview', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, {
      capabilities: ['admin', 'chat', 'contacts', 'notifications'],
      browserSession: false,
    });
    const fixtures = store.contractFixtures();
    const orgId = await fixtures.createOrg();
    const sender = await fixtures.createUser({ orgId, role: 'member' });
    const recipient = await fixtures.createUser({ orgId, role: 'member' });
    const senderCookie = await login(fetch, sender.email, sender.password);
    const recipientCookie = await login(fetch, recipient.email, recipient.password);

    const dmRes = await fetch('/v1/conversations', {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${senderCookie}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'dm', userId: recipient.userId }),
    });
    expect(dmRes.status).toBe(201);
    const dm = (await dmRes.json()) as { id: string };
    const conv = store.chat.conversations.get(dm.id);
    if (!conv) throw new Error('missing demo conversation');

    const attachments: AttachmentResponse[] = [
      { blobId: 'blob-a', filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10 },
      { blobId: 'blob-b', filename: 'b.png', contentType: 'image/png', sizeBytes: 20 },
    ];
    const message: MessageRecord = {
      id: 'msg-attachments-only',
      conversationId: conv.id,
      seq: 1,
      senderId: sender.userId,
      body: '   ',
      attachments,
      createdAt: new Date().toISOString(),
    };
    onDemoMessageCreated(store, conv, message);

    const listRes = await fetch('/v1/notifications', {
      headers: { cookie: `${COOKIE_NAME}=${recipientCookie}` },
    });
    expect(listRes.status).toBe(200);
    const page = (await listRes.json()) as { data: Array<{ kind: string; preview: string | null }> };
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({ kind: 'chat_dm', preview: 'Sent 2 files' });
  });
});
