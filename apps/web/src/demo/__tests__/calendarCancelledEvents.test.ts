// Cancelled events on the demo transport (door 1), mirroring the server suite in
// crates/achilles-calendar/tests/postgres/cancelled_events.rs: an inclusive list shows a
// cancelled single, series or occurrence to its organizer and attendees (with who cancelled
// it) until each person removes it, while free/busy, availability, room holds and reminders
// keep ignoring it. A live meeting of a cancelled event runs on (meetingCancelLive.test.ts).
// PATCH and RSVP on a cancelled event stay 409.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { fireDueReminders } from '../calendarReminders';
import calendarFixture from '../fixtures/calendar.json';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!;
const CHRIS = usersFixture.find((u) => u.email === 'chris@rantai.test')!;
const ROOM_ID = calendarFixture.rooms[0].id;
const ORG_ID = orgFixture.id;
const ENGINEERING_TEAM_ID = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

interface EventItem {
  id: string;
  title: string;
  startAt: string;
  startOn: string | null;
  seriesId: string | null;
  recurrenceInstanceStart: string | null;
  cancelledAt: string | null;
  cancelledById: string | null;
  cancelledByDisplayName: string | null;
  attendees: { userId: string; rsvp: string }[];
}

/** Mondays 10:00 Jakarta from 2027-01-04: the occurrence keys of the weekly series used below. */
const K = [
  '2027-01-04T03:00:00.000Z',
  '2027-01-11T03:00:00.000Z',
  '2027-01-18T03:00:00.000Z',
  '2027-01-25T03:00:00.000Z',
];
const JAN = 'fromAt=2027-01-01T00:00:00.000Z&toAt=2027-03-01T00:00:00.000Z';
const MOVED_K2 = '2027-01-18T07:00:00.000Z';
const DAY_MS = 86_400_000;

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
  return { isAllDay: false, startLocal, timeZone: 'Asia/Jakarta', durationMinutes };
}

