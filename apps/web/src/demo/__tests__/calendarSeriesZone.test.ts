// A viewer in another zone editing a series: the form works in the viewer's zone, but an
// "all", "following", "this" or single save must never rewrite the series' own zone. These
// drive the form's own pure functions and send the result through the demo transport, then
// read every occurrence instant back. The Jakarta series crosses the March US clock change,
// where a rewritten zone moves later occurrences by an hour.
import { describe, expect, test } from 'bun:test';
import calendarFixture from '../fixtures/calendar.json';
import usersFixture from '../fixtures/users.json';
import type { EventResponse } from '../../api/clients/calendar';
import { buildStartLocal, mapEventResponseToView } from '../../modules/calendar/calendarMappers';
import { buildEventRequestPayload } from '../../modules/calendar/useEventFormChecks';
import { applyStoredZoneToBody, seriesStartOfView, startTouchedByForm } from '../../modules/calendar/seriesStartShift';
import { masterSeriesStart, scopedPatchRequest, validateScopedRule } from '../../modules/calendar/scopedPatch';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const JAKARTA = 'Asia/Jakarta';
const LA = 'America/Los_Angeles';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;
type Row = EventResponse & { seriesId: string | null; recurrenceInstanceStart: string | null };

async function owner(): Promise<{ fetch: Fetch; cookie: string }> {
  const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ALEX.email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  return { fetch, cookie: line!.split(';')[0] };
}

type W = Awaited<ReturnType<typeof owner>>;

