// The demo's calls wiring that the contract suite does not reach: the calls ring job on the scheduled-jobs
// fixture, and the lifecycle hook on a member's leave and on a dissolve with a ring still on.
import { describe, expect, it } from 'bun:test';
import type { CallRecord } from '../callsStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import { createStoreRosterSource } from '../media/rosterSource';
import { createSimulatedAdapter } from '../media/simulatedSession';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

interface Frame {
  type: string;
  data: Record<string, unknown>;
}

function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();

  async function person(orgId: string, displayName: string): Promise<Person> {
    const { userId } = await fixtures.createUser({ orgId });
    const user = store.users.get(userId);
    if (!user) throw new Error(`no user ${userId}`);
    user.displayName = displayName;
    const token = `session-${userId}`;
    store.createSession(token, userId, orgId);
    return { userId, orgId, cookie: `achilles_session=${token}` };
  }

  function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(path, {
      method,
      headers: { cookie: who.cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Every frame the person's devices get from now on, as the socket delivers them. */
  function listen(who: Person): Frame[] {
    const frames: Frame[] = [];
    store.eventBus.subscribeUser(who.orgId, who.userId, (frame) => {
      if (frame.type === 'event') frames.push({ type: frame.event.type, data: frame.event.data as Record<string, unknown> });
    });
    return frames;
  }

  return { store, fixtures, person, call, listen };
}

describe('the demo call card, as the Rust server posts it', () => {
  it('carries { callId } as the join action value and { callId, mediaKind, status } as its state', async () => {
    const { store, fixtures, person, call } = setup();
    const orgId = await fixtures.createOrg('Platform Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');

    const room = await call(jordan, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Platform launch',
      memberIds: [chris.userId],
    });
    const conversationId = ((await room.json()) as { id: string }).id;
    const conv = store.chat.conversations.get(conversationId)!;
    const callId = crypto.randomUUID();
    const { postCallCard } = await import('../callsCard');
    const messageId = postCallCard(store, conv, {
      id: callId,
      orgId,
      conversationId,
      meetingId: crypto.randomUUID(),
      initiatorId: jordan.userId,
      mediaKind: 'video',
      scope: 'group',
      state: 'active',
      isRingingGroup: false,
      ringExpiresAt: null,
      answeredAt: null,
      endedAt: null,
      endReason: null,
      createdAt: store.nowIso(),
      updatedAt: store.nowIso(),
      createdOrder: 1,
      cardMessageId: null,
      participants: [],
    });

    const record = store.chat.messagesByConversation.get(conversationId)!.find((m) => m.id === messageId)!;
    expect(record.card?.actions).toEqual([
      { id: 'join', label: 'Join call', style: 'primary', value: { callId }, isDisabled: false, allowedUserIds: null, selectedUserIds: [] },
    ]);
    expect(store.chat.cards.getState(messageId)?.state).toEqual({ callId, mediaKind: 'video', status: 'live' });
  });
});

describe('calls ring job on the demo scheduled jobs', () => {
  it('ends a ringing call missed only once its 30 s ring has run out', async () => {
    const { store, fixtures, person, call } = setup();
    const orgId = await fixtures.createOrg('Platform Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');

    const dm = await call(jordan, 'POST', '/v1/conversations', { kind: 'dm', userId: chris.userId });
    const conversationId = ((await dm.json()) as { id: string }).id;
    const started = await call(jordan, 'POST', '/v1/calls', {
      conversationId,
      mediaKind: 'audio',
      clientId: crypto.randomUUID(),
    });
    expect(started.status).toBe(201);
    const callId = ((await started.json()) as { id: string }).id;

    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 20, kind: 'calls.ring_timeout' })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
      retried: 0,
    });
    expect(store.calls.calls.get(callId)?.state).toBe('ringing');

    expect(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 31, kind: 'calls.ring_timeout' })).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      retried: 0,
    });
    expect(store.calls.calls.get(callId)).toMatchObject({ state: 'ended', endReason: 'missed' });

    const missed = store.notifications.rows.filter((r) => r.recipientId === chris.userId && r.kind === 'call_missed');
    expect(missed).toHaveLength(1);
    expect(missed[0]).toMatchObject({ source: 'calls', actorId: jordan.userId, target: { type: 'conversation', id: conversationId } });

    // The job skips a call that already ended, so a second sweep does nothing.
    expect((await fixtures.advanceScheduledJobs({ orgId, advanceSeconds: 31, kind: 'calls.ring_timeout' })).processed).toBe(0);
  });
});