async function createEvent(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<EventItem> {
  const res = await call(fetch, cookie, 'POST', '/v1/calendar/events', body);
  expect(res.status).toBe(201);
  return (await res.json()) as EventItem;
}

async function listByTitle(fetch: Fetch, cookie: string, title: string, includeCancelled = false): Promise<EventItem[]> {
  const suffix = includeCancelled ? '&includeCancelled=true' : '';
  const res = await call(fetch, cookie, 'GET', `/v1/calendar/events?${JAN}${suffix}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: EventItem[] };
  return body.data.filter((e) => e.title === title);
}

function setup() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  return { store, fetch };
}

describe('cancelled events on the demo transport', () => {
  afterEach(() => {
    setSystemTime();
  });

  test('a cancelled single shows cancelledBy to organizer and attendees until each removes it', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);
    const maya = await login(fetch, MAYA.email);
    const chris = await login(fetch, CHRIS.email);

    const ev = await createEvent(fetch, alex, {
      title: 'Planning cancelled single',
      attendeeIds: [JORDAN.id, MAYA.id],
      ...timed('2027-01-05T10:00:00'),
    });
    // Maya declined; a declined attendee still sees the cancelled event.
    expect((await call(fetch, maya, 'POST', `/v1/calendar/events/${ev.id}/rsvp`, { rsvp: 'declined' })).status).toBe(200);

    // Removal on a live event conflicts for an attendee and is 404 for a stranger.
    const liveRemove = await call(fetch, jordan, 'POST', `/v1/calendar/events/${ev.id}/remove-from-calendar`);
    expect(liveRemove.status).toBe(409);
    expect(((await liveRemove.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${ev.id}/remove-from-calendar`)).status).toBe(404);

    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${ev.id}`)).status).toBe(204);

    // The flag itself is validated like the server's.
    const bad = await call(fetch, alex, 'GET', `/v1/calendar/events?${JAN}&includeCancelled=yes`);
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { error: { code: string; errors: { field: string }[] } };
    expect(badBody.error.code).toBe('invalid_request');
    expect(badBody.error.errors.some((e) => e.field === 'includeCancelled')).toBe(true);

    // Default and explicit-false lists never return it.
    expect(await listByTitle(fetch, alex, 'Planning cancelled single')).toEqual([]);
    const explicit = await call(fetch, alex, 'GET', `/v1/calendar/events?${JAN}&includeCancelled=false`);
    expect(((await explicit.json()) as { data: EventItem[] }).data.filter((e) => e.title === 'Planning cancelled single')).toEqual([]);

    for (const cookie of [alex, jordan, maya]) {
      const items = await listByTitle(fetch, cookie, 'Planning cancelled single', true);
      expect(items).toHaveLength(1);
      expect(items[0].cancelledAt).not.toBeNull();
      expect(items[0].cancelledById).toBe(ALEX.id);
      expect(items[0].cancelledByDisplayName).toBe(ALEX.name);
    }
    expect(await listByTitle(fetch, chris, 'Planning cancelled single', true)).toEqual([]);
    expect((await call(fetch, chris, 'POST', `/v1/calendar/events/${ev.id}/remove-from-calendar`)).status).toBe(404);

    // Removing hides it for that person only, and twice is still 204.
    expect((await call(fetch, jordan, 'POST', `/v1/calendar/events/${ev.id}/remove-from-calendar`)).status).toBe(204);
    expect((await call(fetch, jordan, 'POST', `/v1/calendar/events/${ev.id}/remove-from-calendar`)).status).toBe(204);
    expect(await listByTitle(fetch, jordan, 'Planning cancelled single', true)).toEqual([]);
    expect(await listByTitle(fetch, alex, 'Planning cancelled single', true)).toHaveLength(1);
    expect(await listByTitle(fetch, maya, 'Planning cancelled single', true)).toHaveLength(1);
  });

  test('a cancelled series expands with its moved exception cancelled at the moved time', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);
    const maya = await login(fetch, MAYA.email);

    const master = await createEvent(fetch, alex, {
      title: 'Standup cancelled series',
      attendeeIds: [JORDAN.id, MAYA.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const movedRes = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[2],
      startLocal: '2027-01-18T14:00:00',
    });
    expect(movedRes.status).toBe(200);
    const exception = (await movedRes.json()) as EventItem;
    expect(exception.startAt).toBe(MOVED_K2);

    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);
    expect(await listByTitle(fetch, alex, 'Standup cancelled series')).toEqual([]);

    for (const cookie of [alex, jordan]) {
      const items = await listByTitle(fetch, cookie, 'Standup cancelled series', true);
      expect(items.map((e) => e.startAt).sort()).toEqual([K[0], K[1], MOVED_K2, K[3]].sort());
      for (const item of items) {
        expect(item.cancelledAt).not.toBeNull();
        expect(item.cancelledById).toBe(ALEX.id);
        expect(item.cancelledByDisplayName).toBe(ALEX.name);
      }
      const exItem = items.find((e) => e.id === exception.id)!;
      expect(exItem.seriesId).toBe(master.id);
      expect(exItem.recurrenceInstanceStart).toBe(K[2]);
    }

    // Removing via an expanded occurrence (the master id) hides the whole series for Jordan.
    expect((await call(fetch, jordan, 'POST', `/v1/calendar/events/${master.id}/remove-from-calendar`)).status).toBe(204);
    expect(await listByTitle(fetch, jordan, 'Standup cancelled series', true)).toEqual([]);
    expect(await listByTitle(fetch, alex, 'Standup cancelled series', true)).toHaveLength(4);

    // Removing via the exception id stores the removal on the master, hiding every slot for Maya.
    expect((await call(fetch, maya, 'POST', `/v1/calendar/events/${exception.id}/remove-from-calendar`)).status).toBe(204);
    expect(await listByTitle(fetch, maya, 'Standup cancelled series', true)).toEqual([]);
    expect(await listByTitle(fetch, alex, 'Standup cancelled series', true)).toHaveLength(4);
  });

  test('following at the first occurrence cancels the whole series; following later only cuts the tail', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);

    const master = await createEvent(fetch, alex, {
      title: 'Standup following first',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-12T15:00:00',
    });
    const cancel = `/v1/calendar/events/${master.id}?editScope=following&instanceStart=${encodeURIComponent(K[0])}`;
    expect((await call(fetch, alex, 'DELETE', cancel)).status).toBe(204);
    expect(await listByTitle(fetch, alex, 'Standup following first')).toEqual([]);
    const items = await listByTitle(fetch, jordan, 'Standup following first', true);
    expect(items).toHaveLength(4);
    expect(items.map((e) => e.startAt).sort()).toContain('2027-01-12T08:00:00.000Z');
    expect(items.every((e) => e.cancelledAt !== null && e.cancelledById === ALEX.id)).toBe(true);

    const tail = await createEvent(fetch, alex, {
      title: 'Standup following later',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const cut = `/v1/calendar/events/${tail.id}?editScope=following&instanceStart=${encodeURIComponent(K[2])}`;
    expect((await call(fetch, alex, 'DELETE', cut)).status).toBe(204);
    const kept = await listByTitle(fetch, jordan, 'Standup following later', true);
    expect(kept.map((e) => e.startAt)).toEqual([K[0], K[1]]);
    expect(kept.every((e) => e.cancelledAt === null)).toBe(true);
  });

  test('a non-organizer attendee sees one cancelled occurrence, and removing it hides only that slot', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);

    const master = await createEvent(fetch, alex, {
      title: 'Standup one cancelled occurrence',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const url = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[1])}`;
    expect((await call(fetch, alex, 'DELETE', url)).status).toBe(204);

    for (const cookie of [alex, jordan]) {
      const items = await listByTitle(fetch, cookie, 'Standup one cancelled occurrence', true);
      expect(items).toHaveLength(4);
      expect(items.map((e) => e.startAt).sort()).toEqual([...K].sort());
      const tomb = items.find((e) => e.cancelledAt !== null)!;
      expect(tomb.id).not.toBe(master.id);
      expect(tomb.startAt).toBe(K[1]);
      expect(tomb.seriesId).toBe(master.id);
      expect(tomb.cancelledById).toBe(ALEX.id);
      expect(tomb.attendees.map((a) => a.userId).sort()).toEqual([ALEX.id, JORDAN.id].sort());
      const live = await listByTitle(fetch, cookie, 'Standup one cancelled occurrence');
      expect(live.map((e) => e.startAt)).toEqual([K[0], K[2], K[3]]);
    }

    // RSVP on the cancelled occurrence conflicts.
    const rsvp = await call(fetch, jordan, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted', instanceStart: K[1] });
    expect(rsvp.status).toBe(409);
    expect(((await rsvp.json()) as { error: { code: string } }).error.code).toBe('conflict');

    const tombId = (await listByTitle(fetch, jordan, 'Standup one cancelled occurrence', true)).find((e) => e.cancelledAt !== null)!.id;
    expect((await call(fetch, jordan, 'POST', `/v1/calendar/events/${tombId}/remove-from-calendar`)).status).toBe(204);
    const after = await listByTitle(fetch, jordan, 'Standup one cancelled occurrence', true);
    expect(after.map((e) => e.startAt).sort()).toEqual([K[0], K[2], K[3]]);
    expect(await listByTitle(fetch, alex, 'Standup one cancelled occurrence', true)).toHaveLength(4);
  });

  test('cancelling a moved exception directly records cancelledBy on that row only', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);

    const master = await createEvent(fetch, alex, {
      title: 'Standup moved cancelled',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const movedRes = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      startLocal: '2027-01-11T15:00:00',
    });
    const exception = (await movedRes.json()) as EventItem;
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${exception.id}`)).status).toBe(204);

    const items = await listByTitle(fetch, jordan, 'Standup moved cancelled', true);
    expect(items).toHaveLength(4);
    const cancelled = items.find((e) => e.id === exception.id)!;
    expect(cancelled.startAt).toBe('2027-01-11T08:00:00.000Z');
    expect(cancelled.cancelledById).toBe(ALEX.id);
    const liveMaster = items.find((e) => e.id === master.id)!;
    expect(liveMaster.cancelledAt).toBeNull();
    expect(liveMaster.cancelledById).toBeNull();
    expect(liveMaster.cancelledByDisplayName).toBeNull();
  });

  test('a team member who is neither organizer nor attendee misses the cancelled team event', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);
    const maya = await login(fetch, MAYA.email);

    const ev = await createEvent(fetch, alex, {
      title: 'Team review cancelled',
      layer: 'team',
      teamId: ENGINEERING_TEAM_ID,
      visibility: 'default',
      attendeeIds: [MAYA.id],
      ...timed('2027-01-05T10:00:00'),
    });
    // Jordan is in the team, so he sees the live event through the team branch.
    expect(await listByTitle(fetch, jordan, 'Team review cancelled')).toHaveLength(1);

    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${ev.id}`)).status).toBe(204);
    expect(await listByTitle(fetch, jordan, 'Team review cancelled', true)).toEqual([]);
    expect(await listByTitle(fetch, maya, 'Team review cancelled', true)).toHaveLength(1);
    expect(await listByTitle(fetch, alex, 'Team review cancelled', true)).toHaveLength(1);
    // The single-event read keeps its wider access rule.
    expect((await call(fetch, jordan, 'GET', `/v1/calendar/events/${ev.id}`)).status).toBe(200);
    // A team-only viewer is a stranger to remove-from-calendar.
    expect((await call(fetch, jordan, 'POST', `/v1/calendar/events/${ev.id}/remove-from-calendar`)).status).toBe(404);
  });

  test('a tombstone whose slot the master no longer has is not listed', async () => {
    const { fetch, store } = setup();
    const alex = await login(fetch, ALEX.email);

    const master = await createEvent(fetch, alex, {
      title: 'Standup stale tombstone',
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const url = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[1])}`;
    expect((await call(fetch, alex, 'DELETE', url)).status).toBe(204);
    // Move the tombstone's key off the series grid, as a rule edit that drops the slot would.
    for (const rec of store.calendar.events.values()) {
      if (rec.seriesId === master.id && rec.cancelledAt !== null) {
        rec.recurrenceInstanceStart = '2027-01-11T03:30:00.000Z';
      }
    }
    const items = await listByTitle(fetch, alex, 'Standup stale tombstone', true);
    expect(items.every((e) => e.cancelledAt === null)).toBe(true);
    expect(items.map((e) => e.startAt).sort()).toEqual([...K].sort());
  });

  test('editing the series attendees moves a cancelled occurrence with them', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);
    const maya = await login(fetch, MAYA.email);
    const chris = await login(fetch, CHRIS.email);
    const title = 'Weekly design sync';

    const master = await createEvent(fetch, alex, {
      title,
      attendeeIds: [JORDAN.id, MAYA.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    // Maya declines the series; her row on the cancelled occurrence keeps that answer.
    expect((await call(fetch, maya, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'declined' })).status).toBe(200);
    const cancel = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[1])}`;
    expect((await call(fetch, alex, 'DELETE', cancel)).status).toBe(204);
    const tombId = (await listByTitle(fetch, alex, title, true)).find((e) => e.cancelledAt !== null)!.id;
    expect((await listByTitle(fetch, jordan, title, true)).some((e) => e.id === tombId)).toBe(true);

    // Jordan leaves the series and Chris joins it.
    const patch = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      attendeeIds: [MAYA.id, CHRIS.id],
    });
    expect(patch.status).toBe(200);

    expect((await listByTitle(fetch, jordan, title, true)).some((e) => e.id === tombId)).toBe(false);
    expect((await call(fetch, jordan, 'GET', `/v1/calendar/events/${tombId}`)).status).toBe(404);

    const chrisTomb = (await listByTitle(fetch, chris, title, true)).find((e) => e.id === tombId)!;
    expect(chrisTomb.cancelledAt).not.toBeNull();
    expect(chrisTomb.attendees.map((a) => a.userId).sort()).toEqual([ALEX.id, MAYA.id, CHRIS.id].sort());
    expect(chrisTomb.attendees.find((a) => a.userId === CHRIS.id)!.rsvp).toBe('needs_action');
    expect(chrisTomb.attendees.find((a) => a.userId === MAYA.id)!.rsvp).toBe('declined');
  });

  test('a series edit that keeps the attendees leaves an edited-then-cancelled occurrence alone', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const chris = await login(fetch, CHRIS.email);
    const title = 'Weekly design sync with guests';

    const master = await createEvent(fetch, alex, {
      title,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const guestEdit = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'this',
      instanceStart: K[1],
      attendeeIds: [JORDAN.id, CHRIS.id],
    });
    expect(guestEdit.status).toBe(200);
    const exId = (await listByTitle(fetch, chris, title, false))[0]!.id;
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${exId}`)).status).toBe(204);
    expect((await listByTitle(fetch, chris, title, true)).some((e) => e.id === exId)).toBe(true);

    // Only the description changes, so the server leaves exception attendees as they are.
    const patch = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'all',
      description: 'Bring the Q1 roadmap.',
    });
    expect(patch.status).toBe(200);
    expect((await listByTitle(fetch, chris, title, true)).some((e) => e.id === exId)).toBe(true);
  });

  test('following keeps a moved-on cancelled occurrence with the attendees of the new series', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);
    const chris = await login(fetch, CHRIS.email);
    const title = 'Weekly design sync split';

    const master = await createEvent(fetch, alex, {
      title,
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const cancel = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[2])}`;
    expect((await call(fetch, alex, 'DELETE', cancel)).status).toBe(204);
    const tombId = (await listByTitle(fetch, alex, title, true)).find((e) => e.cancelledAt !== null)!.id;

    // Following from the second occurrence moves the cancelled third one to the new series, which
    // takes the edited attendees: Jordan leaves, Chris joins.
    const patch = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${master.id}`, {
      editScope: 'following',
      instanceStart: K[1],
      attendeeIds: [CHRIS.id],
    });
    expect(patch.status).toBe(200);

    expect((await listByTitle(fetch, jordan, title, true)).some((e) => e.id === tombId)).toBe(false);
    const chrisTomb = (await listByTitle(fetch, chris, title, true)).find((e) => e.id === tombId)!;
    expect(chrisTomb.startAt).toBe(K[2]);
    expect(chrisTomb.cancelledAt).not.toBeNull();
    expect(chrisTomb.attendees.map((a) => a.userId).sort()).toEqual([ALEX.id, CHRIS.id].sort());
  });

  test('PATCH and RSVP on cancelled events still conflict', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);

    const single = await createEvent(fetch, alex, {
      title: 'Planning patch cancelled',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-05T10:00:00'),
    });
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${single.id}`)).status).toBe(204);
    const patched = await call(fetch, alex, 'PATCH', `/v1/calendar/events/${single.id}`, { title: 'New title' });
    expect(patched.status).toBe(409);
    expect(((await patched.json()) as { error: { code: string } }).error.code).toBe('conflict');
    const rsvp = await call(fetch, jordan, 'POST', `/v1/calendar/events/${single.id}/rsvp`, { rsvp: 'accepted' });
    expect(rsvp.status).toBe(409);
    expect(((await rsvp.json()) as { error: { code: string } }).error.code).toBe('conflict');

    const master = await createEvent(fetch, alex, {
      title: 'Standup rsvp cancelled',
      attendeeIds: [JORDAN.id],
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);
    const seriesRsvp = await call(fetch, jordan, 'POST', `/v1/calendar/events/${master.id}/rsvp`, { rsvp: 'accepted', instanceStart: K[0] });
    expect(seriesRsvp.status).toBe(409);
    expect(((await seriesRsvp.json()) as { error: { code: string } }).error.code).toBe('conflict');
  });

  test('cancelled all-day single and series show at their slotted dates', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const jordan = await login(fetch, JORDAN.email);

    const single = await createEvent(fetch, alex, {
      title: 'Retreat day cancelled',
      attendeeIds: [JORDAN.id],
      isAllDay: true,
      startOn: '2027-01-05',
      endOn: '2027-01-05',
    });
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${single.id}`)).status).toBe(204);
    const singleItems = await listByTitle(fetch, jordan, 'Retreat day cancelled', true);
    expect(singleItems).toHaveLength(1);
    expect(singleItems[0].startOn).toBe('2027-01-05');
    expect(singleItems[0].cancelledById).toBe(ALEX.id);

    const master = await createEvent(fetch, alex, {
      title: 'Focus day cancelled',
      attendeeIds: [JORDAN.id],
      isAllDay: true,
      startOn: '2027-01-04',
      endOn: '2027-01-04',
      rrule: 'FREQ=WEEKLY;COUNT=3',
    });
    const url = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=2027-01-11T00:00:00.000Z`;
    expect((await call(fetch, alex, 'DELETE', url)).status).toBe(204);
    const items = await listByTitle(fetch, jordan, 'Focus day cancelled', true);
    expect(items.map((e) => e.startOn).sort()).toEqual(['2027-01-04', '2027-01-11', '2027-01-18']);
    const cancelled = items.filter((e) => e.cancelledAt !== null);
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].startOn).toBe('2027-01-11');
    expect(cancelled[0].cancelledById).toBe(ALEX.id);
  });

  test('free/busy ignores a cancelled single, series and occurrence', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const busy = async (starts: string[]): Promise<string[]> => {
      const res = await call(fetch, alex, 'POST', '/v1/calendar/free-busy', {
        userIds: [ALEX.id],
        fromAt: '2027-01-01T00:00:00.000Z',
        toAt: '2027-03-01T00:00:00.000Z',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { busy: { startAt: string }[] }[] };
      return body.data[0].busy.map((b) => b.startAt).filter((s) => starts.includes(s));
    };

    const single = await createEvent(fetch, alex, { title: 'Busy single', ...timed('2027-01-05T10:00:00') });
    expect(await busy([single.startAt])).toEqual([single.startAt]);
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${single.id}`)).status).toBe(204);
    expect(await busy([single.startAt])).toEqual([]);

    const master = await createEvent(fetch, alex, {
      title: 'Busy series',
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    expect(await busy(K)).toEqual(K);
    const url = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[1])}`;
    expect((await call(fetch, alex, 'DELETE', url)).status).toBe(204);
    expect(await busy(K)).toEqual([K[0], K[2], K[3]]);
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);
    expect(await busy(K)).toEqual([]);
  });

  test('user availability ignores a cancelled single, series and occurrence at now', async () => {
    // A Wednesday: the demo's own weekly Monday meeting would keep this person busy.
    setSystemTime(new Date('2038-01-06T12:00:00.000Z'));
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const status = async (): Promise<string> => {
      const res = await call(fetch, alex, 'GET', `/v1/calendar/availability/${ALEX.id}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { status: string }).status;
    };
    const startLocal = new Date(Date.now() - 30 * 60_000).toISOString().slice(0, 19);
    const body = { startLocal, timeZone: 'UTC', durationMinutes: 120 };

    const single = await createEvent(fetch, alex, { title: 'Now single cancelled', ...body });
    expect(await status()).toBe('busy');
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${single.id}`)).status).toBe(204);
    expect(await status()).toBe('available');

    const master = await createEvent(fetch, alex, { title: 'Now series cancelled', ...body, rrule: 'FREQ=DAILY;COUNT=3' });
    expect(await status()).toBe('busy');
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);
    expect(await status()).toBe('available');

    const occMaster = await createEvent(fetch, alex, { title: 'Now occurrence cancelled', ...body, rrule: 'FREQ=DAILY;COUNT=3' });
    expect(await status()).toBe('busy');
    const url = `/v1/calendar/events/${occMaster.id}?editScope=this&instanceStart=${encodeURIComponent(occMaster.startAt)}`;
    expect((await call(fetch, alex, 'DELETE', url)).status).toBe(204);
    expect(await status()).toBe('available');
  });

  test('rooms ignore a cancelled single, series and occurrence, and the timeline frees their slots', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, ALEX.email);
    const isFree = async (startLocal: string): Promise<boolean> => {
      const res = await call(fetch, alex, 'POST', '/v1/calendar/rooms/availability', {
        roomId: ROOM_ID,
        startLocal,
        timeZone: 'Asia/Jakarta',
        durationMinutes: 60,
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { isAvailable: boolean }).isAvailable;
    };

    const single = await createEvent(fetch, alex, { title: 'Room single cancelled', roomId: ROOM_ID, ...timed('2027-01-05T10:00:00') });
    expect(await isFree('2027-01-05T10:00:00')).toBe(false);
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${single.id}`)).status).toBe(204);
    expect(await isFree('2027-01-05T10:00:00')).toBe(true);

    const master = await createEvent(fetch, alex, {
      title: 'Room series cancelled',
      roomId: ROOM_ID,
      ...timed('2027-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    expect(await isFree('2027-01-11T10:00:00')).toBe(false);
    const url = `/v1/calendar/events/${master.id}?editScope=this&instanceStart=${encodeURIComponent(K[1])}`;
    expect((await call(fetch, alex, 'DELETE', url)).status).toBe(204);
    expect(await isFree('2027-01-11T10:00:00')).toBe(true);
    expect(await isFree('2027-01-04T10:00:00')).toBe(false);
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);
    expect(await isFree('2027-01-04T10:00:00')).toBe(true);

    const timeline = await call(fetch, alex, 'GET', `/v1/calendar/rooms/timeline?${JAN}&roomId=${ROOM_ID}`);
    expect(timeline.status).toBe(200);
    const starts = ((await timeline.json()) as { data: { startAt: string }[] }).data.map((b) => b.startAt);
    expect(starts.filter((s) => [...K, single.startAt].includes(s))).toEqual([]);
    // A fresh booking can take the freed slot.
    const again = await call(fetch, alex, 'POST', '/v1/calendar/events', {
      title: 'Room rebooked',
      roomId: ROOM_ID,
      ...timed('2027-01-04T10:00:00', 30),
    });
    expect(again.status).toBe(201);
  });

  test('no reminder fires for a cancelled single, series or occurrence; the next live occurrence still does', async () => {
    const { fetch, store } = setup();
    const alex = await login(fetch, ALEX.email);
    const startMs = Date.now() + 30 * 60_000;
    const startLocal = new Date(startMs - (startMs % 60_000)).toISOString().slice(0, 19);
    const due = startMs - 10 * 60_000;

    const single = await createEvent(fetch, alex, {
      title: 'Reminder single cancelled',
      startLocal,
      timeZone: 'UTC',
      durationMinutes: 60,
      reminderMinutes: 10,
    });
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${single.id}`)).status).toBe(204);

    const master = await createEvent(fetch, alex, {
      title: 'Reminder series cancelled',
      startLocal,
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: 'FREQ=DAILY;COUNT=3',
      reminderMinutes: 10,
    });
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);

    const occMaster = await createEvent(fetch, alex, {
      title: 'Reminder occurrence cancelled',
      startLocal,
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: 'FREQ=DAILY;COUNT=3',
      reminderMinutes: 10,
    });
    const url = `/v1/calendar/events/${occMaster.id}?editScope=this&instanceStart=${encodeURIComponent(occMaster.startAt)}`;
    expect((await call(fetch, alex, 'DELETE', url)).status).toBe(204);

    expect(fireDueReminders(store, ORG_ID, due + 1000)).toBe(0);
    expect(store.calendar.deliveredReminders.has(`${single.id}|single`)).toBe(false);
    expect(store.calendar.deliveredReminders.has(`${master.id}|${master.startAt}`)).toBe(false);

    const nextKey = new Date(Date.parse(occMaster.startAt) + DAY_MS).toISOString();
    expect(fireDueReminders(store, ORG_ID, due + DAY_MS + 1000)).toBe(1);
    expect(store.calendar.deliveredReminders.has(`${occMaster.id}|${nextKey}`)).toBe(true);
    expect(store.calendar.deliveredReminders.has(`${single.id}|single`)).toBe(false);
  });

  test('a cancelled single or series lets its live meeting run on, then ends with it', async () => {
    const { fetch, store } = setup();
    const alex = await login(fetch, ALEX.email);

    const attachAndJoin = async (eventId: string): Promise<string> => {
      const res = await call(fetch, alex, 'POST', `/v1/calendar/events/${eventId}/conference`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { conference: { meetingId: string } };
      return body.conference.meetingId;
    };
    const joinStatus = async (meetingId: string): Promise<Response> => call(fetch, alex, 'POST', `/v1/meetings/${meetingId}/join`);
    const endAndRefuse = async (meetingId: string) => {
      expect((await call(fetch, alex, 'POST', `/v1/meetings/${meetingId}/end`)).status).toBe(200);
      expect(store.meetings.meetings.get(meetingId)?.status).toBe('ended');
      const refused = await joinStatus(meetingId);
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('meeting_ended');
    };

    const single = await createEvent(fetch, alex, { title: 'Meeting single cancelled', ...timed('2038-01-05T10:00:00') });
    const singleMeeting = await attachAndJoin(single.id);
    expect((await joinStatus(singleMeeting)).status).toBe(200);
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${single.id}`)).status).toBe(204);
    // The cancel lands while the meeting is live: it runs on and still takes joins.
    expect(store.meetings.meetings.get(singleMeeting)?.status).toBe('live');
    expect((await joinStatus(singleMeeting)).status).toBe(200);
    await endAndRefuse(singleMeeting);

    const master = await createEvent(fetch, alex, {
      title: 'Meeting series cancelled',
      ...timed('2038-01-04T10:00:00'),
      rrule: 'FREQ=WEEKLY;COUNT=4',
    });
    const seriesMeeting = await attachAndJoin(master.id);
    expect((await joinStatus(seriesMeeting)).status).toBe(200);
    expect((await call(fetch, alex, 'DELETE', `/v1/calendar/events/${master.id}?editScope=all`)).status).toBe(204);
    expect(store.meetings.meetings.get(seriesMeeting)?.status).toBe('live');
    expect((await joinStatus(seriesMeeting)).status).toBe(200);
    await endAndRefuse(seriesMeeting);
  });
});


