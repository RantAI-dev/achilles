// The demo door of the non-lobby `meeting.roster_changed` writes: a participant connecting or
// disconnecting (`markConnected`), a host kick, and a calendar attendee sync. Each publishes one
// frame per participant row after the write; a no-change call publishes none.
import { describe, expect, it } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

interface Person {
  userId: string;
  orgId: string;
  cookie: string;
}

interface Received {
  type: string;
  data: Record<string, unknown>;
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
      if (frame.type === 'event') received.push({ type: frame.event.type, data: frame.event.data as Record<string, unknown> });
    });
    return received;
  }

  const rosterFrames = (received: Received[]) => received.filter((r) => r.type === 'meeting.roster_changed');

  async function createMeeting(host: Person, peerIds: string[]): Promise<string> {
    const res = await call(host, 'POST', '/v1/meetings', { title: 'Sync', kind: 'instant', participantIds: peerIds });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  return { store, person, call, listen, rosterFrames, createMeeting };
}

describe('demo meeting.roster_changed on connect and disconnect', () => {
  it('markConnected publishes only when the connected state flips', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, [peer.userId]);
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    t.store.meetings.markConnected(id, peer.userId, true);
    const one = [{ type: 'meeting.roster_changed', data: { meetingId: id } }];
    expect(t.rosterFrames(hostFrames)).toEqual(one);
    expect(t.rosterFrames(peerFrames)).toEqual(one);

    // Already connected, an unknown user and an unknown meeting change nothing.
    t.store.meetings.markConnected(id, peer.userId, true);
    t.store.meetings.markConnected(id, crypto.randomUUID(), true);
    t.store.meetings.markConnected(crypto.randomUUID(), peer.userId, false);
    expect(t.rosterFrames(hostFrames)).toHaveLength(1);
    expect(t.rosterFrames(peerFrames)).toHaveLength(1);

    // Disconnecting the never-connected host publishes none; the peer flipping does.
    t.store.meetings.markConnected(id, host.userId, false);
    expect(t.rosterFrames(hostFrames)).toHaveLength(1);
    t.store.meetings.markConnected(id, peer.userId, false);
    expect(t.rosterFrames(hostFrames)).toEqual([...one, ...one]);
    expect(t.rosterFrames(peerFrames)).toEqual([...one, ...one]);

    t.store.meetings.markConnected(id, peer.userId, false);
    expect(t.rosterFrames(hostFrames)).toHaveLength(2);
    expect(t.rosterFrames(peerFrames)).toHaveLength(2);
  });
});

describe('demo meeting.roster_changed on kick', () => {
  it('kick publishes to every participant including the kicked user; errors publish none', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const carol = await t.person();
    const id = await t.createMeeting(host, [peer.userId, carol.userId]);
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);
    const carolFrames = t.listen(carol);

    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${peer.userId}/kick`, {})).status).toBe(200);
    const one = [{ type: 'meeting.roster_changed', data: { meetingId: id } }];
    expect(t.rosterFrames(hostFrames)).toEqual(one);
    expect(t.rosterFrames(peerFrames)).toEqual(one);
    expect(t.rosterFrames(carolFrames)).toEqual(one);

    // Kicking the host is a conflict and an unknown target a not-found: neither publishes.
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${host.userId}/kick`, {})).status).toBe(409);
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${crypto.randomUUID()}/kick`, {})).status).toBe(404);
    expect(t.rosterFrames(hostFrames)).toHaveLength(1);
    expect(t.rosterFrames(peerFrames)).toHaveLength(1);
    expect(t.rosterFrames(carolFrames)).toHaveLength(1);
  });
});

describe('demo meeting.roster_changed on calendar attendee sync', () => {
  const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
  const CHRIS = usersFixture.find((u) => u.email === 'chris@rantai.test')!;
  const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;

  it('adding an attendee to a linked event publishes to the enlarged roster; no-add syncs none', async () => {
    const store = new DemoStore();
    const fetch = createDemoFetchWithStore(store, { browserSession: false });
    const login = async (email: string): Promise<string> => {
      const res = await fetch('/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'anything' }),
      });
      expect(res.status).toBe(200);
      const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
      return line!.split(';')[0];
    };
    const call = (cookie: string, method: string, path: string, body?: unknown): Promise<Response> =>
      fetch(path, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const listen = (userId: string): Received[] => {
      const received: Received[] = [];
      store.eventBus.subscribeUser(orgFixture.id, userId, (frame) => {
        if (frame.type === 'event') received.push({ type: frame.event.type, data: frame.event.data as Record<string, unknown> });
      });
      return received;
    };
    const rosterFrames = (received: Received[]) => received.filter((r) => r.type === 'meeting.roster_changed');

    const alex = await login(ALEX.email);
    await login(CHRIS.email);
    await login(JORDAN.email);
    const created = await call(alex, 'POST', '/v1/calendar/events', {
      title: 'Planning',
      isAllDay: false,
      startLocal: '2027-01-04T10:00:00',
      timeZone: 'Asia/Jakarta',
      durationMinutes: 60,
      attendeeIds: [CHRIS.id],
    });
    expect(created.status).toBe(201);
    const eventId = ((await created.json()) as { id: string }).id;
    const added = await call(alex, 'POST', `/v1/calendar/events/${eventId}/conference`);
    expect(added.status).toBe(200);
    const { conference } = (await added.json()) as { conference: { meetingId: string } };
    const meetingId = conference.meetingId;

    const alexFrames = listen(ALEX.id);
    const chrisFrames = listen(CHRIS.id);
    const jordanFrames = listen(JORDAN.id);

    // Jordan joins the event: the sync adds her row and frames the whole enlarged roster.
    expect(
      (await call(alex, 'PATCH', `/v1/calendar/events/${eventId}`, { attendeeIds: [CHRIS.id, JORDAN.id] })).status
    ).toBe(200);
    const one = [{ type: 'meeting.roster_changed', data: { meetingId } }];
    expect(rosterFrames(alexFrames)).toEqual(one);
    expect(rosterFrames(chrisFrames)).toEqual(one);
    expect(rosterFrames(jordanFrames)).toEqual(one);

    // A sync that adds nobody (same attendees, then a title-only edit) publishes none.
    expect(
      (await call(alex, 'PATCH', `/v1/calendar/events/${eventId}`, { attendeeIds: [CHRIS.id, JORDAN.id] })).status
    ).toBe(200);
    expect((await call(alex, 'PATCH', `/v1/calendar/events/${eventId}`, { title: 'Planning II' })).status).toBe(200);
    expect(rosterFrames(alexFrames)).toHaveLength(1);
    expect(rosterFrames(chrisFrames)).toHaveLength(1);
    expect(rosterFrames(jordanFrames)).toHaveLength(1);
  });
});
