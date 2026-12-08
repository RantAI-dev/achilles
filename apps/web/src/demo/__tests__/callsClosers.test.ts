// The cross-org call close jobs of the demo (crates/achilles-meetings/src/calls/closers.rs): a blocked or removed
// contact closes the pair's calls, a deactivated member is revoked from theirs. Also the external group start
// that skips a member blocked in either direction.
import { describe, expect, it } from 'bun:test';
import type { CallRecord } from '../callsStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  email: string;
  cookie: string;
}

interface Frame {
  type: string;
  data: Record<string, unknown>;
}

interface ContactRow {
  id: string;
  direction: string;
  email: string;
  contact: { userId: string } | null;
}

function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();

  async function person(orgId: string, role = 'member'): Promise<Person> {
    const { userId, email } = await fixtures.createUser({ orgId, role });
    const token = `session-${userId}`;
    store.createSession(token, userId, orgId);
    return { userId, orgId, email, cookie: `achilles_session=${token}` };
  }

  function send(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(path, {
      method,
      headers: { cookie: who.cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Every frame the person's devices get from now on. */
  function listen(who: Person): Frame[] {
    const frames: Frame[] = [];
    store.eventBus.subscribeUser(who.orgId, who.userId, (frame) => {
      if (frame.type === 'event') frames.push({ type: frame.event.type, data: frame.event.data as Record<string, unknown> });
    });
    return frames;
  }

  /** `who` asks `peer` for a contact, `peer` accepts it: an accepted pair on both sides. */
  async function connect(who: Person, peer: Person): Promise<void> {
    const requested = await send(who, 'POST', '/v1/contacts/external', { email: peer.email });
    expect(requested.status).toBe(202);
    const incoming = await rowsOf(peer);
    const row = incoming.find((r) => r.direction === 'incoming' && r.email.toLowerCase() === who.email.toLowerCase());
    if (!row) throw new Error('no incoming request');
    expect((await send(peer, 'POST', `/v1/contacts/external/${row.id}/accept`)).status).toBe(200);
  }

  async function rowsOf(who: Person): Promise<ContactRow[]> {
    const res = await send(who, 'GET', '/v1/contacts/external?limit=200');
    return ((await res.json()) as { data: ContactRow[] }).data;
  }

  async function rowIdFor(who: Person, peer: Person): Promise<string> {
    const row = (await rowsOf(who)).find((r) => r.contact?.userId === peer.userId);
    if (!row) throw new Error('no contact row');
    return row.id;
  }

  async function extDm(a: Person, b: Person): Promise<string> {
    const res = await send(a, 'POST', '/v1/conversations', { kind: 'ext_dm', userId: b.userId });
    expect([200, 201]).toContain(res.status);
    return ((await res.json()) as { id: string }).id;
  }

  async function group(who: Person, memberIds: string[]): Promise<string> {
    const res = await send(who, 'POST', '/v1/conversations', { kind: 'channel', name: 'ext group', isExternal: true, memberIds });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function startCall(who: Person, conversationId: string): Promise<Response> {
    return send(who, 'POST', '/v1/calls', { conversationId, mediaKind: 'video', clientId: crypto.randomUUID() });
  }

  async function startedCall(who: Person, conversationId: string): Promise<CallRecord> {
    const res = await startCall(who, conversationId);
    expect([200, 201]).toContain(res.status);
    return (await res.json()) as CallRecord;
  }

  async function runJobs(orgIds: string[], kind: string, advanceSeconds = 0) {
    const reports = [];
    for (const orgId of orgIds) {
      reports.push(await fixtures.advanceScheduledJobs({ orgId, advanceSeconds, kind }));
    }
    return reports;
  }

  const callOf = (id: string): CallRecord => {
    const call = store.calls.calls.get(id);
    if (!call) throw new Error(`no call ${id}`);
    return call;
  };

  /** The demo's ring and ring-stop frames are stamped with the clock, so steps are split by a tick. */
  const tick = () => Bun.sleep(2);

  return { store, fixtures, person, send, listen, connect, rowIdFor, extDm, group, startCall, startedCall, runJobs, callOf, tick };
}

describe('calls.contact_closed in the demo', () => {
  it('blocking the contact queues the job, and the job ends a ringing ext_dm call with no message', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const b = await t.person(orgB);
    await t.connect(a, b);
    const conversationId = await t.extDm(a, b);
    const phone = t.listen(b);
    const call = await t.startedCall(a, conversationId);
    expect(call.state).toBe('ringing');

    expect((await t.send(b, 'POST', `/v1/contacts/external/${await t.rowIdFor(b, a)}/block`)).status).toBe(200);
    expect(t.callOf(call.id).state).toBe('ringing');

    await t.runJobs([orgA, orgB], 'calls.contact_closed');

    expect(t.callOf(call.id)).toMatchObject({ state: 'ended', endReason: 'conversation_closed' });
    expect(phone.some((f) => f.type === 'call.ring_stopped' && f.data.callId === call.id)).toBe(true);
    const messages = t.store.chat.messagesByConversation.get(conversationId) ?? [];
    expect(messages.filter((m) => m.kind === 'system')).toEqual([]);
  });

  it('removing an accepted contact ends its live ext_dm call', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const b = await t.person(orgB);
    await t.connect(a, b);
    const conversationId = await t.extDm(a, b);
    const call = await t.startedCall(a, conversationId);
    expect((await t.send(b, 'POST', `/v1/calls/${call.id}/accept`, { clientId: crypto.randomUUID() })).status).toBe(200);

    expect((await t.send(a, 'DELETE', `/v1/contacts/external/${await t.rowIdFor(a, b)}`)).status).toBe(204);
    expect(t.callOf(call.id).state).toBe('active');

    await t.runJobs([orgA, orgB], 'calls.contact_closed');
    expect(t.callOf(call.id)).toMatchObject({ state: 'ended', endReason: 'conversation_closed' });
  });

  it('removing the contact stops the other person ring on a group call one of the pair started, and cancels it when nobody else rings', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const b = await t.person(orgB);
    await t.connect(a, b);
    const conversationId = await t.group(a, [b.userId]);
    const call = await t.startedCall(a, conversationId);
    expect(call).toMatchObject({ scope: 'group', state: 'ringing' });

    expect((await t.send(a, 'DELETE', `/v1/contacts/external/${await t.rowIdFor(a, b)}`)).status).toBe(204);
    await t.runJobs([orgA, orgB], 'calls.contact_closed');

    expect(t.callOf(call.id)).toMatchObject({ state: 'ended', endReason: 'cancelled' });
    expect(t.callOf(call.id).participants.find((p) => p.userId === b.userId)?.state).toBe('revoked');
  });

  it('a group call started after the removal is left alone', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const b = await t.person(orgB);
    await t.connect(a, b);
    const conversationId = await t.group(a, [b.userId]);
    expect((await t.send(a, 'DELETE', `/v1/contacts/external/${await t.rowIdFor(a, b)}`)).status).toBe(204);
    await t.tick();

    const call = await t.startedCall(a, conversationId);
    await t.runJobs([orgA, orgB], 'calls.contact_closed');

    expect(t.callOf(call.id)).toMatchObject({ state: 'ringing' });
    expect(t.callOf(call.id).participants.find((p) => p.userId === b.userId)?.state).toBe('ringing');
  });
});