describe('calls lifecycle hook on the demo chat handlers', () => {
  it('a member who leaves a live group call is revoked from it and loses its meeting, and the call goes on', async () => {
    const { store, fixtures, person, call } = setup();
    const orgId = await fixtures.createOrg('Platform Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');
    const sam = await person(orgId, 'Sam Rivera');

    const room = await call(jordan, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Platform launch',
      memberIds: [chris.userId, sam.userId],
    });
    const conversationId = ((await room.json()) as { id: string }).id;
    const started = (await (
      await call(jordan, 'POST', '/v1/calls', { conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() })
    ).json()) as CallRecord & { id: string; meetingId: string };
    for (const who of [chris, sam]) {
      const accepted = await call(who, 'POST', `/v1/calls/${started.id}/accept`, { clientId: crypto.randomUUID() });
      expect(accepted.status).toBe(200);
    }

    const left = await call(chris, 'POST', `/v1/conversations/${conversationId}/leave`, {});
    expect(left.status).toBe(204);

    const live = store.calls.calls.get(started.id);
    expect(live).toMatchObject({ state: 'active' });
    expect(live?.participants.find((p) => p.userId === chris.userId)?.state).toBe('revoked');
    expect((await call(chris, 'GET', `/v1/meetings/${started.meetingId}`)).status).toBe(404);
    expect((await call(jordan, 'GET', `/v1/calls/${started.id}`)).status).toBe(200);
  });

  it('takes a member who leaves the group off the caller\'s simulated stage at once', async () => {
    const { store, fixtures, person, call } = setup();
    const orgId = await fixtures.createOrg('Platform Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');
    const sam = await person(orgId, 'Sam Rivera');
    const room = await call(jordan, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Platform launch',
      memberIds: [chris.userId, sam.userId],
    });
    const conversationId = ((await room.json()) as { id: string }).id;
    const started = (await (
      await call(jordan, 'POST', '/v1/calls', { conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() })
    ).json()) as { id: string; meetingId: string };
    for (const who of [chris, sam]) {
      await call(who, 'POST', `/v1/calls/${started.id}/accept`, { clientId: crypto.randomUUID() });
    }
    const session = await createSimulatedAdapter(createStoreRosterSource(store)).connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: jordan.userId,
      userId: jordan.userId,
      meetingId: started.meetingId,
      micOn: false,
      cameraOn: false,
    });
    const onStage = () => session.getSnapshot().participants.map((p) => p.userId);
    expect(onStage()).toContain(chris.userId);

    expect((await call(chris, 'POST', `/v1/conversations/${conversationId}/leave`, {})).status).toBe(204);
    expect(onStage()).not.toContain(chris.userId);
    expect(onStage()).toContain(sam.userId);
    session.leave();
  });

  it('dissolving a group with a ring still on ends the call with no call message and no missed-call notification', async () => {
    const { store, fixtures, person, call, listen } = setup();
    const orgId = await fixtures.createOrg('Platform Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');
    const sam = await person(orgId, 'Sam Rivera');
    const chrisFrames = listen(chris);

    const room = await call(jordan, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Platform launch',
      memberIds: [chris.userId, sam.userId],
    });
    const conversationId = ((await room.json()) as { id: string }).id;
    const started = (await (
      await call(jordan, 'POST', '/v1/calls', { conversationId, mediaKind: 'video', clientId: crypto.randomUUID() })
    ).json()) as { id: string };

    expect((await call(jordan, 'POST', `/v1/conversations/${conversationId}/dissolve`, {})).status).toBe(204);

    const ended = store.calls.calls.get(started.id);
    expect(ended).toMatchObject({ state: 'ended', endReason: 'conversation_closed' });
    const stopped = chrisFrames.filter((f) => f.type === 'call.ring_stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].data).toEqual({ callId: started.id, conversationId, reason: 'ended', answeredClientId: null });

    const messages = store.chat.messagesByConversation.get(conversationId) ?? [];
    expect(messages.some((m) => m.system?.type === 'call_missed' || m.system?.type === 'call_ended')).toBe(false);
    expect(store.notifications.rows.some((r) => r.kind === 'call_missed')).toBe(false);
  });
});

