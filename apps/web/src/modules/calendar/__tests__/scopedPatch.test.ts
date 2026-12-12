import { describe, expect, it } from 'bun:test';
import type { EventResponse, PatchEventRequest } from '../../../api/clients/calendar';
import { scopedPatchRequest } from '../scopedPatch';
import type { SeriesRowRef } from '../recurrenceScope';

const MASTER = '0193b2c4-0000-7000-8000-0000000000c1';
const MOVED = '0193b2c4-0000-7000-8000-0000000000c2';
const K = '2027-01-11T03:00:00.000Z';
const occurrence: SeriesRowRef = { id: MASTER, seriesId: null, rrule: 'FREQ=WEEKLY;COUNT=6', recurrenceInstanceStart: K };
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
const base = { body, rule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', ruleChanged: false, master, startTouched: false };

describe('scopedPatchRequest', () => {
  it('"this" on a master occurrence: its id, the instance key, and no rule', () => {
    const req = scopedPatchRequest({ ...base, row: occurrence, scope: 'this', ruleChanged: false });
    expect(req).toEqual({ id: MASTER, body: { ...body, editScope: 'this', instanceStart: K } });
  });

  it('"following" sends the new rule only when it changed', () => {
    const changed = scopedPatchRequest({ ...base, row: occurrence, scope: 'following', ruleChanged: true });
    expect(changed).toEqual({ id: MASTER, body: { ...body, editScope: 'following', instanceStart: K, rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6' } });
    const unchanged = scopedPatchRequest({ ...base, row: occurrence, scope: 'following', ruleChanged: false });
    expect(unchanged.body).not.toHaveProperty('rrule');
  });

  it('"this" never carries a rule, even one the form changed', () => {
    const req = scopedPatchRequest({ ...base, row: occurrence, scope: 'this', ruleChanged: true });
    expect(req.body).not.toHaveProperty('rrule');
  });

  it('"all" on a master occurrence: no instance key, and the series start when the start was not edited', () => {
    const req = scopedPatchRequest({ ...base, row: occurrence, scope: 'all', ruleChanged: true });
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

  it('"all" with an edited start uses the form start', () => {
    const req = scopedPatchRequest({ ...base, row: occurrence, scope: 'all', startTouched: true });
    expect(req.body.startLocal).toBe('2027-01-11T10:00:00');
    expect(req.body.durationMinutes).toBe(60);
  });

  it('"all" with only the all-day switch toggled sends the switch on the master dates', () => {
    const allDayBody: PatchEventRequest = { title: 'Design review', isAllDay: true, startOn: '2027-01-11', endOn: '2027-01-12', layer: 'personal' };
    const req = scopedPatchRequest({ ...base, body: allDayBody, row: occurrence, scope: 'all', startTouched: true });
    expect(req?.body).toMatchObject({ isAllDay: true, startOn: '2027-01-04', endOn: '2027-01-05' });
    expect(req?.body).not.toHaveProperty('startLocal');

    const allDayMaster = { isAllDay: true, startOn: '2027-01-04', endOn: '2027-01-06', startLocal: null, timeZone: null, durationMinutes: null } as unknown as EventResponse;
    const timed = scopedPatchRequest({ ...base, row: occurrence, scope: 'all', master: allDayMaster, startTouched: true });
    expect(timed?.body).toMatchObject({ isAllDay: false, startLocal: '2027-01-04T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 });
    expect(timed?.body).not.toHaveProperty('startOn');
  });

  it('"all" with an untouched start and no master cannot be built', () => {
    expect(scopedPatchRequest({ ...base, row: occurrence, scope: 'all', master: null })).toBeNull();
    // An edited start is the caller's to own: the form's start is sent.
    expect(scopedPatchRequest({ ...base, row: occurrence, scope: 'all', master: null, startTouched: true })?.body.startLocal)
      .toBe('2027-01-11T10:00:00');
  });

  it('an exception row: "this" on its own id, "all" and "following" on the series id', () => {
    expect(scopedPatchRequest({ ...base, row: exception, scope: 'this' })).toEqual({
      id: MOVED,
      body: { ...body, editScope: 'this' },
    });
    expect(scopedPatchRequest({ ...base, row: exception, scope: 'all', startTouched: true })).toEqual({
      id: MASTER,
      body: { ...body, editScope: 'all' },
    });
    expect(scopedPatchRequest({ ...base, row: exception, scope: 'following' })).toEqual({
      id: MASTER,
      body: { ...body, editScope: 'following', instanceStart: K },
    });
  });
});