async function call(w: W, method: string, path: string, body?: unknown): Promise<Response> {
  return w.fetch(path, {
    method,
    headers: { cookie: w.cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function create(w: W, body: Record<string, unknown>): Promise<EventResponse> {
  const res = await call(w, 'POST', '/v1/calendar/events', { title: 'Weekly sync', ...body });
  expect(res.status).toBe(201);
  return (await res.json()) as EventResponse;
}

async function getEvent(w: W, id: string): Promise<EventResponse> {
  const res = await call(w, 'GET', `/v1/calendar/events/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as EventResponse;
}

/** Every occurrence row of one series across 2027, read in 85-day windows (the list caps at 93). */
async function listSeries(w: W, seriesId: string): Promise<Row[]> {
  const out = new Map<string, Row>();
  const start = Date.parse('2026-12-20T00:00:00.000Z');
  for (let from = start; from < Date.parse('2028-01-01T00:00:00.000Z'); from += 85 * 86_400_000) {
    const to = Math.min(from + 85 * 86_400_000, Date.parse('2028-01-01T00:00:00.000Z'));
    const res = await call(w, 'GET', `/v1/calendar/events?fromAt=${new Date(from).toISOString()}&toAt=${new Date(to).toISOString()}`);
    const body = (await res.json()) as { data: Row[] };
    for (const r of body.data ?? []) if (r.seriesId === seriesId) out.set(`${r.id}|${r.startAt}`, r);
  }
  return [...out.values()].sort((a, b) => a.startAt.localeCompare(b.startAt));
}

interface Edit {
  startHourDelta?: number;
  dateDelta?: number;
  title?: string;
}

/** Builds the form body for one opened row in `viewerTz`, scopes it, and sends the PATCH. */
async function saveScoped(w: W, masterId: string, row: Row, viewerTz: string, edit: Edit, scope: 'all' | 'following', storedRule?: string | null) {
  const master = await getEvent(w, masterId);
  const view = mapEventResponseToView(row, viewerTz);
  const eventDate = new Date(Date.parse(`${view.date}T00:00:00.000Z`) + (edit.dateDelta ?? 0) * 86_400_000).toISOString().slice(0, 10);
  const startHour = view.startHour + (edit.startHourDelta ?? 0);
  const startLocal = buildStartLocal(eventDate, startHour);
  const durationMinutes = view.durationMinutes ?? 60;
  const startTouched = startTouchedByForm({
    editingEvent: view,
    isAllDay: false,
    eventDate,
    endDate: eventDate,
    startLocal,
    durationMinutes,
  });
  const body = buildEventRequestPayload({
    title: edit.title ?? view.title,
    location: '',
    layer: view.layer,
    attendeeIds: view.attendees.filter((a) => a.userId !== view.organizerId).map((a) => a.userId),
    teamId: null,
    roomId: null,
    isAllDay: false,
    eventDate,
    endDate: eventDate,
    startLocal,
    ianaTimeZone: viewerTz,
    durationMinutes,
  });
  const occurrenceStart = seriesStartOfView(view)!;
  const problem = validateScopedRule({
    scope,
    rule: master.rrule,
    ruleChanged: false,
    startTouched,
    formStart: { kind: 'timed', startLocal, timeZone: viewerTz, durationMinutes },
    occurrenceStart,
    masterStart: masterSeriesStart(master),
    hasRoom: false,
    storedRule,
    movedInstance: view.seriesId && view.id !== view.seriesId ? view.recurrenceInstanceStart : null,
  });
  const req = scopedPatchRequest({ body, row: view, scope, rule: master.rrule, ruleChanged: false, master, occurrenceStart, startTouched, storedRule });
  expect(req).not.toBeNull();
  const res = await call(w, 'PATCH', `/v1/calendar/events/${req!.id}`, req!.body);
  const saved = res.status === 200 ? ((await res.json()) as EventResponse) : null;
  return { problem, startTouched, status: res.status, sent: req!.body as Record<string, unknown>, savedId: saved?.id ?? null };
}

const starts = (rows: Row[]) => rows.map((r) => r.startAt);
const hourlyShift = (rows: Row[], ms: number) => rows.map((r) => new Date(Date.parse(r.startAt) + ms).toISOString());

function jakartaSeries(w: W, rrule = 'FREQ=WEEKLY;COUNT=12') {
  return create(w, { isAllDay: false, startLocal: '2027-01-04T10:00:00', timeZone: JAKARTA, durationMinutes: 60, rrule });
}

describe('a Los Angeles viewer edits a Jakarta series', () => {
  test('"all" with only the title changed keeps the series zone, start, and every instant', async () => {
    const w = await owner();
    const m = await jakartaSeries(w);
    const before = await listSeries(w, m.id);
    expect(before).toHaveLength(12);
    const r = await saveScoped(w, m.id, before[1], LA, { title: 'Renamed' }, 'all');
    expect(r.startTouched).toBe(false);
    expect(r.status).toBe(200);
    expect(r.sent).toMatchObject({ startLocal: '2027-01-04T10:00:00', timeZone: JAKARTA });
    const master = await getEvent(w, m.id);
    expect(master.startLocal).toBe('2027-01-04T10:00:00');
    expect(master.timeZone).toBe(JAKARTA);
    expect(starts(await listSeries(w, m.id))).toEqual(starts(before));
  });

  test('"all" one hour later moves every instant by one hour, across the March clock change', async () => {
    const w = await owner();
    const m = await jakartaSeries(w);
    const before = await listSeries(w, m.id);
    const r = await saveScoped(w, m.id, before[1], LA, { startHourDelta: 1 }, 'all');
    expect(r.status).toBe(200);
    expect(r.sent).toMatchObject({ startLocal: '2027-01-04T11:00:00', timeZone: JAKARTA });
    const after = await listSeries(w, m.id);
    expect(after).toHaveLength(12);
    expect(starts(after)).toEqual(hourlyShift(before, 3_600_000));
  });

  test('"following" with only the title changed keeps both series in the Jakarta zone', async () => {
    const w = await owner();
    const m = await jakartaSeries(w);
    const before = await listSeries(w, m.id);
    const r = await saveScoped(w, m.id, before[5], LA, { title: 'Renamed tail' }, 'following');
    expect(r.status).toBe(200);
    expect(r.savedId).not.toBeNull();
    const head = await listSeries(w, m.id);
    const tail = await listSeries(w, r.savedId!);
    expect(starts(head)).toEqual(starts(before.slice(0, 5)));
    expect(starts(tail)).toEqual(starts(before.slice(5)));
    const tailMaster = await getEvent(w, r.savedId!);
    expect(tailMaster.timeZone).toBe(JAKARTA);
    expect(tailMaster.startLocal).toBe('2027-02-08T10:00:00');
  });

  test('"following" one hour later moves only the tail, by one hour, in the Jakarta zone', async () => {
    const w = await owner();
    const m = await jakartaSeries(w);
    const before = await listSeries(w, m.id);
    const r = await saveScoped(w, m.id, before[5], LA, { startHourDelta: 1 }, 'following');
    expect(r.status).toBe(200);
    expect(starts(await listSeries(w, m.id))).toEqual(starts(before.slice(0, 5)));
    expect(starts(await listSeries(w, r.savedId!))).toEqual(hourlyShift(before.slice(5), 3_600_000));
    const tailMaster = await getEvent(w, r.savedId!);
    expect(tailMaster.timeZone).toBe(JAKARTA);
    expect(tailMaster.startLocal).toBe('2027-02-08T11:00:00');
  });

  test('near midnight: a 01:00 Jakarta Monday series keeps its weekday in its own zone', async () => {
    const w = await owner();
    const m = await create(w, { isAllDay: false, startLocal: '2027-01-04T01:00:00', timeZone: JAKARTA, durationMinutes: 60, rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=3' });
    const before = await listSeries(w, m.id);
    expect(before).toHaveLength(3);
    const r = await saveScoped(w, m.id, before[1], LA, { startHourDelta: 1 }, 'all');
    expect(r.status).toBe(200);
    expect(r.sent).toMatchObject({ startLocal: '2027-01-04T02:00:00', timeZone: JAKARTA });
    expect(starts(await listSeries(w, m.id))).toEqual(hourlyShift(before, 3_600_000));
  });

  test('a single Jakarta event edited from Los Angeles keeps its zone and instant', async () => {
    const w = await owner();
    const single = await create(w, { isAllDay: false, startLocal: '2027-01-06T10:00:00', timeZone: JAKARTA, durationMinutes: 60 });
    const row = (await listSeries(w, single.id))[0] ?? single;
    const view = mapEventResponseToView(row as EventResponse, LA);
    const body = buildEventRequestPayload({
      title: 'Renamed single',
      location: '',
      layer: view.layer,
      attendeeIds: [],
      teamId: null,
      roomId: null,
      isAllDay: false,
      eventDate: view.date,
      endDate: view.date,
      startLocal: buildStartLocal(view.date, view.startHour),
      ianaTimeZone: LA,
      durationMinutes: view.durationMinutes ?? 60,
    });
    applyStoredZoneToBody(body, seriesStartOfView(view));
    const res = await call(w, 'PATCH', `/v1/calendar/events/${single.id}`, body);
    expect(res.status).toBe(200);
    const after = await getEvent(w, single.id);
    expect(after.timeZone).toBe(JAKARTA);
    expect(after.startLocal).toBe('2027-01-06T10:00:00');
    expect(after.startAt).toBe('2027-01-06T03:00:00.000Z');
  });

  test('"all" Thu to Fri in MO,TH sends MO,FR from the same Monday and lists the new occurrences', async () => {
    const w = await owner();
    const m = await create(w, { isAllDay: false, startLocal: '2027-01-04T10:00:00', timeZone: JAKARTA, durationMinutes: 60, rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6' });
    const before = await listSeries(w, m.id);
    expect(before).toHaveLength(6);
    expect(before[1].startAt).toBe('2027-01-07T03:00:00.000Z');
    const r = await saveScoped(w, m.id, before[1], JAKARTA, { dateDelta: 1, title: 'Moved Thursday' }, 'all', m.rrule);
    expect(r.problem).toBeNull();
    expect(r.status).toBe(200);
    expect(r.sent).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6', startLocal: '2027-01-04T10:00:00', timeZone: JAKARTA });
    const master = await getEvent(w, m.id);
    expect(master.rrule).toBe('FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6');
    expect(master.startLocal).toBe('2027-01-04T10:00:00');
    expect(starts(await listSeries(w, m.id))).toEqual([
      '2027-01-04T03:00:00.000Z',
      '2027-01-08T03:00:00.000Z',
      '2027-01-11T03:00:00.000Z',
      '2027-01-15T03:00:00.000Z',
      '2027-01-18T03:00:00.000Z',
      '2027-01-22T03:00:00.000Z',
    ]);
  });

  test('"following" monthly on the 15th moved on the 7th occurrence keeps the total at 12', async () => {
    const w = await owner();
    const m = await create(w, { isAllDay: false, startLocal: '2027-01-15T10:00:00', timeZone: JAKARTA, durationMinutes: 60, rrule: 'FREQ=MONTHLY;BYMONTHDAY=15;COUNT=12' });
    const before = await listSeries(w, m.id);
    expect(before).toHaveLength(12);
    expect(before[6].startAt).toBe('2027-07-15T03:00:00.000Z');
    const r = await saveScoped(w, m.id, before[6], JAKARTA, { dateDelta: 1, title: 'Moved' }, 'following', m.rrule);
    expect(r.problem).toBeNull();
    expect(r.status).toBe(200);
    expect(r.sent).toMatchObject({ rrule: 'FREQ=MONTHLY;BYMONTHDAY=16;COUNT=6', startLocal: '2027-07-16T10:00:00' });
    const head = await listSeries(w, m.id);
    const tail = await listSeries(w, r.savedId!);
    expect(head).toHaveLength(6);
    expect(tail).toHaveLength(6);
    expect(head.length + tail.length).toBe(12);
    expect(tail[0].startAt).toBe('2027-07-16T03:00:00.000Z');
  });

  test('"following" weekly MO,TH moved on the 7th occurrence keeps the total at 12', async () => {
    const w = await owner();
    const m = await create(w, { isAllDay: false, startLocal: '2027-01-04T10:00:00', timeZone: JAKARTA, durationMinutes: 60, rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=12' });
    const before = await listSeries(w, m.id);
    expect(before).toHaveLength(12);
    expect(before[6].startAt).toBe('2027-01-25T03:00:00.000Z');
    const r = await saveScoped(w, m.id, before[6], JAKARTA, { dateDelta: 1, title: 'Moved' }, 'following', m.rrule);
    expect(r.problem).toBeNull();
    expect(r.status).toBe(200);
    expect(r.sent).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=TU,TH;COUNT=6', startLocal: '2027-01-26T10:00:00' });
    const head = await listSeries(w, m.id);
    const tail = await listSeries(w, r.savedId!);
    expect(head.length + tail.length).toBe(12);
    expect(tail[0].startAt).toBe('2027-01-26T03:00:00.000Z');
  });

  test('same-zone control: a Jakarta viewer title-only "all" save is unchanged', async () => {
    const w = await owner();
    const m = await jakartaSeries(w);
    const before = await listSeries(w, m.id);
    const r = await saveScoped(w, m.id, before[1], JAKARTA, { title: 'Renamed' }, 'all');
    expect(r.startTouched).toBe(false);
    expect(r.status).toBe(200);
    expect(r.sent).toMatchObject({ startLocal: '2027-01-04T10:00:00', timeZone: JAKARTA, durationMinutes: 60 });
    expect(starts(await listSeries(w, m.id))).toEqual(starts(before));
  });
});