describe('who may still see a call, as on the server', () => {
  it('hides an ended call meeting from a member removed from the group afterwards', async () => {
    const { fixtures, person, call } = setup();
    const orgId = await fixtures.createOrg('Platform Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');
    const sam = await person(orgId, 'Sam Rivera');
    const room = await call(jordan, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Platform launch',
      memberIds: [chris.userId, sam.userId],
    });
    const conversationId = ((await room.json()) as { id: string }).id;
    const started = (await (
      await call(jordan, 'POST', '/v1/calls', { conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() })
    ).json()) as { id: string; meetingId: string };
    expect((await call(chris, 'POST', `/v1/calls/${started.id}/accept`, { clientId: crypto.randomUUID() })).status).toBe(200);
    expect((await call(jordan, 'POST', `/v1/calls/${started.id}/leave`, {})).status).toBe(200);
    expect((await call(chris, 'POST', `/v1/calls/${started.id}/leave`, {})).status).toBe(200);
    expect((await call(chris, 'GET', `/v1/meetings/${started.meetingId}`)).status).toBe(200);

    const removed = await call(jordan, 'DELETE', `/v1/conversations/${conversationId}/members/${chris.userId}`);
    expect(removed.status).toBe(204);

    expect((await call(chris, 'GET', `/v1/meetings/${started.meetingId}`)).status).toBe(404);
    expect((await call(chris, 'POST', `/v1/meetings/${started.meetingId}/join`, {})).status).toBe(404);
    const list = (await (await call(chris, 'GET', '/v1/meetings')).json()) as { data: Array<{ id: string }> };
    expect(list.data.some((m) => m.id === started.meetingId)).toBe(false);
  });

  it('keeps the host routes on the participant and host checks only, as the server does', async () => {
    const { fixtures, person, call } = setup();
    const orgId = await fixtures.createOrg('Platform Org');
    const jordan = await person(orgId, 'Jordan Lee');
    const chris = await person(orgId, 'Chris Tan');
    const sam = await person(orgId, 'Sam Rivera');
    const room = await call(jordan, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Platform launch',
      memberIds: [chris.userId, sam.userId],
    });
    const conversationId = ((await room.json()) as { id: string }).id;
    const started = (await (
      await call(sam, 'POST', '/v1/calls', { conversationId, mediaKind: 'audio', clientId: crypto.randomUUID() })
    ).json()) as { id: string; meetingId: string };
    expect((await call(chris, 'POST', `/v1/calls/${started.id}/accept`, { clientId: crypto.randomUUID() })).status).toBe(200);
    expect((await call(sam, 'POST', `/v1/calls/${started.id}/leave`, {})).status).toBe(200);
    expect((await call(chris, 'POST', `/v1/calls/${started.id}/leave`, {})).status).toBe(200);
    expect((await call(jordan, 'DELETE', `/v1/conversations/${conversationId}/members/${chris.userId}`)).status).toBe(204);
    expect((await call(sam, 'POST', `/v1/conversations/${conversationId}/leave`, {})).status).toBe(204);

    const patch = { isLobbyEnabled: true };
    const codeOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
    const asGuest = await call(chris, 'PATCH', `/v1/meetings/${started.meetingId}`, patch);
    expect(asGuest.status).toBe(403);
    expect(await codeOf(asGuest)).toBe('permission_denied');
    const asHost = await call(sam, 'PATCH', `/v1/meetings/${started.meetingId}`, patch);
    expect(asHost.status).toBe(409);
    expect(await codeOf(asHost)).toBe('conflict');
  });

  it('refuses an ext_dm call once the contact pair is removed', async () => {
    const { store, fixtures, person, call } = setup();
    const a = await person(await fixtures.createOrg('Platform Org'), 'Jordan Lee');
    const b = await person(await fixtures.createOrg('Northstar Studio'), 'Taylor Scott');
    const emailOf = (p: { userId: string }) => store.users.get(p.userId)!.email;

    expect((await call(a, 'POST', '/v1/contacts/external', { email: emailOf(b) })).status).toBe(202);
    const incoming = (await (await call(b, 'GET', '/v1/contacts/external?limit=200')).json()) as {
      data: Array<{ id: string; direction: string }>;
    };
    const request = incoming.data.find((r) => r.direction === 'incoming')!;
    expect((await call(b, 'POST', `/v1/contacts/external/${request.id}/accept`, {})).status).toBe(200);
    const ext = (await (await call(a, 'POST', '/v1/conversations', { kind: 'ext_dm', userId: b.userId })).json()) as {
      id: string;
    };
    const first = await call(a, 'POST', '/v1/calls', { conversationId: ext.id, mediaKind: 'audio', clientId: crypto.randomUUID() });
    expect(first.status).toBe(201);
    const firstCall = (await first.json()) as { id: string };
    expect((await call(a, 'POST', `/v1/calls/${firstCall.id}/cancel`, {})).status).toBe(200);

    const rows = (await (await call(b, 'GET', '/v1/contacts/external?limit=200')).json()) as {
      data: Array<{ id: string; contact: { userId: string } | null }>;
    };
    const row = rows.data.find((r) => r.contact?.userId === a.userId)!;
    expect((await call(b, 'DELETE', `/v1/contacts/external/${row.id}`)).status).toBe(204);

    const refused = await call(a, 'POST', '/v1/calls', { conversationId: ext.id, mediaKind: 'audio', clientId: crypto.randomUUID() });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('permission_denied');
  });
  it('answers 409 when the ext_dm pair is accepted but the other side is inactive', async () => {
    const { store, fixtures, person, call } = setup();
    const a = await person(await fixtures.createOrg('Platform Org'), 'Jordan Lee');
    const b = await person(await fixtures.createOrg('Northstar Studio'), 'Taylor Scott');
    expect((await call(a, 'POST', '/v1/contacts/external', { email: store.users.get(b.userId)!.email })).status).toBe(202);
    const incoming = (await (await call(b, 'GET', '/v1/contacts/external?limit=200')).json()) as {
      data: Array<{ id: string; direction: string }>;
    };
    const request = incoming.data.find((r) => r.direction === 'incoming')!;
    expect((await call(b, 'POST', `/v1/contacts/external/${request.id}/accept`, {})).status).toBe(200);
    const ext = (await (await call(a, 'POST', '/v1/conversations', { kind: 'ext_dm', userId: b.userId })).json()) as {
      id: string;
    };

    store.findMembership(b.orgId, b.userId)!.deactivatedAt = store.nowIso();
    const refused = await call(a, 'POST', '/v1/calls', { conversationId: ext.id, mediaKind: 'audio', clientId: crypto.randomUUID() });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('conflict');
  });
});
