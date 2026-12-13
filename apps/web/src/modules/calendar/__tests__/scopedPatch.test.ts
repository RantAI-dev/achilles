import { describe, expect, it } from 'bun:test';
import type { EventResponse, PatchEventRequest } from '../../../api/clients/calendar';
import { scopedSave } from './scopedSave';
import { EMPTY_EDITS, type SeriesRuleEdits } from '../seriesRuleEdit';
import { applyStoredZoneToBody, shiftSeriesStartForAll, startTouchedByForm } from '../seriesStartShift';
import type { SeriesRowRef } from '../recurrenceScope';

const MASTER = '0193b2c4-0000-7000-8000-0000000000c1';
const MOVED = '0193b2c4-0000-7000-8000-0000000000c2';
const K = '2027-01-11T03:00:00.000Z';
const occurrence: SeriesRowRef = { id: MASTER, seriesId: MASTER, rrule: 'FREQ=WEEKLY;COUNT=6', recurrenceInstanceStart: K };
const exception: SeriesRowRef = { id: MOVED, seriesId: MASTER, rrule: null, recurrenceInstanceStart: K };
const body: PatchEventRequest = { title: 'Design review', startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, layer: 'personal' };
const master = {
  startLocal: '2027-01-04T10:00:00',
  timeZone: 'Asia/Jakarta',
  durationMinutes: 45,
  isAllDay: false,
  startOn: null,
  endOn: null,
} as unknown as EventResponse;
const OCCURRENCE_START = { kind: 'timed', startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 } as const;
const base = { body, master, startTouched: false, occurrenceStart: OCCURRENCE_START, edits: EMPTY_EDITS };
const edits = (over: Partial<SeriesRuleEdits> = {}): SeriesRuleEdits => ({ addedWeekdays: [], removedWeekdays: [], ...over });