describe('calls.member_deactivated in the demo', () => {
  it('queues the job on deactivation, and the job cancels a ringing direct call', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const b = await t.person(orgB);
    const admin = await t.person(orgB, 'admin');
    await t.connect(a, b);
    const conversationId = await t.extDm(a, b);
    const call = await t.startedCall(a, conversationId);

    expect((await t.send(admin, 'POST', `/v1/admin/users/${b.userId}/deactivate`)).status).toBe(200);
    expect(t.callOf(call.id).state).toBe('ringing');

    await t.runJobs([orgA, orgB], 'calls.member_deactivated');
    expect(t.callOf(call.id)).toMatchObject({ state: 'ended', endReason: 'cancelled' });
  });

  it('ends an answered direct call completed', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const b = await t.person(orgB);
    const admin = await t.person(orgB, 'admin');
    await t.connect(a, b);
    const conversationId = await t.extDm(a, b);
    const call = await t.startedCall(a, conversationId);
    expect((await t.send(b, 'POST', `/v1/calls/${call.id}/accept`, { clientId: crypto.randomUUID() })).status).toBe(200);

    expect((await t.send(admin, 'POST', `/v1/admin/users/${b.userId}/deactivate`)).status).toBe(200);
    await t.runJobs([orgA, orgB], 'calls.member_deactivated');
    expect(t.callOf(call.id)).toMatchObject({ state: 'ended', endReason: 'completed' });
  });

  it('revokes the deactivated member from a group call and leaves the call going', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const colleague = await t.person(orgA);
    const b = await t.person(orgB);
    const admin = await t.person(orgB, 'admin');
    await t.connect(a, b);
    const conversationId = await t.group(a, [colleague.userId, b.userId]);
    const call = await t.startedCall(a, conversationId);

    expect((await t.send(admin, 'POST', `/v1/admin/users/${b.userId}/deactivate`)).status).toBe(200);
    await t.runJobs([orgA, orgB], 'calls.member_deactivated');

    const after = t.callOf(call.id);
    expect(after.state).toBe('ringing');
    expect(after.participants.find((p) => p.userId === b.userId)?.state).toBe('revoked');
    expect(after.participants.find((p) => p.userId === colleague.userId)?.state).toBe('ringing');
  });

  it('runs the follow-up job 15 seconds after the deactivation, not before', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const b = await t.person(orgB);
    const admin = await t.person(orgB, 'admin');
    await t.connect(a, b);
    const conversationId = await t.extDm(a, b);
    expect((await t.send(admin, 'POST', `/v1/admin/users/${b.userId}/deactivate`)).status).toBe(200);

    expect((await t.runJobs([orgB], 'calls.member_deactivated'))[0].processed).toBe(1);
    expect((await t.runJobs([orgB], 'calls.member_deactivated'))[0].processed).toBe(0);
    expect((await t.runJobs([orgB], 'calls.member_deactivated', 15))[0].processed).toBe(1);
  });
});

