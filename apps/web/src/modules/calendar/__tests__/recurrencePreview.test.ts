import { describe, expect, it } from 'bun:test';
import type { EventResponse, PatchEventRequest } from '../../../api/clients/calendar';
import type { SeriesStart } from '../../../lib/rrule';
import usersFixture from '../../../demo/fixtures/users.json';
import { DemoStore } from '../../../demo/store';
import { createDemoFetchWithStore } from '../../../demo/transport';
import { occurrenceWallClock, previewOfPatch, type RulePreview } from '../recurrencePreview';
import { scopedSave, type ScopedSaveArgs } from './scopedSave';
import { EMPTY_EDITS } from '../seriesRuleEdit';
import type { SeriesRowRef } from '../recurrenceScope';

const MASTER = '0193b2c4-0000-7000-8000-0000000000c1';
const MOVED = '0193b2c4-0000-7000-8000-0000000000c2';
const RULE = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
const THU_KEY = '2026-12-10T10:00:00.000Z';

function timedMaster(over: { startLocal: string; timeZone?: string; durationMinutes?: number; rrule: string }): EventResponse {
  return {
    isAllDay: false,
    startLocal: over.startLocal,
    timeZone: over.timeZone ?? 'UTC',
    durationMinutes: over.durationMinutes ?? 60,
    startOn: null,
    endOn: null,
    rrule: over.rrule,
  } as unknown as EventResponse;
}

const utcMaster = timedMaster({ startLocal: '2026-12-07T10:00:00', rrule: RULE });
const thuRow: SeriesRowRef = { id: MASTER, seriesId: MASTER, rrule: RULE, recurrenceInstanceStart: THU_KEY };
const thuStart: SeriesStart = { kind: 'timed', startLocal: '2026-12-10T10:00:00', timeZone: 'UTC', durationMinutes: 60 };
const utcBody = (date: string): PatchEventRequest => ({
  title: 'Platform sync',
  isAllDay: false,
  startLocal: `${date}T10:00:00`,
  timeZone: 'UTC',
  durationMinutes: 60,
  layer: 'personal',
});

/** The PATCH body a scoped save sends, exactly as the form builds it. */
function sentBody(args: ScopedSaveArgs): PatchEventRequest {
  const req = scopedSave(args).request;
  if (!req) throw new Error('scopedSave returned null');
  return req.body;
}

function utcScoped(scope: 'following' | 'all', over: Partial<ScopedSaveArgs> = {}): PatchEventRequest {
  return sentBody({
    body: utcBody('2026-12-10'),
    row: thuRow,
    scope,
    master: utcMaster,
    occurrenceStart: thuStart,
    startTouched: false,
    storedRule: RULE,
    edits: EMPTY_EDITS,
    ...over,
  });
}

/** Preview dates as `YYYY-MM-DD HH:MM` in `zone` (date only for all-day), written by hand per case. */
function lines(preview: RulePreview | null, zone: string): string[] {
  if (!preview) throw new Error('preview was null');
  return preview.next.map((occurrence) => {
    const wall = occurrenceWallClock(occurrence, zone);
    return wall.time ? `${wall.date} ${wall.time}` : wall.date;
  });
}

