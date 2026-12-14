// Cancelling a whole event or series while its meeting runs, on the demo transport (door 1):
// behaviours 1 to 7 of the plan in scratchpad/plan-live.md, as the server answers them. A live
// meeting of a cancelled event runs on untouched apart from the cancel mark, and every way it
// leaves `live` then ends it for good; one cancelled occurrence refuses nobody.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { MEETING_GRACE_MS } from '../seriesEnded';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const TAYLOR = usersFixture.find((u) => u.email === 'taylor@northstar.test')!;
const ORG_ID = orgFixture.id;
const DAY_MS = 86_400_000;
/** 09:00 UTC on 2038-01-04: the first occurrence of every series below. */
const FIRST_MS = Date.parse('2038-01-04T09:00:00.000Z');

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  return line!.split(';')[0];
}

async function call(fetch: Fetch, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function timed(startLocal: string, durationMinutes = 60): Record<string, unknown> {
  return { isAllDay: false, startLocal, timeZone: 'UTC', durationMinutes };
}

/** The fake clock reading for `minutes` past 09:00 UTC on the occurrence `index` days after the first. */
function at(index: number, minutes: number): number {
  return FIRST_MS + index * DAY_MS + minutes * 60_000;
}

function keyAt(index: number): string {
  return new Date(at(index, 0)).toISOString();
}

interface Setup {
  store: DemoStore;
  fetch: Fetch;
  alex: string;
  jordan: string;
  taylor: string;
  setNow(ms: number): void;
}

async function setup(): Promise<Setup> {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  let nowMs = at(0, 30);
  // The join and cancel handlers read the clock through the meetings store.
  store.meetings.nowMs = () => nowMs;
  return {
    store,
    fetch,
    alex: await login(fetch, ALEX.email),
    jordan: await login(fetch, JORDAN.email),
    taylor: await login(fetch, TAYLOR.email),
    setNow(ms: number) {
      nowMs = ms;
    },
  };
}

async function createEvent(s: Setup, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', body);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

async function attachMeeting(s: Setup, eventId: string): Promise<string> {
  const res = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${eventId}/conference`);
  expect(res.status).toBe(200);
  const { conference } = (await res.json()) as { conference: { meetingId: string } };
  return conference.meetingId;
}

/** A daily 09:00 UTC series of `count` one-hour occurrences, with its meeting added. */
async function dailySeries(s: Setup, count: number): Promise<{ masterId: string; meetingId: string }> {
  const master = await createEvent(s, {
    title: 'Cancel live series',
    attendeeIds: [JORDAN.id],
    ...timed('2038-01-04T09:00:00'),
    rrule: `FREQ=DAILY;COUNT=${count}`,
  });
  return { masterId: master.id, meetingId: await attachMeeting(s, master.id) };
}

function meetingOf(s: Setup, meetingId: string) {
  const meeting = s.store.meetings.meetings.get(meetingId)!;
  expect(meeting).toBeDefined();
  return meeting;
}

async function expectJoin(s: Setup, cookie: string, meetingId: string, status: number, code?: string): Promise<void> {
  const res = await call(s.fetch, cookie, 'POST', `/v1/meetings/${meetingId}/join`);
  expect(res.status).toBe(status);
  if (code !== undefined) {
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
  }
}

function resetIdle(s: Setup, meetingId: string): void {
  const meeting = meetingOf(s, meetingId);
  meeting.status = 'idle';
  meeting.startedAtMs = null;
  meeting.emptySinceMs = null;
}

/** Puts the guest on the meeting roster, admitted, as an invite would. */
function addGuestToRoster(s: Setup, meetingId: string): void {
  meetingOf(s, meetingId).participants.push({
    id: crypto.randomUUID(),
    orgId: ORG_ID,
    userId: TAYLOR.id,
    role: 'participant',
    admissionState: 'admitted',
    livekitSid: null,
    connectedAtMs: null,
    sessions: new Map(),
  });
}

async function deleteEvent(s: Setup, path: string): Promise<void> {
  expect((await call(s.fetch, s.alex, 'DELETE', path)).status).toBe(204);
}

interface MeetingView {
  id: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  endReason: string | null;
}

/** The meeting as the API reads it back, stored `host_ended` and all. */
async function readMeeting(s: Setup, cookie: string, meetingId: string): Promise<MeetingView> {
  const res = await call(s.fetch, cookie, 'GET', `/v1/meetings/${meetingId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as MeetingView;
}

async function listMeeting(s: Setup, cookie: string, meetingId: string): Promise<MeetingView> {
  const res = await call(s.fetch, cookie, 'GET', '/v1/meetings?limit=100');
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: MeetingView[] };
  const found = body.data.find((m) => m.id === meetingId);
  expect(found).toBeDefined();
  return found!;
}

/** Every `meeting.status_changed` payload `userId` receives from now on. */
function listenStatus(s: Setup, userId: string): Record<string, unknown>[] {
  const received: Record<string, unknown>[] = [];
  s.store.eventBus.subscribeUser(ORG_ID, userId, (frame) => {
    if (frame.type === 'event' && frame.event.type === 'meeting.status_changed') {
      received.push(frame.event.data as Record<string, unknown>);
    }
  });
  return received;
}

describe('a cancelled occurrence and a cancelled series on the demo transport', () => {
  test('behaviour 1: host, attendee and guest join an idle meeting in a cancelled occurrence', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 5);
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(1))}`);
    addGuestToRoster(s, meetingId);

    s.setNow(at(1, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    expect(meetingOf(s, meetingId).status).toBe('live');
    resetIdle(s, meetingId);
    await expectJoin(s, s.jordan, meetingId, 200);
    resetIdle(s, meetingId);
    await expectJoin(s, s.taylor, meetingId, 200);
    expect(meetingOf(s, meetingId).status).toBe('live');
  });

  test('behaviour 2: the calendar still lists the cancelled occurrence as cancelled', async () => {
    const s = await setup();
    const { masterId } = await dailySeries(s, 3);
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(1))}`);

    const window = 'fromAt=2038-01-01T00:00:00.000Z&toAt=2038-01-10T00:00:00.000Z';
    const listed = async (suffix: string) => {
      const res = await call(s.fetch, s.alex, 'GET', `/v1/calendar/events?${window}${suffix}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: { startAt: string; cancelledAt: string | null }[] }).data;
    };
    const withCancelled = await listed('&includeCancelled=true');
    const tombstone = withCancelled.find((e) => e.cancelledAt !== null);
    expect(tombstone?.startAt).toBe(keyAt(1));
    expect((await listed('')).some((e) => e.cancelledAt !== null)).toBe(false);
  });

  test('behaviour 3: cancelling the whole series while live marks it and leaves the session running', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    addGuestToRoster(s, meetingId);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    s.store.meetings.markConnected(meetingId, ALEX.id, true);
    const before = meetingOf(s, meetingId);
    const { reapEpoch, livekitRoomName } = before;
    const hostConnectedAt = before.participants.find((p) => p.role === 'host')!.connectedAtMs;
    expect(hostConnectedAt).not.toBeNull();

    s.setNow(at(0, 40));
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=all`);

    const after = meetingOf(s, meetingId);
    expect(after.status).toBe('live');
    expect(after.cancelledAtMs).toBe(at(0, 40));
    expect(after.reapEpoch).toBe(reapEpoch);
    expect(after.livekitRoomName).toBe(livekitRoomName);
    expect(after.participants.find((p) => p.role === 'host')!.connectedAtMs).toBe(hostConnectedAt);
    // A meeting live at the cancel shows no end reason while it runs.
    expect(await readMeeting(s, s.jordan, meetingId)).toMatchObject({ status: 'live', endReason: null });

    // The roster still joins, guest included, and the lock still works.
    await expectJoin(s, s.jordan, meetingId, 200);
    await expectJoin(s, s.taylor, meetingId, 200);
    const locked = await call(s.fetch, s.alex, 'PATCH', `/v1/meetings/${meetingId}`, { isLocked: true });
    expect(locked.status).toBe(200);
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_locked');
  });

  test('behaviour 4: host end after a whole cancel ends the meeting for good', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    s.store.meetings.markConnected(meetingId, ALEX.id, true);
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=all`);

    expect((await call(s.fetch, s.alex, 'POST', `/v1/meetings/${meetingId}/end`)).status).toBe(200);
    const ended = meetingOf(s, meetingId);
    expect(ended.status).toBe('ended');
    expect(ended.endReason).toBe('host_ended');
    expect(ended.endedAt).not.toBeNull();
    // It was live at the cancel, so the read keeps its own reason, not `event_cancelled`.
    expect(await readMeeting(s, s.jordan, meetingId)).toMatchObject({ status: 'ended', endReason: 'host_ended' });
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('behaviour 4: the empty reaper after a whole cancel ends the meeting with reason empty', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=all`);
    meetingOf(s, meetingId).emptySinceMs = Date.now() - 120_000;

    s.store.meetings.advanceReap(ORG_ID, 0);
    const ended = meetingOf(s, meetingId);
    expect(ended.status).toBe('ended');
    expect(ended.endReason).toBe('empty');
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('behaviour 4: everyone leaving after a whole cancel ends the meeting through the reaper', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    s.store.meetings.markConnected(meetingId, ALEX.id, true);
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=all`);
    // The room finishing or the last participant leaving only starts the empty timer.
    s.store.meetings.markConnected(meetingId, ALEX.id, false);
    expect(meetingOf(s, meetingId).status).toBe('live');

    s.store.meetings.advanceReap(ORG_ID, 61);
    const ended = meetingOf(s, meetingId);
    expect(ended.status).toBe('ended');
    expect(ended.endReason).toBe('empty');
  });

  test('behaviour 4: the 12 hour limit after a whole cancel ends the meeting with reason max_duration', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=all`);
    meetingOf(s, meetingId).startedAtMs = Date.now() - 13 * 3_600_000;

    s.store.meetings.advanceReap(ORG_ID, 0);
    const ended = meetingOf(s, meetingId);
    expect(ended.status).toBe('ended');
    expect(ended.endReason).toBe('max_duration');
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('behaviour 5: cancelling the whole series while idle ends the meeting at once', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    const jordanFrames = listenStatus(s, JORDAN.id);
    await deleteEvent(s, `/v1/calendar/events/${masterId}?editScope=all`);

    const ended = meetingOf(s, meetingId);
    expect(ended.status).toBe('ended');
    expect(ended.cancelledAtMs).not.toBeNull();
    // The stored record keeps `host_ended`; nobody ended this meeting.
    expect(ended.endReason).toBe('host_ended');
    expect(ended.startedAtMs).toBeNull();
    // Reads and the frame answer `event_cancelled`, for host and attendee alike.
    expect(await readMeeting(s, s.alex, meetingId)).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
    expect(await readMeeting(s, s.jordan, meetingId)).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
    expect(await listMeeting(s, s.jordan, meetingId)).toMatchObject({ status: 'ended', endReason: 'event_cancelled' });
    expect(jordanFrames).toEqual([
      expect.objectContaining({ meetingId, status: 'ended', startedAt: null, endReason: 'event_cancelled' }),
    ]);
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('behaviour 5: cancelling a single event, and following at the first occurrence, end an idle meeting', async () => {
    const s = await setup();
    const single = await createEvent(s, {
      title: 'Cancel live single',
      attendeeIds: [JORDAN.id],
      ...timed('2038-01-04T09:00:00'),
    });
    const singleMeeting = await attachMeeting(s, single.id);
    await deleteEvent(s, `/v1/calendar/events/${single.id}`);
    expect(meetingOf(s, singleMeeting).status).toBe('ended');
    expect(meetingOf(s, singleMeeting).cancelledAtMs).not.toBeNull();
    await expectJoin(s, s.jordan, singleMeeting, 409, 'meeting_ended');

    const { masterId, meetingId } = await dailySeries(s, 3);
    await deleteEvent(
      s,
      `/v1/calendar/events/${masterId}?editScope=following&instanceStart=${encodeURIComponent(keyAt(0))}`,
    );
    expect(meetingOf(s, meetingId).status).toBe('ended');
    expect(meetingOf(s, meetingId).cancelledAtMs).not.toBeNull();
  });

  test('behaviour 3: a following cut at the first occurrence while live marks it and runs on', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    const room = meetingOf(s, meetingId).livekitRoomName;

    await deleteEvent(
      s,
      `/v1/calendar/events/${masterId}?editScope=following&instanceStart=${encodeURIComponent(keyAt(0))}`,
    );

    const after = meetingOf(s, meetingId);
    expect(after.status).toBe('live');
    expect(after.cancelledAtMs).toBe(at(0, 30));
    expect(after.livekitRoomName).toBe(room);
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('behaviour 6: a repeated whole cancel changes nothing while live or after the end', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);
    s.store.meetings.markConnected(meetingId, ALEX.id, true);
    const all = `/v1/calendar/events/${masterId}?editScope=all`;
    await deleteEvent(s, all);
    const marked = meetingOf(s, meetingId);
    const snapshot = {
      status: marked.status,
      cancelledAtMs: marked.cancelledAtMs,
      reapEpoch: marked.reapEpoch,
      updatedAt: marked.updatedAt,
    };

    s.setNow(at(0, 50));
    await deleteEvent(s, all);
    const repeated = meetingOf(s, meetingId);
    expect(repeated.status).toBe(snapshot.status);
    expect(repeated.cancelledAtMs).toBe(snapshot.cancelledAtMs);
    expect(repeated.reapEpoch).toBe(snapshot.reapEpoch);
    expect(repeated.updatedAt).toBe(snapshot.updatedAt);

    expect((await call(s.fetch, s.alex, 'POST', `/v1/meetings/${meetingId}/end`)).status).toBe(200);
    const endedAt = meetingOf(s, meetingId).endedAt;
    await deleteEvent(s, all);
    expect(meetingOf(s, meetingId).status).toBe('ended');
    expect(meetingOf(s, meetingId).endedAt).toBe(endedAt);
  });

  test('behaviour 7: removing the conference while live ends the meeting at once', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);

    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}/conference`)).status).toBe(204);
    expect(meetingOf(s, meetingId).status).toBe('ended');
    expect(meetingOf(s, meetingId).cancelledAtMs).toBeNull();
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('behaviour 7: removing the conference while idle reads host_ended, not event_cancelled', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    const jordanFrames = listenStatus(s, JORDAN.id);

    expect((await call(s.fetch, s.alex, 'DELETE', `/v1/calendar/events/${masterId}/conference`)).status).toBe(204);
    const ended = meetingOf(s, meetingId);
    expect(ended.status).toBe('ended');
    expect(ended.cancelledAtMs).toBeNull();
    expect(ended.endReason).toBe('host_ended');
    expect(await readMeeting(s, s.jordan, meetingId)).toMatchObject({ status: 'ended', endReason: 'host_ended' });
    expect(jordanFrames).toEqual([
      expect.objectContaining({ meetingId, status: 'ended', startedAt: null, endReason: 'host_ended' }),
    ]);
  });

  test('behaviour 7: a patch that drops the link while live ends the meeting at once', async () => {
    const s = await setup();
    const single = await createEvent(s, {
      title: 'Drop link single',
      attendeeIds: [JORDAN.id],
      ...timed('2038-01-04T09:00:00'),
    });
    const meetingId = await attachMeeting(s, single.id);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);

    const patched = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${single.id}`, { conference: null });
    expect(patched.status).toBe(200);
    expect(meetingOf(s, meetingId).status).toBe('ended');
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('behaviour 7: a patch that turns the event out-of-office while live ends the meeting at once', async () => {
    const s = await setup();
    const single = await createEvent(s, {
      title: 'Ooo single',
      attendeeIds: [JORDAN.id],
      ...timed('2038-01-04T09:00:00'),
    });
    const meetingId = await attachMeeting(s, single.id);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);

    const patched = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${single.id}`, { kind: 'ooo' });
    expect(patched.status).toBe(200);
    expect(meetingOf(s, meetingId).status).toBe('ended');
  });

  test('an uncancelled series returns to idle after a host end and joins at the next occurrence', async () => {
    const s = await setup();
    const { meetingId } = await dailySeries(s, 3);
    s.setNow(at(0, 30));
    await expectJoin(s, s.alex, meetingId, 200);

    expect((await call(s.fetch, s.alex, 'POST', `/v1/meetings/${meetingId}/end`)).status).toBe(200);
    const idle = meetingOf(s, meetingId);
    expect(idle.status).toBe('idle');
    expect(idle.cancelledAtMs).toBeNull();

    s.setNow(at(1, 5));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('a live meeting is never refused for calendar reasons', async () => {
    const s = await setup();
    const { masterId, meetingId } = await dailySeries(s, 3);
    const meeting = meetingOf(s, meetingId);
    meeting.status = 'live';
    meeting.startedAtMs = at(0, 10);
    meeting.emptySinceMs = at(0, 10);
    // The master is cancelled on the record and the series is past its last end.
    s.store.calendar.events.get(masterId)!.cancelledAt = new Date(at(0, 0)).toISOString();

    s.setNow(at(3, 30));
    await expectJoin(s, s.jordan, meetingId, 200);
  });

  test('an idle meeting is open inside 30 days and refused once expired or its event row is gone', async () => {
    const s = await setup();
    const finished = await dailySeries(s, 2);
    const graceEnd = at(1, 60) + MEETING_GRACE_MS;
    s.setNow(at(2, 30));
    await expectJoin(s, s.jordan, finished.meetingId, 200);
    resetIdle(s, finished.meetingId);
    s.setNow(graceEnd - 1);
    await expectJoin(s, s.jordan, finished.meetingId, 200);
    resetIdle(s, finished.meetingId);
    s.setNow(graceEnd);
    await expectJoin(s, s.jordan, finished.meetingId, 409, 'meeting_ended');

    const s2 = await setup();
    const gone = await dailySeries(s2, 3);
    s2.store.calendar.events.delete(gone.masterId);
    s2.setNow(at(0, 30));
    await expectJoin(s2, s2.jordan, gone.meetingId, 409, 'meeting_ended');
  });

  test('the series answer on an expired series outranks the lock while grace still checks the lock', async () => {
    const s = await setup();
    const { meetingId } = await dailySeries(s, 3);
    meetingOf(s, meetingId).isLocked = true;
    const graceEnd = at(2, 60) + MEETING_GRACE_MS;
    s.setNow(at(3, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_locked');
    s.setNow(graceEnd);
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
  });

  test('the series answer on an expired series outranks the lobby and moves nobody while grace reaches the lobby', async () => {
    const s = await setup();
    const { meetingId } = await dailySeries(s, 3);
    const meeting = meetingOf(s, meetingId);
    meeting.isLobbyEnabled = true;
    meeting.participants.find((p) => p.userId === JORDAN.id)!.admissionState = 'pending';
    const graceEnd = at(2, 60) + MEETING_GRACE_MS;
    s.setNow(graceEnd);
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_ended');
    expect(meeting.participants.find((p) => p.userId === JORDAN.id)!.admissionState).toBe('pending');

    s.setNow(at(3, 30));
    await expectJoin(s, s.jordan, meetingId, 409, 'meeting_not_admitted');
    expect(meeting.participants.find((p) => p.userId === JORDAN.id)!.admissionState).toBe('waiting');
  });
});