describe('scopedSave', () => {
  it('"this" on a master occurrence: its id, the instance key, and no rule', () => {
    const req = scopedSave({ ...base, row: occurrence, scope: 'this' }).request;
    expect(req).toEqual({ id: MASTER, body: { ...body, editScope: 'this', instanceStart: K } });
  });

  it('"following" sends the new rule only when it changed', () => {
    const changed = scopedSave({ ...base, row: occurrence, scope: 'following', edits: edits({ addedWeekdays: [4] }) }).request;
    expect(changed).toEqual({ id: MASTER, body: { ...body, editScope: 'following', instanceStart: K, rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=5' } });
    const unchanged = scopedSave({ ...base, row: occurrence, scope: 'following' }).request;
    expect(unchanged?.body).not.toHaveProperty('rrule');
  });

  it('"this" never carries a rule, even one the form changed', () => {
    const req = scopedSave({ ...base, row: occurrence, scope: 'this', edits: edits({ addedWeekdays: [4] }) }).request;
    expect(req?.body).not.toHaveProperty('rrule');
  });

  it('"all" on a master occurrence: no instance key, and the series start when the start was not edited', () => {
    const req = scopedSave({ ...base, row: occurrence, scope: 'all', edits: edits({ addedWeekdays: [4] }) }).request;
    expect(req.id).toBe(MASTER);
    expect(req.body).toEqual({
      title: 'Design review',
      layer: 'personal',
      editScope: 'all',
      rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6',
      isAllDay: false,
      startLocal: '2027-01-04T10:00:00',
      timeZone: 'Asia/Jakarta',
      durationMinutes: 45,
    });
  });

  it('"all" with only the time edited keeps the series date and sends the form time', () => {
    const timed: PatchEventRequest = { ...body, startLocal: '2027-01-11T11:00:00' };
    const req = scopedSave({ ...base, body: timed, row: occurrence, scope: 'all', startTouched: true }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-04T11:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 });
  });

  it('"all" with only the length edited keeps the series date and sends the form length', () => {
    const longer: PatchEventRequest = { ...body, durationMinutes: 120 };
    const req = scopedSave({ ...base, body: longer, row: occurrence, scope: 'all', startTouched: true }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-04T10:00:00', durationMinutes: 120 });
  });

  it('"all" with the date moved by one day moves the series by one day', () => {
    const moved: PatchEventRequest = { ...body, startLocal: '2027-01-12T10:00:00' };
    const req = scopedSave({ ...base, body: moved, row: occurrence, scope: 'all', startTouched: true }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-05T10:00:00' });
  });

  it('"all" with the date and time edited shifts the series start by the same amounts', () => {
    const moved: PatchEventRequest = { ...body, startLocal: '2027-01-12T11:00:00', durationMinutes: 90 };
    const req = scopedSave({ ...base, body: moved, row: occurrence, scope: 'all', startTouched: true }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-05T11:00:00', durationMinutes: 90 });
  });

  it('"all" keeps the occurrence count when the start shifts', () => {
    const timed: PatchEventRequest = { ...body, startLocal: '2027-01-11T11:00:00' };
    const sent = scopedSave({ ...base, body: timed, row: occurrence, scope: 'all', startTouched: true, edits: edits({ addedWeekdays: [4] }) }).request;
    expect(sent?.body.rrule).toContain('COUNT=6');
    expect(sent?.body.startLocal).toBe('2027-01-04T11:00:00');
    const omitted = scopedSave({ ...base, body: timed, row: occurrence, scope: 'all', startTouched: true }).request;
    expect(omitted?.body).not.toHaveProperty('rrule');
  });

  it('"all" from a moved exception row shifts from the shown exception start', () => {
    const movedOccurrenceStart = { kind: 'timed', startLocal: '2027-01-11T14:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 } as const;
    const retimed: PatchEventRequest = { ...body, startLocal: '2027-01-11T15:00:00' };
    const req = scopedSave({ ...base, body: retimed, row: exception, scope: 'all', startTouched: true, occurrenceStart: movedOccurrenceStart }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-04T15:00:00' });
    const redayed: PatchEventRequest = { ...body, startLocal: '2027-01-12T15:00:00' };
    const shifted = scopedSave({ ...base, body: redayed, row: exception, scope: 'all', startTouched: true, occurrenceStart: movedOccurrenceStart }).request;
    expect(shifted?.body).toMatchObject({ startLocal: '2027-01-05T15:00:00' });
  });

  it('"all" reads the master date in the form zone across midnight, then sends it in the master zone', () => {
    const nightMaster = { startLocal: '2027-01-04T01:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60, isAllDay: false, startOn: null, endOn: null } as unknown as EventResponse;
    const nightOccurrence = { kind: 'timed', startLocal: '2027-01-11T01:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 } as const;
    const form: PatchEventRequest = { ...body, startLocal: '2027-01-10T14:00:00', timeZone: 'America/New_York', durationMinutes: 60 };
    const req = scopedSave({ ...base, body: form, row: occurrence, scope: 'all', startTouched: true, master: nightMaster, occurrenceStart: nightOccurrence }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-04T02:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 });
  });

  it('"all" with only the all-day switch toggled sends the switch on the master dates', () => {
    const allDayBody: PatchEventRequest = { title: 'Design review', isAllDay: true, startOn: '2027-01-11', endOn: '2027-01-12', layer: 'personal' };
    const req = scopedSave({ ...base, body: allDayBody, row: occurrence, scope: 'all', startTouched: true }).request;
    expect(req?.body).toMatchObject({ isAllDay: true, startOn: '2027-01-04', endOn: '2027-01-05' });
    expect(req?.body).not.toHaveProperty('startLocal');

    const allDayMaster = { isAllDay: true, startOn: '2027-01-04', endOn: '2027-01-06', startLocal: null, timeZone: null, durationMinutes: null } as unknown as EventResponse;
    const allDayOccurrence = { kind: 'allDay', startOn: '2027-01-11', endOn: '2027-01-13' } as const;
    const timed = scopedSave({ ...base, row: occurrence, scope: 'all', master: allDayMaster, startTouched: true, occurrenceStart: allDayOccurrence }).request;
    expect(timed?.body).toMatchObject({ isAllDay: false, startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 });
    expect(timed?.body).not.toHaveProperty('startOn');

    const redayed: PatchEventRequest = { title: 'Design review', isAllDay: true, startOn: '2027-01-12', endOn: '2027-01-14', layer: 'personal' };
    const shiftedAllDay = scopedSave({ ...base, body: redayed, row: occurrence, scope: 'all', startTouched: true, master: allDayMaster, occurrenceStart: allDayOccurrence }).request;
    expect(shiftedAllDay?.body).toMatchObject({ isAllDay: true, startOn: '2027-01-05', endOn: '2027-01-07' });
  });

  it('"all" with no master cannot be built, touched or not', () => {
    expect(scopedSave({ ...base, row: occurrence, scope: 'all', master: null }).request).toBeNull();
    expect(scopedSave({ ...base, row: occurrence, scope: 'all', master: null, startTouched: true }).request).toBeNull();
  });

  it('moving the date with an untouched repeat sends the shifted rule for "following"', () => {
    const moved: PatchEventRequest = { ...body, startLocal: '2027-01-12T10:00:00' };
    const req = scopedSave({
      ...base,
      body: moved,
      row: occurrence,
      scope: 'following',
      startTouched: true,
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=6',
    }).request;
    // The opened Monday is the second occurrence, so the tail keeps 5 of the 6, as the server inherits it.
    expect(req?.body.rrule).toBe('FREQ=WEEKLY;BYDAY=TU;COUNT=5');
    expect(req?.body.startLocal).toBe('2027-01-12T10:00:00');
  });

  it('moving the date with an untouched repeat sends the shifted rule and series start for "all"', () => {
    const moved: PatchEventRequest = { ...body, startLocal: '2027-01-12T10:00:00' };
    const req = scopedSave({
      ...base,
      body: moved,
      row: occurrence,
      scope: 'all',
      startTouched: true,
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=6',
    }).request;
    expect(req?.body.rrule).toBe('FREQ=WEEKLY;BYDAY=TU;COUNT=6');
    expect(req?.body.startLocal).toBe('2027-01-05T10:00:00');
  });

  it('"this" never sends the shifted rule', () => {
    const moved: PatchEventRequest = { ...body, startLocal: '2027-01-12T10:00:00' };
    const req = scopedSave({
      ...base,
      body: moved,
      row: occurrence,
      scope: 'this',
      startTouched: true,
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=6',
    }).request;
    expect(req?.body).not.toHaveProperty('rrule');
  });

  it('a monthly ordinal rule that cannot follow the date is refused', () => {
    const message = scopedSave({
      body: { title: 'Design review', startLocal: '2027-01-12T10:00:00', timeZone: 'UTC', durationMinutes: 60, layer: 'personal' },
      row: occurrence,
      scope: 'following',
      startTouched: true,
      formStart: { kind: 'timed', startLocal: '2027-01-12T10:00:00', timeZone: 'UTC', durationMinutes: 60 },
      occurrenceStart: { kind: 'timed', startLocal: '2027-01-11T10:00:00', timeZone: 'UTC', durationMinutes: 60 },
      masterStart: null,
      storedRule: 'FREQ=MONTHLY;BYDAY=2MO;COUNT=3',
    }).refuse;
    expect(message).toContain('cannot move');
  });

  it('an exception row: "this" on its own id, "all" and "following" on the series id', () => {
    expect(scopedSave({ ...base, row: exception, scope: 'this' }).request).toEqual({
      id: MOVED,
      body: { ...body, editScope: 'this' },
    });
    expect(scopedSave({ ...base, row: exception, scope: 'all', startTouched: true }).request).toEqual({
      id: MASTER,
      body: { ...body, editScope: 'all', isAllDay: false, startLocal: '2027-01-04T10:00:00' },
    });
    // The rest of the series keeps its own 45 minutes, not the 60 this occurrence was given.
    expect(scopedSave({ ...base, row: exception, scope: 'following' }).request).toEqual({
      id: MASTER,
      body: { ...body, durationMinutes: 45, editScope: 'following', instanceStart: K },
    });
  });
});

// The form is filled in the viewer's zone; the row it edits carries its own zone. An untouched
// fill must read untouched in any viewer zone, and a moved start must be sent in the series'
// own zone so zone data cannot rewrite the series.
describe('viewer zone differs from the event zone', () => {
  const LA = 'America/Los_Angeles';
  const JAKARTA = 'Asia/Jakarta';
  // A Jakarta occurrence Mon 2027-01-11 10:00, opened from Los Angeles: Sun 19:00 PST there.
  const view = {
    isAllDay: false,
    date: '2027-01-10',
    endDate: '2027-01-10',
    startHour: 19,
    startLocal: '2027-01-11T10:00:00',
    timeZone: JAKARTA,
    durationMinutes: 60,
  } as unknown as Parameters<typeof startTouchedByForm>[0]['editingEvent'];
  const fill = { editingEvent: view, isAllDay: false, eventDate: '2027-01-10', endDate: '2027-01-10', startLocal: '2027-01-10T19:00:00', durationMinutes: 60 };

  it('an untouched fill is untouched in the viewer zone', () => {
    expect(startTouchedByForm(fill)).toBe(false);
    expect(startTouchedByForm({ ...fill, startLocal: '2027-01-10T20:00:00' })).toBe(true);
  });

  it('the shifted "all" start is expressed in the master zone', () => {
    const shifted = shiftSeriesStartForAll({
      formStart: { kind: 'timed', startLocal: '2027-01-10T20:00:00', timeZone: LA, durationMinutes: 60 },
      occurrenceStart: { kind: 'timed', startLocal: '2027-01-11T10:00:00', timeZone: JAKARTA, durationMinutes: 60 },
      masterStart: { kind: 'timed', startLocal: '2027-01-04T10:00:00', timeZone: JAKARTA, durationMinutes: 45 },
      touched: true,
    });
    expect(shifted).toEqual({ kind: 'timed', startLocal: '2027-01-04T11:00:00', timeZone: JAKARTA, durationMinutes: 60 });
  });

  it('"following" and "this" send the start in the stored zone, touched or not', () => {
    const laBody: PatchEventRequest = { ...body, startLocal: '2027-01-10T19:00:00', timeZone: LA };
    const following = scopedSave({ ...base, body: laBody, row: occurrence, scope: 'following' }).request;
    expect(following?.body).toMatchObject({ startLocal: '2027-01-11T10:00:00', timeZone: JAKARTA, editScope: 'following' });
    const thisReq = scopedSave({ ...base, body: laBody, row: occurrence, scope: 'this' }).request;
    expect(thisReq?.body).toMatchObject({ startLocal: '2027-01-11T10:00:00', timeZone: JAKARTA, editScope: 'this' });
  });
});

describe('a viewer zone that changed its clocks between the series start and the opened occurrence', () => {
  // Mondays 10:00 in Jakarta since 4 January; on 22 March Los Angeles is on summer time, so that
  // occurrence reads 20:00 there while the first one read 19:00.
  const LA = 'America/Los_Angeles';
  const occurrenceStart = { ...OCCURRENCE_START, startLocal: '2027-03-22T10:00:00' } as const;
  const masterStart = { ...OCCURRENCE_START, startLocal: '2027-01-04T10:00:00' } as const;
  const shift = (startLocal: string, durationMinutes = 60) =>
    shiftSeriesStartForAll({ formStart: { kind: 'timed', startLocal, timeZone: LA, durationMinutes }, occurrenceStart, masterStart, touched: true });

  it('a new length keeps the hour of the series', () => {
    expect(shift('2027-03-21T20:00:00', 90)).toEqual({ ...masterStart, durationMinutes: 90 });
  });

  it('one hour later is one hour later in the series zone', () => {
    expect(shift('2027-03-21T21:00:00')).toEqual({ ...masterStart, startLocal: '2027-01-04T11:00:00' });
  });

  it('one day later moves the series by one day', () => {
    expect(shift('2027-03-22T20:00:00')).toEqual({ ...masterStart, startLocal: '2027-01-05T10:00:00' });
  });
});

describe('an occurrence in the hour the viewer\'s clocks repeat', () => {
  // Sunday 7 November 2027 16:30 in Jakarta is 01:30 in Los Angeles for the second time that night.
  const LA = 'America/Los_Angeles';
  const occurrenceStart = { ...OCCURRENCE_START, startLocal: '2027-11-07T16:30:00' } as const;
  const repeated = { ...master, startLocal: '2027-10-31T16:30:00' } as EventResponse;
  const form: PatchEventRequest = { ...body, startLocal: '2027-11-07T01:30:00', timeZone: LA };
  const args = { ...base, body: form, row: occurrence, master: repeated, occurrenceStart };

  it('a save that leaves the start alone keeps its instant in every scope', () => {
    for (const scope of ['this', 'following'] as const) {
      expect(scopedSave({ ...args, scope }).request?.body).toMatchObject({ startLocal: '2027-11-07T16:30:00', timeZone: 'Asia/Jakarta' });
    }
    const single: PatchEventRequest = { ...form };
    applyStoredZoneToBody(single, occurrenceStart);
    expect(single).toMatchObject({ startLocal: '2027-11-07T16:30:00', timeZone: 'Asia/Jakarta' });
  });

  it('a new length alone keeps the start of the series', () => {
    const req = scopedSave({ ...args, body: { ...form, durationMinutes: 90 }, scope: 'all', startTouched: true }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-10-31T16:30:00', timeZone: 'Asia/Jakarta', durationMinutes: 90 });
  });
});

describe('"this and following" from an occurrence that was moved on its own', () => {
  // The series runs on Mondays at 10:00 for 45 minutes; this one was moved to Tuesday 14:00.
  const occurrenceStart = { ...OCCURRENCE_START, startLocal: '2027-01-12T14:00:00' } as const;
  const form: PatchEventRequest = { ...body, startLocal: '2027-01-12T14:00:00' };
  const args = { ...base, row: exception, scope: 'following', occurrenceStart } as const;

  it('a new title alone leaves the rest of the series at its own time and length', () => {
    expect(scopedSave({ ...args, body: form }).request?.body).toMatchObject({ startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 45 });
  });

  it('a new time is the time of the rest of the series', () => {
    // Date left alone stays on the series' Monday; the new time and the series' 45 minutes win.
    const retimed = scopedSave({ ...args, body: { ...form, startLocal: '2027-01-12T15:00:00' }, startTouched: true }).request;
    expect(retimed?.body).toMatchObject({ startLocal: '2027-01-11T15:00:00', durationMinutes: 45 });
  });

  it('moving a Thursday moved to Friday on to Saturday shifts from the Thursday instance', () => {
    const thuKey = '2027-01-07T03:00:00.000Z';
    const row = { ...exception, recurrenceInstanceStart: thuKey };
    const occ = { kind: 'timed', startLocal: '2027-01-08T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 } as const;
    const rule = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
    const satForm: PatchEventRequest = { ...body, startLocal: '2027-01-09T10:00:00' };

    const following = scopedSave({ ...base, body: satForm, row, scope: 'following', occurrenceStart: occ, storedRule: rule, startTouched: true }).request;
    expect(following?.body).toMatchObject({ startLocal: '2027-01-09T10:00:00', rrule: 'FREQ=WEEKLY;BYDAY=MO,SA;COUNT=5', instanceStart: thuKey });

    const all = scopedSave({ ...base, body: satForm, row, scope: 'all', occurrenceStart: occ, storedRule: rule, startTouched: true }).request;
    expect(all?.body).toMatchObject({ startLocal: '2027-01-04T10:00:00', durationMinutes: 45, rrule: 'FREQ=WEEKLY;BYDAY=MO,SA;COUNT=6' });

    expect(scopedSave({
      ...base, body: satForm, row, scope: 'following', occurrenceStart: occ, storedRule: rule, startTouched: true,
    }).refuse).toBeNull();
  });

  it('a moved row left on its moved date: "all" keeps the master date and length', () => {
    const thuKey = '2027-01-07T03:00:00.000Z';
    const row = { ...exception, recurrenceInstanceStart: thuKey };
    const occ = { kind: 'timed', startLocal: '2027-01-08T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 } as const;
    const rule = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
    const req = scopedSave({ ...base, body: { ...body, startLocal: '2027-01-08T10:00:00' }, row, scope: 'all', occurrenceStart: occ, storedRule: rule, startTouched: true }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-04T10:00:00', durationMinutes: 45 });
    expect(req?.body).not.toHaveProperty('rrule');
  });

  it('reads a row that was stored in another zone in the zone of the series', () => {
    // Monday 23:00 in Los Angeles is Tuesday 14:00 in Jakarta.
    const inLa = { kind: 'timed', startLocal: '2027-01-11T23:00:00', timeZone: 'America/Los_Angeles', durationMinutes: 60 } as const;
    const title = scopedSave({ ...args, occurrenceStart: inLa, body: form }).request;
    expect(title?.body).toMatchObject({ startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 45 });
  });

  it('keeps the hour of the series on a day the clocks skip it', () => {
    // Los Angeles has no 02:30 on Sunday 14 March 2027; that occurrence runs at 03:30.
    const LA = 'America/Los_Angeles';
    const nightMaster = { ...master, startLocal: '2027-03-07T02:30:00', timeZone: LA } as EventResponse;
    const moved = { kind: 'timed', startLocal: '2027-03-14T09:00:00', timeZone: LA, durationMinutes: 60 } as const;
    const req = scopedSave({
      ...args,
      row: { ...exception, recurrenceInstanceStart: '2027-03-14T10:30:00.000Z' },
      master: nightMaster,
      occurrenceStart: moved,
      body: { ...body, startLocal: '2027-03-14T09:00:00', timeZone: LA },
    }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-03-14T02:30:00', timeZone: LA });
  });

  it('an all-day series keeps its own days too', () => {
    const allDayMaster = { isAllDay: true, startOn: '2027-01-04', endOn: '2027-01-04', startLocal: null, timeZone: null, durationMinutes: null } as unknown as EventResponse;
    const req = scopedSave({
      ...args,
      row: { ...exception, recurrenceInstanceStart: '2027-01-11T00:00:00.000Z' },
      master: allDayMaster,
      occurrenceStart: { kind: 'allDay', startOn: '2027-01-12', endOn: '2027-01-13' },
      body: { title: 'Design review', isAllDay: true, startOn: '2027-01-12', endOn: '2027-01-13' },
    }).request;
    expect(req?.body).toMatchObject({ isAllDay: true, startOn: '2027-01-11', endOn: '2027-01-11' });
  });
});

// Moving a non-first weekday of a multi-weekday (or multi-day monthly) rule
// replaces only that day; the series start moves only when the master sits on the opened day.
describe('a moved date in a multi-day rule', () => {
  const J = (startLocal: string, durationMinutes = 60) => ({ kind: 'timed', startLocal, timeZone: 'Asia/Jakarta', durationMinutes }) as const;
  const RULE = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
  const masterStart = J('2027-01-04T10:00:00', 45);
  const thuOccurrence = J('2027-01-07T10:00:00');
  const formOn = (date: string): PatchEventRequest => ({ ...body, startLocal: `${date}T10:00:00` });
  const validate = (scope: 'all' | 'following', formDate: string, occurrenceStart = thuOccurrence) =>
    scopedSave({
      body: formOn(formDate), row: occurrence, scope, startTouched: true,
      occurrenceStart, masterStart, storedRule: RULE,
    }).refuse;

  it('"all" Thu to Fri: MO,FR and the series still starts on its Monday', () => {
    const req = scopedSave({ ...base, body: formOn('2027-01-08'), row: occurrence, scope: 'all', startTouched: true, occurrenceStart: thuOccurrence, storedRule: RULE }).request;
    expect(req?.body).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6', startLocal: '2027-01-04T10:00:00' });
    expect(validate('all', '2027-01-08')).toBeNull();
  });

  it('"following" Thu to Fri: starts Friday with MO,FR and the remaining count', () => {
    const thuRow = { ...occurrence, recurrenceInstanceStart: '2027-01-07T03:00:00.000Z' };
    const req = scopedSave({ ...base, body: formOn('2027-01-08'), row: thuRow, scope: 'following', startTouched: true, occurrenceStart: thuOccurrence, storedRule: RULE }).request;
    // Thursday is the second occurrence: the tail keeps 5 of the 6.
    expect(req?.body).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=5', startLocal: '2027-01-08T10:00:00' });
    expect(validate('following', '2027-01-08')).toBeNull();
  });

  it('"all" Mon to Tue: TU,TH and the series start moves to Tuesday', () => {
    const req = scopedSave({ ...base, body: formOn('2027-01-12'), row: occurrence, scope: 'all', startTouched: true, storedRule: RULE }).request;
    expect(req?.body).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=TU,TH;COUNT=6', startLocal: '2027-01-05T10:00:00' });
  });

  it('Thu to Mon is refused for "all" and for "following" alike', () => {
    expect(validate('all', '2027-01-11')).toContain('cannot move');
    expect(validate('following', '2027-01-11')).toContain('cannot move');
    const all = scopedSave({ ...base, body: formOn('2027-01-11'), row: occurrence, scope: 'all', startTouched: true, occurrenceStart: thuOccurrence, storedRule: RULE }).request;
    const following = scopedSave({ ...base, body: formOn('2027-01-11'), row: occurrence, scope: 'following', startTouched: true, occurrenceStart: thuOccurrence, storedRule: RULE }).request;
    expect(all).toBeNull();
    // The form still builds the "following" save from its start, with no rule; the refusal above stops it.
    expect(following?.body).toMatchObject({ startLocal: '2027-01-11T10:00:00' });
    expect(following?.body).not.toHaveProperty('rrule');
  });

  it('a rule the user changed is sent as chosen when the date moves too, never dropped in silence', () => {
    const picked = 'FREQ=WEEKLY;BYDAY=MO;COUNT=6';
    const args = { startTouched: true, occurrenceStart: thuOccurrence, storedRule: RULE } as const;
    // Dropping Thursday while moving Thu 7 to Mon 11 starts "all" on the master's Monday, because Monday is chosen, so it parses.
    expect(scopedSave({ ...args, body: formOn('2027-01-11'), row: occurrence, scope: 'all', masterStart, edits: edits({ removedWeekdays: [4] }) }).refuse).toBeNull();
    const pickedReq = scopedSave({ ...base, ...args, body: formOn('2027-01-11'), row: occurrence, scope: 'all', edits: edits({ removedWeekdays: [4] }) }).request;
    expect(pickedReq?.body).toMatchObject({ rrule: picked, startLocal: '2027-01-04T10:00:00' });
    const fitting = 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6';
    const req = scopedSave({ ...base, ...args, body: formOn('2027-01-08'), row: occurrence, scope: 'all', edits: edits({ addedWeekdays: [5], removedWeekdays: [4] }) }).request;
    expect(req?.body).toMatchObject({ rrule: fitting, startLocal: '2027-01-04T10:00:00' });
  });

  it('"all" Thu plus seven days: rule unchanged, series moves a week', () => {
    const req = scopedSave({ ...base, body: formOn('2027-01-14'), row: occurrence, scope: 'all', startTouched: true, occurrenceStart: thuOccurrence, storedRule: RULE }).request;
    expect(req?.body.startLocal).toBe('2027-01-11T10:00:00');
    expect(req?.body).not.toHaveProperty('rrule');
  });

  it('"all" Thu plus eight days: MO,FR from the next Monday', () => {
    const req = scopedSave({ ...base, body: formOn('2027-01-15'), row: occurrence, scope: 'all', startTouched: true, occurrenceStart: thuOccurrence, storedRule: RULE }).request;
    expect(req?.body).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6', startLocal: '2027-01-11T10:00:00' });
  });

  it('a Los Angeles viewer moving a Jakarta Thursday reads both dates in Jakarta', () => {
    // Jakarta Thu 01:00 is Wednesday in Los Angeles; Thu 10:00 there is Friday 01:00 in Jakarta.
    const nightMaster = { ...master, startLocal: '2027-01-04T01:00:00' } as EventResponse;
    const nightOccurrence = J('2027-01-07T01:00:00');
    const laForm: PatchEventRequest = { ...body, startLocal: '2027-01-07T10:00:00', timeZone: 'America/Los_Angeles' };
    const req = scopedSave({ ...base, body: laForm, row: occurrence, scope: 'all', master: nightMaster, startTouched: true, occurrenceStart: nightOccurrence, storedRule: RULE }).request;
    expect(req?.body).toMatchObject({ rrule: 'FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6', startLocal: '2027-01-04T01:00:00', timeZone: 'Asia/Jakarta' });
    expect(scopedSave({
      body: laForm, row: occurrence, scope: 'all', startTouched: true,
      occurrenceStart: nightOccurrence, masterStart: J('2027-01-04T01:00:00', 45), storedRule: RULE,
    }).refuse).toBeNull();
  });

  it('"following" monthly on the 15th, COUNT=12, moved on the 7th occurrence keeps the total count', () => {
    const monthly = 'FREQ=MONTHLY;BYMONTHDAY=15;COUNT=12';
    const monthlyMaster = { ...master, startLocal: '2027-01-15T10:00:00' } as EventResponse;
    const julRow = { ...occurrence, recurrenceInstanceStart: '2027-07-15T03:00:00.000Z' };
    const req = scopedSave({
      ...base, body: formOn('2027-07-16'), row: julRow, scope: 'following', master: monthlyMaster,
      startTouched: true, occurrenceStart: J('2027-07-15T10:00:00'), storedRule: monthly,
    }).request;
    expect(req?.body).toMatchObject({ rrule: 'FREQ=MONTHLY;BYMONTHDAY=16;COUNT=6', startLocal: '2027-07-16T10:00:00' });
  });

  it('monthly one day 15: Feb 15 to Mar 1 with "all" starts Feb 1 on day 1', () => {
    const monthly = 'FREQ=MONTHLY;BYMONTHDAY=15;COUNT=6';
    const monthlyMaster = { ...master, startLocal: '2027-01-15T10:00:00' } as EventResponse;
    const req = scopedSave({
      ...base, body: formOn('2027-03-01'), row: occurrence, scope: 'all', master: monthlyMaster,
      startTouched: true, occurrenceStart: J('2027-02-15T10:00:00'), storedRule: monthly,
    }).request;
    expect(req?.body).toMatchObject({ rrule: 'FREQ=MONTHLY;BYMONTHDAY=1;COUNT=6', startLocal: '2027-02-01T10:00:00' });
    expect(scopedSave({
      body: formOn('2027-03-01'), row: occurrence, scope: 'all', startTouched: true,
      occurrenceStart: J('2027-02-15T10:00:00'), masterStart: J('2027-01-15T10:00:00', 45), storedRule: monthly,
    }).refuse).toBeNull();
  });

  it('"all" judges the end of the rule from the start of the series, "following" from the moved date', () => {
    // Thursday 7 January moved past the end; the series itself starts on 11 January, before it.
    const until = 'FREQ=WEEKLY;BYDAY=MO,TH;UNTIL=20270114T030000Z';
    const daily = 'FREQ=DAILY;UNTIL=20270114T030000Z';
    for (const [rule, sent] of [[until, 'FREQ=WEEKLY;BYDAY=MO,FR;UNTIL=20270114T030000Z'], [daily, undefined]] as const) {
      const args = { startTouched: true, occurrenceStart: thuOccurrence, storedRule: rule } as const;
      const check = (scope: 'all' | 'following') => scopedSave({ ...args, body: formOn('2027-01-15'), row: occurrence, scope, masterStart }).refuse;
      expect(check('all')).toBeNull();
      expect(check('following')).not.toBeNull();
      const req = scopedSave({ ...base, ...args, body: formOn('2027-01-15'), row: occurrence, scope: 'all' }).request;
      expect(req?.body.rrule).toBe(sent);
    }
  });

  it('monthly 15,20: moving the 20th to the 21st replaces only the 20th and keeps the start', () => {
    const monthly = 'FREQ=MONTHLY;BYMONTHDAY=15,20;COUNT=4';
    const monthlyMaster = { ...master, startLocal: '2027-01-15T10:00:00' } as EventResponse;
    const req = scopedSave({
      ...base, body: formOn('2027-01-21'), row: occurrence, scope: 'all', master: monthlyMaster,
      startTouched: true, occurrenceStart: J('2027-01-20T10:00:00'), storedRule: monthly,
    }).request;
    expect(req?.body).toMatchObject({ rrule: 'FREQ=MONTHLY;BYMONTHDAY=15,21;COUNT=4', startLocal: '2027-01-15T10:00:00' });
  });
});

describe('"following" validation uses the start the PATCH sends', () => {
  const RULE = 'FREQ=WEEKLY;BYDAY=MO;COUNT=6';
  const moved = { kind: 'timed', startLocal: '2027-01-12T14:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 } as const;
  const form: PatchEventRequest = { ...body, startLocal: '2027-01-12T14:00:00' };
  const masterStart = { kind: 'timed', startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 45 } as const;

  it('a title-only "following" from an occurrence moved to Tuesday validates and sends the series time', () => {
    const problem = scopedSave({
      body: form, row: exception, scope: 'following',
      occurrenceStart: moved, masterStart, storedRule: RULE,
    }).refuse;
    expect(problem).toBeNull();
    const req = scopedSave({ ...base, body: form, row: exception, scope: 'following', occurrenceStart: moved, storedRule: RULE }).request;
    expect(req?.body).toMatchObject({ startLocal: '2027-01-11T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 45 });
    expect(req?.body).not.toHaveProperty('rrule');
  });

  it('an unchanged Monday rule also validates against the series start, not the moved Tuesday', () => {
    const problem = scopedSave({
      body: form, row: exception, scope: 'following',
      occurrenceStart: moved, masterStart, storedRule: RULE,
    }).refuse;
    expect(problem).toBeNull();
  });
});

it('"following" checks a new rule against the weekday in the series zone, which is the one it sends', () => {
  // Sunday evening in Los Angeles is Monday in Jakarta. Moving the start onto the chosen Sunday
  // in the series zone (Jakarta) still proves the zone, not the viewer's.
  const masterStart = { ...OCCURRENCE_START, startLocal: '2027-01-04T10:00:00' };
  const sundayBody: PatchEventRequest = { title: 'Design review', startLocal: '2027-01-10T19:00:00', timeZone: 'America/Los_Angeles', durationMinutes: 60, layer: 'personal' };
  const check = (saveEdits: SeriesRuleEdits) => scopedSave({
    body: sundayBody,
    row: occurrence,
    scope: 'following',
    occurrenceStart: OCCURRENCE_START,
    masterStart,
    storedRule: 'FREQ=WEEKLY;COUNT=6',
    edits: saveEdits,
  }).refuse;
  expect(check(edits({ addedWeekdays: [7], removedWeekdays: [1], end: { kind: 'count', count: 4 } }))).toBeNull();
  expect(check(edits({ end: { kind: 'count', count: 4 } }))).toBeNull();
  const req = scopedSave({
    body: sundayBody,
    row: occurrence,
    scope: 'following',
    master,
    occurrenceStart: OCCURRENCE_START,
    storedRule: 'FREQ=WEEKLY;COUNT=6',
    edits: edits({ addedWeekdays: [7], removedWeekdays: [1], end: { kind: 'count', count: 4 } }),
  }).request;
  expect(req?.body).toMatchObject({
    editScope: 'following',
    instanceStart: K,
    startLocal: '2027-01-17T10:00:00',
    timeZone: 'Asia/Jakarta',
    durationMinutes: 60,
    rrule: 'FREQ=WEEKLY;BYDAY=SU;COUNT=4',
  });
});

describe('untouched UNTIL series judged against the moved rule', () => {
  const WEEKLY_UNTIL = 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z';
  const untilMaster = { ...master, durationMinutes: 60, rrule: WEEKLY_UNTIL } as EventResponse;
  const untilRow: SeriesRowRef = { id: MASTER, seriesId: MASTER, rrule: WEEKLY_UNTIL, recurrenceInstanceStart: K };

  it('timed to all-day sends no rrule and is not refused for UNTIL format', () => {
    const allDayBody: PatchEventRequest = { title: 'Design review', isAllDay: true, startOn: '2027-01-11', endOn: '2027-01-11', layer: 'personal' };
    for (const scope of ['all', 'following'] as const) {
      const saved = scopedSave({
        body: allDayBody,
        row: untilRow,
        scope,
        master: untilMaster,
        occurrenceStart: OCCURRENCE_START,
        startTouched: true,
        storedRule: WEEKLY_UNTIL,
      });
      expect(saved.refuse).toBeNull();
      expect(saved.request?.body).not.toHaveProperty('rrule');
    }
  });

  it('moving past the last day is still refused', () => {
    const pastBody: PatchEventRequest = { ...body, startLocal: '2027-01-26T15:00:00' };
    const saved = scopedSave({
      body: pastBody,
      row: { ...untilRow, recurrenceInstanceStart: '2027-01-25T03:00:00.000Z' },
      scope: 'following',
      master: untilMaster,
      occurrenceStart: { ...OCCURRENCE_START, startLocal: '2027-01-25T10:00:00' },
      startTouched: true,
      storedRule: WEEKLY_UNTIL,
    });
    expect(saved.refuse).not.toBeNull();
  });
});