describe('previewOfPatch from the sent PATCH body', () => {
  it('untouched: "following" starts at the opened occurrence, "all" at the series start', () => {
    const following = previewOfPatch(utcScoped('following'), 'following', utcMaster);
    expect(lines(following, 'UTC')).toEqual([
      '2026-12-10 10:00',
      '2026-12-14 10:00',
      '2026-12-17 10:00',
      '2026-12-21 10:00',
      '2026-12-24 10:00',
    ]);
    expect(following?.total).toBe(5);

    const all = previewOfPatch(utcScoped('all'), 'all', utcMaster);
    expect(lines(all, 'UTC')).toEqual([
      '2026-12-07 10:00',
      '2026-12-10 10:00',
      '2026-12-14 10:00',
      '2026-12-17 10:00',
      '2026-12-21 10:00',
    ]);
    expect(all?.total).toBe(6);
  });

  it('a cancelled occurrence stays in the rule dates and the total', () => {
    // The master carries no tombstone list, so Mon Dec 14 stays listed even if it was cancelled.
    const following = previewOfPatch(utcScoped('following'), 'following', utcMaster);
    expect(lines(following, 'UTC')).toContain('2026-12-14 10:00');
    expect(following?.total).toBe(5);
  });

  it('moved date with an untouched rule: the rule shifts with the date in both scopes', () => {
    const moved = { body: utcBody('2026-12-11'), startTouched: true };
    const following = previewOfPatch(utcScoped('following', moved), 'following', utcMaster);
    expect(lines(following, 'UTC')).toEqual([
      '2026-12-11 10:00',
      '2026-12-14 10:00',
      '2026-12-18 10:00',
      '2026-12-21 10:00',
      '2026-12-25 10:00',
    ]);
    expect(following?.total).toBe(5);

    const all = previewOfPatch(utcScoped('all', moved), 'all', utcMaster);
    expect(lines(all, 'UTC')).toEqual([
      '2026-12-07 10:00',
      '2026-12-11 10:00',
      '2026-12-14 10:00',
      '2026-12-18 10:00',
      '2026-12-21 10:00',
    ]);
    expect(all?.total).toBe(6);
  });

  it('changed rule: COUNT as typed counts from the opened occurrence for "following"', () => {
    const changed = { edits: { ...EMPTY_EDITS, end: { kind: 'count', count: 4 } as const } };
    const following = previewOfPatch(utcScoped('following', changed), 'following', utcMaster);
    expect(lines(following, 'UTC')).toEqual(['2026-12-10 10:00', '2026-12-14 10:00', '2026-12-17 10:00', '2026-12-21 10:00']);
    expect(following?.total).toBe(4);

    const all = previewOfPatch(utcScoped('all', changed), 'all', utcMaster);
    expect(lines(all, 'UTC')).toEqual(['2026-12-07 10:00', '2026-12-10 10:00', '2026-12-14 10:00', '2026-12-17 10:00']);
    expect(all?.total).toBe(4);
  });

  it('UNTIL: "following" keeps the end date, "all" keeps every occurrence to it', () => {
    const untilRule = 'FREQ=WEEKLY;BYDAY=MO,TH;UNTIL=20261221T100000Z';
    const master = timedMaster({ startLocal: '2026-12-07T10:00:00', rrule: untilRule });
    const args = { master, storedRule: untilRule };

    const following = previewOfPatch(utcScoped('following', args), 'following', master);
    expect(lines(following, 'UTC')).toEqual(['2026-12-10 10:00', '2026-12-14 10:00', '2026-12-17 10:00', '2026-12-21 10:00']);
    expect(following?.total).toBe(4);

    const all = previewOfPatch(utcScoped('all', args), 'all', master);
    expect(lines(all, 'UTC')).toEqual([
      '2026-12-07 10:00',
      '2026-12-10 10:00',
      '2026-12-14 10:00',
      '2026-12-17 10:00',
      '2026-12-21 10:00',
    ]);
    expect(all?.total).toBe(5);
  });

  it('endless: both scopes have no total', () => {
    const openRule = 'FREQ=WEEKLY;BYDAY=MO,TH';
    const master = timedMaster({ startLocal: '2026-12-07T10:00:00', rrule: openRule });
    const args = { master, storedRule: openRule };

    const following = previewOfPatch(utcScoped('following', args), 'following', master);
    expect(lines(following, 'UTC')).toEqual([
      '2026-12-10 10:00',
      '2026-12-14 10:00',
      '2026-12-17 10:00',
      '2026-12-21 10:00',
      '2026-12-24 10:00',
    ]);
    expect(following?.total).toBeNull();

    const all = previewOfPatch(utcScoped('all', args), 'all', master);
    expect(lines(all, 'UTC')).toEqual([
      '2026-12-07 10:00',
      '2026-12-10 10:00',
      '2026-12-14 10:00',
      '2026-12-17 10:00',
      '2026-12-21 10:00',
    ]);
    expect(all?.total).toBeNull();
  });

  it('all-day: dates without times, "following" from the opened day', () => {
    const master = {
      isAllDay: true,
      startOn: '2026-12-07',
      endOn: '2026-12-07',
      startLocal: null,
      timeZone: null,
      durationMinutes: null,
      rrule: RULE,
    } as unknown as EventResponse;
    const base = {
      body: { title: 'Platform sync', isAllDay: true, startOn: '2026-12-10', endOn: '2026-12-10', layer: 'personal' } as PatchEventRequest,
      row: { ...thuRow, recurrenceInstanceStart: '2026-12-10T00:00:00.000Z' },
      master,
      occurrenceStart: { kind: 'allDay', startOn: '2026-12-10', endOn: '2026-12-10' } as SeriesStart,
      startTouched: false,
      storedRule: RULE,
    };

    const following = previewOfPatch(sentBody({ ...base, scope: 'following' }), 'following', master);
    expect(lines(following, 'UTC')).toEqual(['2026-12-10', '2026-12-14', '2026-12-17', '2026-12-21', '2026-12-24']);
    expect(following?.total).toBe(5);

    const all = previewOfPatch(sentBody({ ...base, scope: 'all' }), 'all', master);
    expect(lines(all, 'UTC')).toEqual(['2026-12-07', '2026-12-10', '2026-12-14', '2026-12-17', '2026-12-21']);
    expect(all?.total).toBe(6);
  });

  it('"this" previews the one date the save sends', () => {
    const body = sentBody({
      body: utcBody('2026-12-10'),
      row: thuRow,
      scope: 'this',
      master: utcMaster,
      occurrenceStart: thuStart,
      startTouched: false,
      storedRule: RULE,
    });
    const preview = previewOfPatch(body, 'this', utcMaster);
    expect(lines(preview, 'UTC')).toEqual(['2026-12-10 10:00']);
    expect(preview?.total).toBe(1);
  });

  it('missing instance key, master start, rule or start: null and no throw', () => {
    const start: PatchEventRequest = { startLocal: '2026-12-10T10:00:00', timeZone: 'UTC', durationMinutes: 60 };
    expect(previewOfPatch(start, 'following', utcMaster)).toBeNull();
    expect(previewOfPatch({ ...start, instanceStart: 'not-a-date' }, 'following', utcMaster)).toBeNull();
    expect(previewOfPatch({ ...start, instanceStart: THU_KEY }, 'following', null)).toBeNull();
    expect(previewOfPatch(start, 'all', null)).toBeNull();
    expect(previewOfPatch({}, 'all', utcMaster)).toBeNull();
    expect(previewOfPatch({ ...start, instanceStart: THU_KEY }, 'following', timedMaster({ startLocal: '2026-12-07T10:00:00', rrule: 'FREQ=BAD' }))).toBeNull();
  });
});

