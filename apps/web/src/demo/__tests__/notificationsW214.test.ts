import { describe, expect, it } from 'bun:test';
import type { AttachmentResponse, MessageRecord } from '../chatStore';
import type { EventPayload } from '../eventBus';
import { encodeJsonCursor } from '../handlers/chatShared';
import {
  attachmentNotificationPreview,
  messageNotificationPreview,
} from '../../lib/notifications/messagePreview';
import type { NotificationRecord } from '../notificationsStore';
import {
  parseNotificationCursor,
  selectNotificationPage,
} from '../notificationsCursor';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const COOKIE_NAME = 'achilles_session';

type FetchFn = (path: string, init?: RequestInit) => Promise<Response>;

async function login(fetchFn: FetchFn, email: string, password: string): Promise<string> {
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

interface Row {
  id: string;
  kind: string;
  actorId: string | null;
  preview: string | null;
  count: number;
  isRead: boolean;
  isRestricted: boolean;
  target: { type: string; id: string; parentId: string | null } | null;
}

async function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, {
    capabilities: ['admin', 'chat', 'contacts', 'notifications'],
    browserSession: false,
  });
  const fixtures = store.contractFixtures();
  const orgId = await fixtures.createOrg();
  const member = await fixtures.createUser({ orgId, role: 'member' });
  const admin = await fixtures.createUser({ orgId, role: 'member' });
  const third = await fixtures.createUser({ orgId, role: 'member' });
  const memberCookie = await login(fetch, member.email, member.password);
  const adminCookie = await login(fetch, admin.email, admin.password);
  const thirdCookie = await login(fetch, third.email, third.password);
  const listAs = async (cookie: string): Promise<Row[]> => {
    const res = await fetch('/v1/notifications', { headers: { cookie: `${COOKIE_NAME}=${cookie}` } });
    expect(res.status).toBe(200);
    const page = (await res.json()) as { data: Row[] };
    return page.data;
  };
  const unreadAs = async (cookie: string): Promise<number> => {
    const res = await fetch('/v1/notifications/unread-count', {
      headers: { cookie: `${COOKIE_NAME}=${cookie}` },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { unreadCount: number }).unreadCount;
  };
  const send = async (cookie: string, convId: string, body: string, extra: Record<string, unknown> = {}) => {
    const res = await fetch(`/v1/conversations/${convId}/messages`, {
      method: 'POST',
      headers: {
        cookie: `${COOKIE_NAME}=${cookie}`,
        'content-type': 'application/json',
        'Idempotency-Key': `w214-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({ body, ...extra }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; seq: number };
  };
  return {
    store,
    fetch,
    orgId,
    member,
    admin,
    third,
    memberCookie,
    adminCookie,
    thirdCookie,
    listAs,
    unreadAs,
    send,
  };
}

describe('W2-14 demo notification fixes', () => {
  it('counts only visible rows and publishes notification.restricted on leave', async () => {
    const s = await setup();
    const roomRes = await s.fetch('/v1/conversations', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${s.memberCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'channel', name: 'room', memberIds: [s.admin.userId] }),
    });
    expect(roomRes.status).toBe(201);
    const room = (await roomRes.json()) as { id: string };
    await s.send(s.memberCookie, room.id, '@Admin hi', { mentionUserIds: [s.admin.userId] });
    expect(await s.unreadAs(s.adminCookie)).toBe(1);

    const seen: EventPayload[] = [];
    const unsub = s.store.eventBus.subscribeUser(s.orgId, s.admin.userId, (frame) => {
      if (frame.type === 'event') seen.push(frame.event);
    });
    try {
      const leaveRes = await s.fetch(`/v1/conversations/${room.id}/leave`, {
        method: 'POST',
        headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` },
      });
      expect(leaveRes.status).toBe(204);
    } finally {
      unsub();
    }
    const restricted = seen.find((e) => e.type === 'notification.restricted');
    expect(restricted).toBeDefined();
    expect(restricted!.data).toEqual({ unreadCount: 0 });
    expect(restricted!.tenantId).toBe(s.orgId);
    expect(await s.unreadAs(s.adminCookie)).toBe(0);
    const rows = await s.listAs(s.adminCookie);
    expect(rows[0]).toMatchObject({ isRestricted: true });
  });

  it('notifies channel thread replies to root author and earlier repliers, not the sender', async () => {
    const s = await setup();
    const roomRes = await s.fetch('/v1/conversations', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${s.memberCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'channel', name: 'room', memberIds: [s.admin.userId, s.third.userId] }),
    });
    const room = (await roomRes.json()) as { id: string };
    const root = await s.send(s.memberCookie, room.id, 'root question');
    await s.send(s.adminCookie, room.id, 'first answer', { threadRootId: root.id });
    await s.send(s.thirdCookie, room.id, 'second answer', { threadRootId: root.id });

    const memberRows = (await s.listAs(s.memberCookie)).filter((r) => r.kind === 'chat_thread_reply');
    expect(memberRows).toHaveLength(1);
    expect(memberRows[0]).toMatchObject({
      actorId: s.third.userId,
      preview: 'second answer',
      count: 2,
      target: { type: 'message', id: root.id, parentId: room.id },
    });
    const adminRows = (await s.listAs(s.adminCookie)).filter((r) => r.kind === 'chat_thread_reply');
    expect(adminRows).toHaveLength(1);
    expect(adminRows[0]).toMatchObject({ actorId: s.third.userId, count: 1 });
    expect((await s.listAs(s.thirdCookie)).filter((r) => r.kind === 'chat_thread_reply')).toEqual([]);
  });

  it('makes a DM reply a thread reply, and a mention to the same person wins', async () => {
    const s = await setup();
    const dmRes = await s.fetch('/v1/conversations', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${s.memberCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'dm', userId: s.admin.userId }),
    });
    const dm = (await dmRes.json()) as { id: string };
    const root = await s.send(s.memberCookie, dm.id, 'root in dm');
    expect((await s.listAs(s.adminCookie)).filter((r) => r.kind === 'chat_dm')).toHaveLength(1);

    await s.send(s.memberCookie, dm.id, '@Admin see this', {
      threadRootId: root.id,
      mentionUserIds: [s.admin.userId],
    });
    const kinds = (await s.listAs(s.adminCookie)).map((r) => r.kind).sort();
    expect(kinds).toEqual(['chat_dm', 'chat_mention']);

    await s.send(s.memberCookie, dm.id, 'follow up', { threadRootId: root.id });
    const after = await s.listAs(s.adminCookie);
    const thread = after.filter((r) => r.kind === 'chat_thread_reply');
    expect(thread).toHaveLength(1);
    expect(thread[0]).toMatchObject({
      actorId: s.member.userId,
      preview: 'follow up',
      target: { type: 'message', id: root.id, parentId: dm.id },
    });

    const readRes = await s.fetch(`/v1/conversations/${dm.id}/read`, {
      method: 'PUT',
      headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ lastReadSeq: 4 }),
    });
    expect(readRes.status).toBe(200);
    const read = await s.listAs(s.adminCookie);
    const readByKind = new Map(read.map((r) => [r.kind, r.isRead]));
    expect(readByKind.get('chat_thread_reply')).toBe(true);
    expect(readByKind.get('chat_dm')).toBe(true);
    // A mention closes only by reading it; the conversation read leaves it unread.
    expect(readByKind.get('chat_mention')).toBe(false);
    expect(await s.unreadAs(s.adminCookie)).toBe(1);
  });

  it('notifies a reaction once per reactor per message', async () => {
    const s = await setup();
    const roomRes = await s.fetch('/v1/conversations', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${s.memberCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'channel', name: 'room', memberIds: [s.admin.userId] }),
    });
    const room = (await roomRes.json()) as { id: string };
    const msg = await s.send(s.memberCookie, room.id, 'ship it');
    const path = `/v1/conversations/${room.id}/messages/${msg.id}/reactions/${encodeURIComponent('👍')}`;
    expect((await s.fetch(path, { method: 'PUT', headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` } })).status).toBe(200);
    expect((await s.fetch(path, { method: 'DELETE', headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` } })).status).toBe(200);
    expect((await s.fetch(path, { method: 'PUT', headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` } })).status).toBe(200);
    const partyPath = `/v1/conversations/${room.id}/messages/${msg.id}/reactions/${encodeURIComponent('🎉')}`;
    expect((await s.fetch(partyPath, { method: 'PUT', headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` } })).status).toBe(200);

    const reactions = (await s.listAs(s.memberCookie)).filter((r) => r.kind === 'chat_reaction');
    expect(reactions).toHaveLength(1);
    expect(reactions[0]).toMatchObject({
      actorId: s.admin.userId,
      preview: '👍 ship it',
      count: 1,
      target: { type: 'message', id: msg.id, parentId: room.id },
    });
    expect((await s.listAs(s.adminCookie)).filter((r) => r.kind === 'chat_reaction')).toEqual([]);
    // Marking it read does not re-arm the once draft either.
    const readRes = await s.fetch(`/v1/notifications/${reactions[0].id}/read`, {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${s.memberCookie}` },
    });
    expect(readRes.status).toBe(204);
    const thumbsDown = `/v1/conversations/${room.id}/messages/${msg.id}/reactions/${encodeURIComponent('👎')}`;
    expect((await s.fetch(thumbsDown, { method: 'PUT', headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` } })).status).toBe(200);
    expect((await s.listAs(s.memberCookie)).filter((r) => r.kind === 'chat_reaction')).toHaveLength(1);
  });

  it('previews attachment-only messages with the W2-14 table', async () => {
    const att = (filename: string, contentType: string): AttachmentResponse => ({
      blobId: crypto.randomUUID(),
      filename,
      contentType,
      sizeBytes: 10,
    });
    expect(attachmentNotificationPreview([att('plan.pdf', 'application/pdf')])).toBe('Sent a file: plan.pdf');
    expect(attachmentNotificationPreview([att('a.png', 'image/png'), att('b.png', 'image/png')])).toBe('Sent 2 images');
    expect(attachmentNotificationPreview([att('c.png', 'image/png')])).toBe('Sent an image');
    expect(attachmentNotificationPreview([att('d.pdf', 'application/pdf'), att('e.png', 'image/png')])).toBe('Sent 2 files');
    expect(attachmentNotificationPreview([])).toBeNull();
    expect(messageNotificationPreview(' hi ', [att('plan.pdf', 'application/pdf')])).toBe(' hi ');
    expect(messageNotificationPreview('  ', [])).toBeNull();

    // End to end: an attachment-only DM message carries the file preview.
    const s = await setup();
    const dmRes = await s.fetch('/v1/conversations', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${s.memberCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'dm', userId: s.admin.userId }),
    });
    const dm = (await dmRes.json()) as { id: string };
    const conv = s.store.chat.conversations.get(dm.id);
    if (!conv) throw new Error('missing demo conversation');
    const msg: MessageRecord = {
      id: crypto.randomUUID(),
      conversationId: dm.id,
      seq: 1,
      senderId: s.member.userId,
      kind: 'text',
      body: '  ',
      attachments: [att('a.png', 'image/png'), att('b.png', 'image/png')],
      createdAt: new Date().toISOString(),
      card: null,
      system: null,
    };
    const { onDemoMessageCreated } = await import('../chatNotificationSource');
    s.store.chat.extras.initMessage(msg.id, null);
    onDemoMessageCreated(s.store, conv, msg);
    const rows = (await s.listAs(s.adminCookie)).filter((r) => r.kind === 'chat_dm');
    expect(rows).toHaveLength(1);
    expect(rows[0].preview).toBe('Sent 2 images');
  });

  it('keeps a v1 cursor working and rejects a forged v2 cursor', async () => {
    const s = await setup();
    const roomRes = await s.fetch('/v1/conversations', {
      method: 'POST',
      headers: { cookie: `${COOKIE_NAME}=${s.memberCookie}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'channel', name: 'room', memberIds: [s.admin.userId] }),
    });
    const room = (await roomRes.json()) as { id: string };
    for (let i = 0; i < 3; i += 1) {
      await s.send(s.memberCookie, room.id, `@Admin hello ${i}`, { mentionUserIds: [s.admin.userId] });
    }
    // Three ungrouped mention rows; page 1 takes two.
    const page1Res = await s.fetch('/v1/notifications?limit=2', {
      headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` },
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { data: Row[]; nextCursor: string | null };
    expect(page1.data).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();

    // A forged cursor is a 400 on `cursor`, not a server error.
    const forged = encodeJsonCursor({ v: 2, oa: 'not-a-timestamp', id: page1.data[0].id, sx: '0' });
    const forgedRes = await s.fetch(`/v1/notifications?limit=2&cursor=${encodeURIComponent(forged)}`, {
      headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` },
    });
    expect(forgedRes.status).toBe(400);
    const forgedErr = (await forgedRes.json()) as { error: { code: string } };
    expect(forgedErr.error.code).toBe('invalid_request');

    // The issued cursor round-trips to the remaining row.
    const page2Res = await s.fetch(
      `/v1/notifications?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      { headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` } }
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { data: Row[]; nextCursor: string | null };
    expect(page2.data).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    const seen = new Set([...page1.data, ...page2.data].map((r) => r.id));
    expect(seen.size).toBe(3);

    // A v1 cursor over the same anchor keeps the old keyset behaviour.
    const v2Payload = JSON.parse(
      Buffer.from(page1.nextCursor!, 'base64url').toString('utf-8')
    ) as { oa: string; id: string };
    const v1 = encodeJsonCursor({ v: 1, oa: v2Payload.oa, id: v2Payload.id });
    const v1Res = await s.fetch(`/v1/notifications?limit=2&cursor=${encodeURIComponent(v1)}`, {
      headers: { cookie: `${COOKIE_NAME}=${s.adminCookie}` },
    });
    expect(v1Res.status).toBe(200);
  });
});

describe('notification cursor paging', () => {
  const row = (id: string, occurredAtUs: string, bumpSeq?: number): NotificationRecord => ({
    id,
    orgId: 'org-1',
    recipientId: 'user-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: null,
    target: { type: 'conversation', id: `conv-${id}`, parentId: null },
    preview: `msg-${id}`,
    groupKey: `conv-${id}`,
    groupSeq: 1,
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    occurredAt: '2026-11-11T08:30:00.000Z',
    occurredAtUs,
    occurredAtMs: 0,
    createdAt: '2026-11-11T08:30:00.000Z',
    ...(bumpSeq === undefined ? {} : { bumpSeq }),
  });

  it('returns bumped rows above the cursor before the keyset rows', () => {
    const a = row('00000000-0000-7000-8000-000000000001', '2026-11-11T08:30:03.000000Z');
    const b = row('00000000-0000-7000-8000-000000000002', '2026-11-11T08:30:02.000000Z');
    // The oldest row was bumped after the page snapshot and now sits above the cursor.
    const bumped = row('00000000-0000-7000-8000-000000000003', '2026-11-11T08:30:05.000000Z', 7);
    const page = selectNotificationPage(
      [a, b, bumped],
      { v: 2, oa: b.occurredAtUs, id: b.id, sx: 3 },
      10,
      7
    );
    expect(page.ok).toBe(true);
    if (!page.ok) return;
    expect(page.rows.map((r) => r.id)).toEqual([bumped.id]);
    expect(page.nextCursor).toBeNull();
  });

  it('caps moved rows at 100', () => {
    const rows: NotificationRecord[] = [];
    for (let i = 0; i < 101; i += 1) {
      rows.push(
        row(
          `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`,
          `2026-11-11T08:30:${String(i % 60).padStart(2, '0')}.000000Z`,
          5
        )
      );
    }
    const page = selectNotificationPage(
      rows,
      { v: 2, oa: '2026-11-11T08:29:59.000000Z', id: '00000000-0000-7000-8000-000000000000', sx: 1 },
      10,
      5
    );
    expect(page).toEqual({ ok: false, error: 'too_many_moved' });
  });

  it('parses v1 and v2 cursors and rejects forged ones', () => {
    const v1 = encodeJsonCursor({ v: 1, oa: '2026-11-11T08:30:02.000000Z', id: '00000000-0000-7000-8000-000000000002' });
    expect(parseNotificationCursor(v1)).toEqual({ v: 1, oa: '2026-11-11T08:30:02.000000Z', id: '00000000-0000-7000-8000-000000000002', sx: null });
    const v2 = encodeJsonCursor({ v: 2, oa: '2026-11-11T08:30:02.000000Z', id: '00000000-0000-7000-8000-000000000002', sx: '7' });
    expect(parseNotificationCursor(v2)?.sx).toBe(7);
    expect(parseNotificationCursor('not-base64!!')).toBeNull();
    expect(parseNotificationCursor(encodeJsonCursor({ v: 2, oa: '2026-11-11T08:30:02.000000Z', id: '00000000-0000-7000-8000-000000000002', sx: 'x' }))).toBeNull();
    expect(parseNotificationCursor(encodeJsonCursor({ v: 2, oa: 'bad', id: '00000000-0000-7000-8000-000000000002', sx: '7' }))).toBeNull();
  });
});
