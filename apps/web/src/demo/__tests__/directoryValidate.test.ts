import { describe, expect, it } from 'bun:test';
import {
  isValidTimeZone,
  MAX_DEPARTMENT_DEPTH,
  MAX_DEPARTMENTS_PER_ORG,
  MAX_JOB_TITLE_LEN,
  validateCreateDepartmentShape,
  validateJobTitle,
  validatePatchProfileShape,
  validateWorkingHoursDomain,
  validateWorkingHoursShape,
} from '../handlers/directoryValidate';

const VALID_HOURS = { days: [1, 2], start: '09:00', end: '17:00' };

describe('directory validation limits', () => {
  it('uses the server limits: 10 levels, 1000 departments, 120 job-title characters', () => {
    expect(MAX_DEPARTMENT_DEPTH).toBe(10);
    expect(MAX_DEPARTMENTS_PER_ORG).toBe(1000);
    expect(MAX_JOB_TITLE_LEN).toBe(120);
  });
});

describe('isValidTimeZone', () => {
  it('accepts exact IANA names from the shared list', () => {
    expect(isValidTimeZone('Asia/Jakarta')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
  });

  it('rejects names that differ in case, offsets, labels and blanks', () => {
    expect(isValidTimeZone('asia/jakarta')).toBe(false);
    expect(isValidTimeZone('ASIA/JAKARTA')).toBe(false);
    expect(isValidTimeZone('GMT+7')).toBe(false);
    expect(isValidTimeZone('WIB (GMT+7)')).toBe(false);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });
});

describe('validateJobTitle', () => {
  it('trims the title and keeps an empty title empty', () => {
    expect(validateJobTitle('  Staff Engineer  ')).toEqual({ ok: true, value: 'Staff Engineer' });
    expect(validateJobTitle('   ')).toEqual({ ok: true, value: '' });
  });

  it('rejects titles over 120 characters and control characters, on /jobTitle', () => {
    const tooLong = validateJobTitle('x'.repeat(121));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.field).toBe('/jobTitle');

    expect(validateJobTitle('x'.repeat(120)).ok).toBe(true);

    const control = validateJobTitle('bad\u0007title');
    expect(control.ok).toBe(false);
    if (!control.ok) expect(control.error.field).toBe('/jobTitle');
  });
});

describe('validateWorkingHoursShape', () => {
  it('rejects a non-object working hours value on /workingHours', () => {
    expect(validateWorkingHoursShape('09:00')[0].field).toBe('/workingHours');
    expect(validateWorkingHoursShape([1])[0].field).toBe('/workingHours');
  });

  it('reports unknown keys and missing days, start or end by field path', () => {
    expect(validateWorkingHoursShape({ ...VALID_HOURS, tz: 'UTC' }).map((e) => e.field)).toEqual(['/workingHours/tz']);
    expect(validateWorkingHoursShape({ start: '09:00', end: '17:00' }).map((e) => e.field)).toEqual(['/workingHours/days']);
    expect(validateWorkingHoursShape({ days: [1], end: '17:00' }).map((e) => e.field)).toEqual(['/workingHours/start']);
    expect(validateWorkingHoursShape({ days: [1], start: '09:00' }).map((e) => e.field)).toEqual(['/workingHours/end']);
  });

  it('rejects days that are not integers', () => {
    expect(validateWorkingHoursShape({ ...VALID_HOURS, days: ['1'] })[0].field).toBe('/workingHours/days');
    expect(validateWorkingHoursShape({ ...VALID_HOURS, days: [1.5] })[0].field).toBe('/workingHours/days');
  });
});

describe('validateWorkingHoursDomain', () => {
  it('sorts the days and returns the hours as given', () => {
    const res = validateWorkingHoursDomain({ days: [5, 1, 3], start: '09:00', end: '17:30' });
    expect(res).toEqual({ ok: true, value: { days: [1, 3, 5], start: '09:00', end: '17:30' } });
  });

  it('accepts 24:00 as an end, and rejects it as a start', () => {
    expect(validateWorkingHoursDomain({ days: [1], start: '00:00', end: '24:00' }).ok).toBe(true);
    const res = validateWorkingHoursDomain({ days: [1], start: '24:00', end: '24:00' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.map((e) => e.field)).toContain('/workingHours/start');
  });

  it('rejects empty, duplicate and out-of-range days', () => {
    for (const days of [[], [1, 1], [0], [8]]) {
      const res = validateWorkingHoursDomain({ days, start: '09:00', end: '17:00' });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors.map((e) => e.field)).toEqual(['/workingHours/days']);
    }
  });

  it('requires start before end: equal or reversed times fail on /workingHours/end', () => {
    for (const [start, end] of [['09:00', '09:00'], ['17:00', '09:00']]) {
      const res = validateWorkingHoursDomain({ days: [1], start, end });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors.map((e) => e.field)).toContain('/workingHours/end');
    }
  });

  it('rejects malformed clock times', () => {
    const res = validateWorkingHoursDomain({ days: [1], start: '9:00', end: '24:01' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.map((e) => e.field)).toEqual(['/workingHours/start', '/workingHours/end']);
  });
});

describe('validatePatchProfileShape', () => {
  it('accepts an empty body and null clears', () => {
    expect(validatePatchProfileShape({})).toEqual([]);
    expect(validatePatchProfileShape({ departmentId: null, jobTitle: '', timeZone: null, workingHours: null })).toEqual([]);
  });

  it('rejects unknown keys and wrong types on the field', () => {
    expect(validatePatchProfileShape({ availability: 'busy' }).map((e) => e.field)).toEqual(['/availability']);
    expect(validatePatchProfileShape({ jobTitle: 7 }).map((e) => e.field)).toEqual(['/jobTitle']);
    expect(validatePatchProfileShape({ timeZone: false }).map((e) => e.field)).toEqual(['/timeZone']);
  });
});

describe('validateCreateDepartmentShape', () => {
  it('requires a name and rejects non-string parent or head ids', () => {
    expect(validateCreateDepartmentShape({}).map((e) => e.field)).toEqual(['/name']);
    expect(validateCreateDepartmentShape({ name: 'Ops', parentId: 3 }).map((e) => e.field)).toEqual(['/parentId']);
    expect(validateCreateDepartmentShape({ name: 'Ops', headId: null, parentId: null })).toEqual([]);
  });
});
