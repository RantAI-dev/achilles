// The exact edges of `seriesEnded` on the demo transport (door 1), asked with the exact
// millisecond: one cancelled occurrence never ends the series, only a bounded series
// finishes, and a moved last occurrence extends the end only while it still holds this
// meeting. Mirrors crates/achilles-meetings/tests/postgres/series_end.rs.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { MEETING_GRACE_MS, seriesEnded } from '../seriesEnded';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JORDAN = usersFixture.find((u) => u.email === 'jordan@rantai.test')!;
const ORG_ID = orgFixture.id;
const DAY_MS = 86_400_000;
/** 09:00 UTC on 2027-01-04: the first occurrence of every series below. */
const FIRST_MS = Date.parse('2027-01-04T09:00:00.000Z');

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

/** The instant `minutes` past 09:00 UTC on the occurrence `index` days after the first. */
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
}

async function setup(): Promise<Setup> {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { browserSession: false });
  return { store, fetch, alex: await login(fetch, ALEX.email) };
}

async function createEvent(
  s: Setup,
  body: Record<string, unknown>,
): Promise<{ id: string }> {
  const res = await call(s.fetch, s.alex, 'POST', '/v1/calendar/events', body);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

/** A daily 09:00 UTC series with the given rule, with its Achilles meeting added. */
async function dailySeries(s: Setup, rrule: string): Promise<{ id: string }> {
  const master = await createEvent(s, {
    title: 'Series ended series',
    attendeeIds: [JORDAN.id],
    ...timed('2027-01-04T09:00:00'),
    rrule,
  });
  const linked = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${master.id}/conference`);
  expect(linked.status).toBe(200);
  return master;
}

async function cancelThis(s: Setup, masterId: string, index: number): Promise<void> {
  const url = `/v1/calendar/events/${masterId}?editScope=this&instanceStart=${encodeURIComponent(keyAt(index))}`;
  expect((await call(s.fetch, s.alex, 'DELETE', url)).status).toBe(204);
}

async function moveThis(s: Setup, masterId: string, index: number, startLocal: string): Promise<void> {
  const res = await call(s.fetch, s.alex, 'PATCH', `/v1/calendar/events/${masterId}`, {
    editScope: 'this',
    instanceStart: keyAt(index),
    startLocal,
  });
  expect(res.status).toBe(200);
}

function ended(s: Setup, masterId: string, atMs: number, orgId?: string): boolean {
  return seriesEnded(s.store.calendar.events, orgId ?? ORG_ID, masterId, atMs);
}

describe('seriesEnded exact edges on the demo transport', () => {
  test('case 1: a cancelled last occurrence ends the series at its last end exactly', async () => {
    const s = await setup();
    const master = await dailySeries(s, 'FREQ=DAILY;COUNT=3');
    await cancelThis(s, master.id, 2);

    // The last occurrence ran 09:00-10:00 UTC on 2027-01-06; it closes 30 days (720h) later.
    const lastEnd = at(2, 60);
    const graceEnd = lastEnd + MEETING_GRACE_MS;
    expect(ended(s, master.id, lastEnd - 1)).toBe(false);
    expect(ended(s, master.id, lastEnd)).toBe(false);
    expect(ended(s, master.id, graceEnd - 1)).toBe(false);
    expect(ended(s, master.id, graceEnd)).toBe(true);
  });

  test('case 2: an unbounded daily series has not ended ten years later', async () => {
    const s = await setup();
    const master = await dailySeries(s, 'FREQ=DAILY');

    expect(ended(s, master.id, Date.parse('2037-01-04T09:00:00.000Z'))).toBe(false);
  });

  test('case 3: a moved last occurrence extends the end only while it holds the meeting', async () => {
    const s = await setup();
    const master = await dailySeries(s, 'FREQ=DAILY;COUNT=3');
    await moveThis(s, master.id, 2, '2027-01-08T12:00:00');

    // The rule's last end is 10:00 UTC on 2027-01-06; the moved occurrence ends
    // 13:00 UTC on 2027-01-08. Grace closes 30 days after whichever end is later.
    const ruleGraceEnd = at(2, 60) + MEETING_GRACE_MS;
    const movedGraceEnd = Date.parse('2027-01-08T13:00:00.000Z') + MEETING_GRACE_MS;
    expect(ended(s, master.id, ruleGraceEnd)).toBe(false);
    expect(ended(s, master.id, movedGraceEnd - 1)).toBe(false);
    expect(ended(s, master.id, movedGraceEnd)).toBe(true);

    const moved = [...s.store.calendar.events.values()].find(
      (e) => e.seriesId === master.id && e.cancelledAt === null,
    )!;
    moved.conference = { provider: 'zoom', url: 'https://zoom.example.test/j/123' };
    expect(ended(s, master.id, ruleGraceEnd - 1)).toBe(false);
    expect(ended(s, master.id, ruleGraceEnd)).toBe(true);

    moved.conference = null;
    expect(ended(s, master.id, ruleGraceEnd - 1)).toBe(false);
    expect(ended(s, master.id, ruleGraceEnd)).toBe(true);
  });

  // The edge is 2027-01-08T00:00:00.000Z: midnight two days after the last occurrence's
  // day (2027-01-06), one day past that day's span end.
  test('case 4: an all-day series ends at 2027-01-08 midnight after its last day', async () => {
    const s = await setup();
    const master = await createEvent(s, {
      title: 'Series ended all-day',
      attendeeIds: [JORDAN.id],
      isAllDay: true,
      startOn: '2027-01-04',
      endOn: '2027-01-04',
      rrule: 'FREQ=DAILY;COUNT=3',
    });
    const linked = await call(s.fetch, s.alex, 'POST', `/v1/calendar/events/${master.id}/conference`);
    expect(linked.status).toBe(200);

    const edge = Date.parse('2027-01-08T00:00:00.000Z');
    const graceEdge = edge + MEETING_GRACE_MS;
    expect(ended(s, master.id, edge - 1)).toBe(false);
    expect(ended(s, master.id, edge)).toBe(false);
    expect(ended(s, master.id, graceEdge - 1)).toBe(false);
    expect(ended(s, master.id, graceEdge)).toBe(true);
  });

  test("case 5: another organization's id finds no row and answers true", async () => {
    const s = await setup();
    const master = await dailySeries(s, 'FREQ=DAILY;COUNT=3');

    expect(ended(s, master.id, at(0, 30))).toBe(false);
    expect(ended(s, master.id, at(0, 30), 'org-another')).toBe(true);
  });
});
