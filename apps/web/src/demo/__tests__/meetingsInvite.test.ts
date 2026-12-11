// The demo door of POST /v1/meetings/{id}/participants: the frames, the audit row and the invite
// notification that the server writes for an add (plan W3-30, "Behaviour" 10 to 14).
import { describe, expect, it } from 'bun:test';
import { isTargetVisible } from '../notificationsCount';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

interface Received {
  type: string;
  data: unknown;
}

function setup() {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();
  let orgIdPromise: Promise<string> | null = null;
  const orgId = () => (orgIdPromise ??= fixtures.createOrg('Demo Org'));

  async function person(): Promise<Person> {
    const { userId } = await fixtures.createUser({ orgId: await orgId() });
    const token = `session-${userId}`;
    store.createSession(token, userId, await orgId());
    return { userId, orgId: await orgId(), cookie: `achilles_session=${token}` };
  }

  function call(who: Person, method: string, path: string, body?: unknown): Promise<Response> {
    return demoFetch(path, {
      method,
      headers: { cookie: who.cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Every event frame the person's devices get from now on. */
  function listen(who: Person): Received[] {
    const received: Received[] = [];
    store.eventBus.subscribeUser(who.orgId, who.userId, (frame) => {
      if (frame.type === 'event') received.push({ type: frame.event.type, data: frame.event.data });
    });
    return received;
  }

  const rosterFrames = (received: Received[]) => received.filter((r) => r.type === 'meeting.roster_changed');
  const addedAudits = () => store.auditLogs.filter((row) => row.action === 'meeting.participants_added');

  return { store, call, person, listen, rosterFrames, addedAudits, orgId };
}

describe('demo POST /v1/meetings/{id}/participants', () => {
  it('a successful add publishes one roster frame to each seated person but the host, and records the audit row and the invite', async () => {
    const { store, call, person, listen, rosterFrames, addedAudits } = setup();
    const host = await person();
    const peer = await person();
    const invitee = await person();
    const created = await call(host, 'POST', '/v1/meetings', { kind: 'instant', title: 'Budget sign-off', participantIds: [peer.userId] });
    const { id } = (await created.json()) as { id: string };
    const hostFrames = listen(host);
    const peerFrames = listen(peer);
    const inviteeFrames = listen(invitee);

    const res = await call(host, 'POST', `/v1/meetings/${id}/participants`, { userIds: [invitee.userId] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { participants: { userId: string; admissionState: string }[] };
    expect(body.participants.find((p) => p.userId === invitee.userId)?.admissionState).toBe('admitted');

    expect(rosterFrames(hostFrames)).toEqual([]);
    expect(rosterFrames(peerFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);
    expect(rosterFrames(inviteeFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);

    expect(addedAudits()).toHaveLength(1);
    expect(addedAudits()[0].objectId).toBe(id);
    expect(addedAudits()[0].metadata).toEqual({ userIds: [invitee.userId] });

    const invites = store.notifications.rows.filter((r) => r.kind === 'meeting_invited' && r.recipientId === invitee.userId);
    expect(invites).toHaveLength(1);
    expect(invites[0]).toMatchObject({ source: 'calls', actorId: host.userId, target: { type: 'meeting', id } });
    expect(isTargetVisible(store, invites[0], invitee.orgId, invitee.userId)).toBe(true);
  });

  it('a no-op add answers 200 with the same roster, publishes nothing and writes no second audit row', async () => {
    const { call, person, listen, rosterFrames, addedAudits } = setup();
    const host = await person();
    const peer = await person();
    const invitee = await person();
    const { id } = (await (await call(host, 'POST', '/v1/meetings', { kind: 'instant', title: 'Payroll cutover', participantIds: [] })).json()) as { id: string };
    await call(host, 'POST', `/v1/meetings/${id}/participants`, { userIds: [invitee.userId] });
    const peerFrames = listen(peer);
    const inviteeFrames = listen(invitee);

    const again = await call(host, 'POST', `/v1/meetings/${id}/participants`, { userIds: [invitee.userId] });
    expect(again.status).toBe(200);

    expect(rosterFrames(peerFrames)).toEqual([]);
    expect(rosterFrames(inviteeFrames)).toEqual([]);
    expect(addedAudits()).toHaveLength(1);
  });

  it('a kicked person added again is re-invited in place, gets a roster frame and a fresh invite', async () => {
    const { store, call, person, listen, rosterFrames, addedAudits } = setup();
    const host = await person();
    const invitee = await person();
    const created = (await (await call(host, 'POST', '/v1/meetings', { kind: 'instant', title: 'Sprint planning', participantIds: [invitee.userId] })).json()) as { id: string; participants: { userId: string; participantId: string }[] };
    const { id } = created;
    const seatId = created.participants.find((p) => p.userId === invitee.userId)?.participantId;
    expect(seatId).toEqual(expect.any(String));
    const inviteeFrames = listen(invitee);

    await call(host, 'POST', `/v1/meetings/${id}/participants/${invitee.userId}/kick`, {});
    const invite = store.notifications.rows.find((r) => r.kind === 'meeting_invited' && r.recipientId === invitee.userId);
    expect(invite).toBeUndefined();

    const res = await call(host, 'POST', `/v1/meetings/${id}/participants`, { userIds: [invitee.userId] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { participants: { userId: string; admissionState: string }[] };
    expect(body.participants.filter((p) => p.userId === invitee.userId)).toEqual([
      { userId: invitee.userId, participantId: seatId, role: 'participant', admissionState: 'admitted', isConnected: false },
    ]);
    // One frame for the kick and one for the re-invite.
    expect(rosterFrames(inviteeFrames)).toHaveLength(2);
    expect(addedAudits()).toHaveLength(1);
    const reinvite = store.notifications.rows.filter((r) => r.kind === 'meeting_invited' && r.recipientId === invitee.userId);
    expect(reinvite).toHaveLength(1);
    expect(isTargetVisible(store, reinvite[0], invitee.orgId, invitee.userId)).toBe(true);
  });

  it('more than 99 ids still lists every bad item, as the server does', async () => {
    const { call, person } = setup();
    const host = await person();
    const created = await call(host, 'POST', '/v1/meetings', { kind: 'instant', title: 'Vendor shortlist', participantIds: [] });
    const { id } = (await created.json()) as { id: string };
    const ids = Array.from({ length: 100 }, () => crypto.randomUUID());
    ids[5] = 'x';
    const res = await call(host, 'POST', `/v1/meetings/${id}/participants`, { userIds: ids });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; errors: { field: string; code: string }[] } };
    expect(body.error.code).toBe('invalid_request');
    expect(body.error.errors.map((e) => [e.field, e.code])).toEqual([
      ['/userIds', 'too_many_items'],
      ['/userIds/5', 'invalid_uuid'],
    ]);
  });
});