describe('the external group start skips a member blocked in either direction', () => {
  it('does not ring a member who blocked the caller, and lets that member join the live call', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const colleague = await t.person(orgA);
    const b = await t.person(orgB);
    await t.connect(a, b);
    const conversationId = await t.group(a, [colleague.userId, b.userId]);
    expect((await t.send(b, 'POST', `/v1/contacts/external/${await t.rowIdFor(b, a)}/block`)).status).toBe(200);

    const call = await t.startedCall(a, conversationId);
    expect(call.participants.map((p) => p.userId).sort()).toEqual([a.userId, colleague.userId].sort());
    expect(call.participants.find((p) => p.userId === colleague.userId)?.state).toBe('ringing');

    const joined = await t.send(b, 'POST', '/v1/calls', { conversationId, mediaKind: 'video', clientId: crypto.randomUUID() });
    expect([200, 201]).toContain(joined.status);
    expect(((await joined.json()) as { myState: string }).myState).toBe('joined');
  });

  it('does not ring a member whom the caller blocked', async () => {
    const t = setup();
    const orgA = await t.fixtures.createOrg('Org A');
    const orgB = await t.fixtures.createOrg('Org B');
    const a = await t.person(orgA);
    const colleague = await t.person(orgA);
    const b = await t.person(orgB);
    await t.connect(a, b);
    const conversationId = await t.group(a, [colleague.userId, b.userId]);
    expect((await t.send(a, 'POST', `/v1/contacts/external/${await t.rowIdFor(a, b)}/block`)).status).toBe(200);

    const call = await t.startedCall(a, conversationId);
    expect(call.participants.some((p) => p.userId === b.userId)).toBe(false);
    expect(call.participants.find((p) => p.userId === colleague.userId)?.state).toBe('ringing');
  });
});
