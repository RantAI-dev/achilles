import { describe, expect, it } from 'bun:test';
import { cancelScopeQuery, scopeTargetFor, type SeriesRowRef } from '../recurrenceScope';
import { occurrenceKey } from '../calendarOccurrence';

const MASTER = '0193b2c4-0000-7000-8000-0000000000b1';
const MOVED = '0193b2c4-0000-7000-8000-0000000000b2';
const K = '2027-01-11T03:00:00.000Z';

const occurrence: SeriesRowRef = { id: MASTER, seriesId: MASTER, rrule: 'FREQ=WEEKLY;COUNT=6', recurrenceInstanceStart: K };
const exception: SeriesRowRef = { id: MOVED, seriesId: MASTER, rrule: null, recurrenceInstanceStart: K };

describe('scopeTargetFor', () => {
  it('addresses a master occurrence by its id and instance key, except for "all"', () => {
    expect(scopeTargetFor(occurrence, 'this')).toEqual({ id: MASTER, editScope: 'this', instanceStart: K });
    expect(scopeTargetFor(occurrence, 'following')).toEqual({ id: MASTER, editScope: 'following', instanceStart: K });
    expect(scopeTargetFor(occurrence, 'all')).toEqual({ id: MASTER, editScope: 'all', instanceStart: null });
  });

  it('addresses an exception row on its own id for "this", and on the series id otherwise', () => {
    expect(scopeTargetFor(exception, 'this')).toEqual({ id: MOVED, editScope: 'this', instanceStart: null });
    expect(scopeTargetFor(exception, 'following')).toEqual({ id: MASTER, editScope: 'following', instanceStart: K });
    expect(scopeTargetFor(exception, 'all')).toEqual({ id: MASTER, editScope: 'all', instanceStart: null });
  });
});

describe('cancelScopeQuery', () => {
  it('omits instanceStart for "all"', () => {
    expect(cancelScopeQuery(scopeTargetFor(occurrence, 'all'))).toEqual({ editScope: 'all' });
    expect(cancelScopeQuery(scopeTargetFor(occurrence, 'this'))).toEqual({ editScope: 'this', instanceStart: K });
  });
});

describe('occurrenceKey', () => {
  it('keeps a single event on its id and gives each occurrence of a series its own key', () => {
    expect(occurrenceKey({ id: 'ev-1', recurrenceInstanceStart: null })).toBe('ev-1');
    expect(occurrenceKey({ id: MASTER, recurrenceInstanceStart: K })).not.toBe(occurrenceKey({ id: MASTER, recurrenceInstanceStart: '2027-01-18T03:00:00.000Z' }));
  });
});
