// The demo door of `meeting.status_changed` (and the lobby roster frames): every demo status write
// publishes the server's frame shape to every participant, the actor included.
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

  const statusFrames = (received: Received[]) => received.filter((r) => r.type === 'meeting.status_changed');
  const rosterFrames = (received: Received[]) => received.filter((r) => r.type === 'meeting.roster_changed');

  async function createMeeting(host: Person, peer: Person, body: Record<string, unknown>): Promise<string> {
    const res = await call(host, 'POST', '/v1/meetings', { title: 'Sync', participantIds: [peer.userId], ...body });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  return { store, fixtures, orgId, person, call, listen, statusFrames, rosterFrames, createMeeting };
}

describe('demo meeting.status_changed frames', () => {
  it('create publishes idle to every participant, actor included', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    const id = await t.createMeeting(host, peer, { kind: 'instant' });

    const expected = [{ type: 'meeting.status_changed', data: { meetingId: id, status: 'idle', startedAt: null, endedAt: null, endReason: null, updatedAt: expect.any(String) } }];
    expect(t.statusFrames(hostFrames)).toEqual(expected);
    expect(t.statusFrames(peerFrames)).toEqual(expected);
  });

  it('the first join publishes live with a startedAt to every participant', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'instant' });
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    expect((await t.call(host, 'POST', `/v1/meetings/${id}/join`, {})).status).toBe(200);

    for (const frames of [hostFrames, peerFrames]) {
      const got = t.statusFrames(frames);
      expect(got).toHaveLength(1);
      expect(got[0].data).toMatchObject({ meetingId: id, status: 'live', endedAt: null, endReason: null });
      expect(got[0].data.startedAt).toEqual(expect.any(String));
    }
  });

  it('host end of a live scheduled meeting publishes idle to every participant', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'scheduled' });
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/join`, {})).status).toBe(200);
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    expect((await t.call(host, 'POST', `/v1/meetings/${id}/end`, {})).status).toBe(200);

    for (const frames of [hostFrames, peerFrames]) {
      expect(t.statusFrames(frames).map((f) => f.data)).toEqual([
        expect.objectContaining({ meetingId: id, status: 'idle', startedAt: null, endReason: null }),
      ]);
    }
  });

  it('host end of an idle instant meeting publishes ended with host_ended to every participant', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'instant' });
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    expect((await t.call(host, 'POST', `/v1/meetings/${id}/end`, {})).status).toBe(200);

    for (const frames of [hostFrames, peerFrames]) {
      expect(t.statusFrames(frames).map((f) => f.data)).toEqual([
        expect.objectContaining({ meetingId: id, status: 'ended', endReason: 'host_ended' }),
      ]);
      expect(t.statusFrames(frames)[0].data.endedAt).toEqual(expect.any(String));
    }
  });

  it('the empty reap of a live instant meeting publishes ended with empty to every participant', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'instant' });
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/join`, {})).status).toBe(200);
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    await t.fixtures.advanceScheduledJobs({ orgId: host.orgId, advanceSeconds: 61, kind: 'meetings.reap' });

    for (const frames of [hostFrames, peerFrames]) {
      expect(t.statusFrames(frames).map((f) => f.data)).toEqual([
        expect.objectContaining({ meetingId: id, status: 'ended', endReason: 'empty' }),
      ]);
    }
  });

  it('a call meeting create publishes idle to the initiator and every callee', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const room = await t.call(host, 'POST', '/v1/conversations', { kind: 'channel', name: 'Launch', memberIds: [peer.userId] });
    expect(room.status).toBe(201);
    const conversationId = ((await room.json()) as { id: string }).id;
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    const res = await t.call(host, 'POST', '/v1/calls', { conversationId, mediaKind: 'video', clientId: crypto.randomUUID() });
    expect([200, 201]).toContain(res.status);
    const call = (await res.json()) as { meetingId: string };

    for (const frames of [hostFrames, peerFrames]) {
      expect(t.statusFrames(frames).map((f) => f.data)).toEqual([
        expect.objectContaining({ meetingId: call.meetingId, status: 'idle', startedAt: null }),
      ]);
    }
  });
});