describe('previewOfPatch for a moved exception row and a foreign viewer zone', () => {
  // Mondays 10:00 in Jakarta for 45 minutes; this occurrence was moved on its own to Tuesday 14:00.
  const jakartaMaster = timedMaster({ startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 45, rrule: 'FREQ=WEEKLY;COUNT=6' });
  const exceptionRow: SeriesRowRef = { id: MOVED, seriesId: MASTER, rrule: null, recurrenceInstanceStart: '2027-01-11T03:00:00.000Z' };
  const movedStart: SeriesStart = { kind: 'timed', startLocal: '2027-01-12T14:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 };
  const exceptionBody: PatchEventRequest = { title: 'Design review', startLocal: '2027-01-12T14:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, layer: 'personal' };

  it('moved exception row left alone: the rest of the series keeps its own Mondays', () => {
    const args = {
      body: exceptionBody,
      row: exceptionRow,
      master: jakartaMaster,
      occurrenceStart: movedStart,
      startTouched: false,
      storedRule: 'FREQ=WEEKLY;COUNT=6',
    };

    const following = previewOfPatch(sentBody({ ...args, scope: 'following' }), 'following', jakartaMaster);
    expect(lines(following, 'Asia/Jakarta')).toEqual([
      '2027-01-11 10:00',
      '2027-01-18 10:00',
      '2027-01-25 10:00',
      '2027-02-01 10:00',
      '2027-02-08 10:00',
    ]);
    expect(following?.total).toBe(5);

    const all = previewOfPatch(sentBody({ ...args, scope: 'all' }), 'all', jakartaMaster);
    expect(lines(all, 'Asia/Jakarta')).toEqual([
      '2027-01-04 10:00',
      '2027-01-11 10:00',
      '2027-01-18 10:00',
      '2027-01-25 10:00',
      '2027-02-01 10:00',
    ]);
    expect(all?.total).toBe(6);
  });

  it('viewer in Los Angeles: the same instants read on Sunday evenings there', () => {
    const master = timedMaster({ startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, rrule: 'FREQ=WEEKLY;COUNT=6' });
    const row: SeriesRowRef = { id: MASTER, seriesId: MASTER, rrule: 'FREQ=WEEKLY;COUNT=6', recurrenceInstanceStart: '2027-01-11T03:00:00.000Z' };
    const occurrenceStart: SeriesStart = { kind: 'timed', startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 };
    const args = {
      row,
      master,
      occurrenceStart,
      startTouched: false,
      storedRule: 'FREQ=WEEKLY;COUNT=6',
    };
    // Mon 10:00 in Jakarta is Sun 19:00 in Los Angeles.
    const laBody: PatchEventRequest = { title: 'Design review', startLocal: '2027-01-10T19:00:00', timeZone: 'America/Los_Angeles', durationMinutes: 60, layer: 'personal' };

    const following = previewOfPatch(sentBody({ ...args, body: laBody, scope: 'following' }), 'following', master);
    expect(lines(following, 'America/Los_Angeles')).toEqual([
      '2027-01-10 19:00',
      '2027-01-17 19:00',
      '2027-01-24 19:00',
      '2027-01-31 19:00',
      '2027-02-07 19:00',
    ]);
    expect(lines(following, 'Asia/Jakarta')).toEqual([
      '2027-01-11 10:00',
      '2027-01-18 10:00',
      '2027-01-25 10:00',
      '2027-02-01 10:00',
      '2027-02-08 10:00',
    ]);
    expect(following?.total).toBe(5);

    const all = previewOfPatch(sentBody({ ...args, body: laBody, scope: 'all' }), 'all', master);
    expect(lines(all, 'America/Los_Angeles')).toEqual([
      '2027-01-03 19:00',
      '2027-01-10 19:00',
      '2027-01-17 19:00',
      '2027-01-24 19:00',
      '2027-01-31 19:00',
    ]);
    expect(all?.total).toBe(6);
  });

  it('viewer in Los Angeles moving the time: both scopes send Jakarta 11:00', () => {
    const master = timedMaster({ startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, rrule: 'FREQ=WEEKLY;COUNT=6' });
    const row: SeriesRowRef = { id: MASTER, seriesId: MASTER, rrule: 'FREQ=WEEKLY;COUNT=6', recurrenceInstanceStart: '2027-01-11T03:00:00.000Z' };
    const args = {
      body: { title: 'Design review', startLocal: '2027-01-10T20:00:00', timeZone: 'America/Los_Angeles', durationMinutes: 60, layer: 'personal' } as PatchEventRequest,
      row,
      master,
      occurrenceStart: { kind: 'timed', startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 } as SeriesStart,
      startTouched: true,
      storedRule: 'FREQ=WEEKLY;COUNT=6',
    };

    const following = previewOfPatch(sentBody({ ...args, scope: 'following' }), 'following', master);
    expect(lines(following, 'America/Los_Angeles')).toEqual([
      '2027-01-10 20:00',
      '2027-01-17 20:00',
      '2027-01-24 20:00',
      '2027-01-31 20:00',
      '2027-02-07 20:00',
    ]);
    expect(following?.total).toBe(5);

    const all = previewOfPatch(sentBody({ ...args, scope: 'all' }), 'all', master);
    expect(lines(all, 'America/Los_Angeles')).toEqual([
      '2027-01-03 20:00',
      '2027-01-10 20:00',
      '2027-01-17 20:00',
      '2027-01-24 20:00',
      '2027-01-31 20:00',
    ]);
    expect(all?.total).toBe(6);
  });
});

describe('previewOfPatch against the demo handlers', () => {
  const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
  type Fetch = ReturnType<typeof createDemoFetchWithStore>;

  async function login(fetch: Fetch): Promise<string> {
    const res = await fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ALEX.email, password: 'anything' }),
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

  // Save the scoped PATCH on the demo, then list the series it left behind.
  async function savedSeriesStarts(scope: 'following' | 'all'): Promise<{ listed: string[]; preview: RulePreview }> {
    const fetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
    const cookie = await login(fetch);
    const created = await call(fetch, cookie, 'POST', '/v1/calendar/events', {
      title: 'Platform standup',
      startLocal: '2026-12-07T10:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: RULE,
    });
    expect(created.status).toBe(201);
    const masterId = ((await created.json()) as { id: string }).id;

    const masterRes = await call(fetch, cookie, 'GET', `/v1/calendar/events/${masterId}`);
    expect(masterRes.status).toBe(200);
    const master = (await masterRes.json()) as EventResponse;

    const req = scopedSave({
      body: utcBody('2026-12-10'),
      row: { id: masterId, seriesId: masterId, rrule: master.rrule, recurrenceInstanceStart: THU_KEY },
      scope,
      master,
      occurrenceStart: thuStart,
      startTouched: false,
      storedRule: master.rrule ?? RULE,
    }).request;
    if (!req) throw new Error('scopedSave returned null');
    const preview = previewOfPatch(req.body, scope, master);
    if (!preview) throw new Error('previewOfPatch returned null');

    const patched = await call(fetch, cookie, 'PATCH', `/v1/calendar/events/${req.id}`, req.body);
    expect(patched.status).toBe(200);
    const savedId = ((await patched.json()) as { id: string }).id;

    const windowQuery = 'fromAt=2026-12-01T00:00:00.000Z&toAt=2027-02-01T00:00:00.000Z';
    const listedRes = await call(fetch, cookie, 'GET', `/v1/calendar/events?${windowQuery}`);
    expect(listedRes.status).toBe(200);
    const rows = ((await listedRes.json()) as { data: { id: string; seriesId: string | null; startAt: string }[] }).data
      .filter((e) => e.seriesId === savedId || e.id === savedId)
      .map((e) => e.startAt)
      .sort();
    return { listed: rows, preview };
  }

  it('"following": the new series on the demo starts at the edited occurrence, preview included', async () => {
    const { listed, preview } = await savedSeriesStarts('following');
    expect(preview.next.map((o) => ('startAt' in o ? o.startAt : ''))).toEqual(listed.slice(0, 5));
    expect(preview.next.map((o) => ('startAt' in o ? o.startAt : ''))[0]).toBe(THU_KEY);
    expect(preview.total).toBe(listed.length);
  });

  it('"all": the series on the demo starts at the series start, preview included', async () => {
    const { listed, preview } = await savedSeriesStarts('all');
    expect(preview.next.map((o) => ('startAt' in o ? o.startAt : ''))).toEqual(listed.slice(0, 5));
    expect(preview.next.map((o) => ('startAt' in o ? o.startAt : ''))[0]).toBe('2026-12-07T10:00:00.000Z');
    expect(preview.total).toBe(listed.length);
  });
});

describe('previewOfPatch keeps the last day when only the time or all-day switch changes', () => {
  const WEEKLY_UNTIL = 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z';
  const jakartaMaster = timedMaster({ startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', rrule: WEEKLY_UNTIL });
  const row: SeriesRowRef = { id: MASTER, seriesId: MASTER, rrule: WEEKLY_UNTIL, recurrenceInstanceStart: '2027-01-11T03:00:00.000Z' };
  const occ: SeriesStart = { kind: 'timed', startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 };

  it('later time keeps all 4 Mondays for "all" and 3 for "following"', () => {
    const later: PatchEventRequest = { title: 'Platform sync', isAllDay: false, startLocal: '2027-01-11T15:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, layer: 'personal' };
    const all = previewOfPatch(sentBody({ body: later, row, scope: 'all', master: jakartaMaster, occurrenceStart: occ, startTouched: true, storedRule: WEEKLY_UNTIL }), 'all', jakartaMaster);
    expect(lines(all, 'Asia/Jakarta')).toEqual(['2027-01-04 15:00', '2027-01-11 15:00', '2027-01-18 15:00', '2027-01-25 15:00']);
    expect(all?.total).toBe(4);

    const following = previewOfPatch(sentBody({ body: later, row, scope: 'following', master: jakartaMaster, occurrenceStart: occ, startTouched: true, storedRule: WEEKLY_UNTIL }), 'following', jakartaMaster);
    expect(lines(following, 'Asia/Jakarta')).toEqual(['2027-01-11 15:00', '2027-01-18 15:00', '2027-01-25 15:00']);
    expect(following?.total).toBe(3);
  });

  it('timed to all-day keeps all 4 Mondays for "all" and 3 for "following"', () => {
    const allDayBody: PatchEventRequest = { title: 'Platform sync', isAllDay: true, startOn: '2027-01-11', endOn: '2027-01-11', layer: 'personal' };
    const all = previewOfPatch(sentBody({ body: allDayBody, row, scope: 'all', master: jakartaMaster, occurrenceStart: occ, startTouched: true, storedRule: WEEKLY_UNTIL }), 'all', jakartaMaster);
    expect(lines(all, 'Asia/Jakarta')).toEqual(['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25']);
    expect(all?.total).toBe(4);

    const following = previewOfPatch(sentBody({ body: allDayBody, row, scope: 'following', master: jakartaMaster, occurrenceStart: occ, startTouched: true, storedRule: WEEKLY_UNTIL }), 'following', jakartaMaster);
    expect(lines(following, 'Asia/Jakarta')).toEqual(['2027-01-11', '2027-01-18', '2027-01-25']);
    expect(following?.total).toBe(3);
  });
});