describe('demo lobby meeting.roster_changed frames (every participant, actor included)', () => {
  it('admit publishes a roster frame to everyone including the host who admitted', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'instant', isLobbyEnabled: true });
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${peer.userId}/admit`, {})).status).toBe(200);

    expect(t.rosterFrames(hostFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);
    expect(t.rosterFrames(peerFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);

    // Admitting the already admitted peer again changes nothing, so it publishes no frame.
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${peer.userId}/admit`, {})).status).toBe(200);
    expect(t.rosterFrames(hostFrames)).toHaveLength(1);
    expect(t.rosterFrames(peerFrames)).toHaveLength(1);
  });

  it('deny publishes a roster frame to everyone including the host who denied', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'instant', isLobbyEnabled: true });
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${peer.userId}/deny`, {})).status).toBe(200);

    expect(t.rosterFrames(hostFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);
    expect(t.rosterFrames(peerFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);

    // Denying the already rejected peer again changes nothing, so it publishes no frame.
    expect((await t.call(host, 'POST', `/v1/meetings/${id}/participants/${peer.userId}/deny`, {})).status).toBe(200);
    expect(t.rosterFrames(hostFrames)).toHaveLength(1);
    expect(t.rosterFrames(peerFrames)).toHaveLength(1);
  });

  it('a knock (pending join attempt) publishes a roster frame to everyone including the knocker', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'instant', isLobbyEnabled: true });
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    const res = await t.call(peer, 'POST', `/v1/meetings/${id}/join`, {});
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('meeting_not_admitted');
    expect(t.store.meetings.meetings.get(id)?.participants.find((p) => p.userId === peer.userId)?.admissionState).toBe('waiting');

    expect(t.rosterFrames(hostFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);
    expect(t.rosterFrames(peerFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);
  });

  it('a lobby toggle that changes admission states publishes a roster frame to everyone, and a no-change toggle none', async () => {
    const t = setup();
    const host = await t.person();
    const peer = await t.person();
    const id = await t.createMeeting(host, peer, { kind: 'instant' });
    const hostFrames = t.listen(host);
    const peerFrames = t.listen(peer);

    expect((await t.call(host, 'PATCH', `/v1/meetings/${id}`, { isLobbyEnabled: true })).status).toBe(200);
    expect(t.rosterFrames(hostFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);
    expect(t.rosterFrames(peerFrames)).toEqual([{ type: 'meeting.roster_changed', data: { meetingId: id } }]);

    expect((await t.call(host, 'PATCH', `/v1/meetings/${id}`, { isLobbyEnabled: true })).status).toBe(200);
    expect(t.rosterFrames(hostFrames)).toHaveLength(1);
    expect(t.rosterFrames(peerFrames)).toHaveLength(1);
  });
});

describe('demo calendar conference status frames', () => {
  const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
  const CHRIS = usersFixture.find((u) => u.email === 'chris@rantai.test')!;

  it('adding the conference publishes idle, removing it publishes ended, to organizer and attendees', async () => {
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

    const alex = await login(ALEX.email);
    await login(CHRIS.email);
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
    const alexFrames = listen(ALEX.id);
    const chrisFrames = listen(CHRIS.id);

    const added = await call(alex, 'POST', `/v1/calendar/events/${eventId}/conference`);
    expect(added.status).toBe(200);
    const { conference } = (await added.json()) as { conference: { meetingId: string } };
    for (const frames of [alexFrames, chrisFrames]) {
      expect(frames.filter((f) => f.type === 'meeting.status_changed').map((f) => f.data)).toEqual([
        expect.objectContaining({ meetingId: conference.meetingId, status: 'idle', startedAt: null }),
      ]);
    }

    expect((await call(alex, 'DELETE', `/v1/calendar/events/${eventId}/conference`)).status).toBe(204);
    for (const frames of [alexFrames, chrisFrames]) {
      const got = frames.filter((f) => f.type === 'meeting.status_changed');
      expect(got).toHaveLength(2);
      expect(got[1].data).toMatchObject({ meetingId: conference.meetingId, status: 'ended', endReason: 'host_ended' });
    }
  });

  it('cancelling the whole event while idle publishes ended with event_cancelled, to organizer and attendees', async () => {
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

    const alex = await login(ALEX.email);
    await login(CHRIS.email);
    const created = await call(alex, 'POST', '/v1/calendar/events', {
      title: 'Retrospective',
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
    const alexFrames = listen(ALEX.id);
    const chrisFrames = listen(CHRIS.id);

    expect((await call(alex, 'DELETE', `/v1/calendar/events/${eventId}`)).status).toBe(204);

    for (const frames of [alexFrames, chrisFrames]) {
      const got = frames.filter((f) => f.type === 'meeting.status_changed');
      expect(got).toHaveLength(1);
      expect(got[0].data).toMatchObject({
        meetingId: conference.meetingId,
        status: 'ended',
        startedAt: null,
        endReason: 'event_cancelled',
      });
    }
    // The frame answers what a read answers; only the stored record keeps `host_ended`.
    const detail = (await (await call(alex, 'GET', `/v1/meetings/${conference.meetingId}`)).json()) as {
      status: string;
      endReason: string | null;
    };
    expect(detail).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
    expect(store.meetings.meetings.get(conference.meetingId)?.endReason).toBe('host_ended');
  });
});
