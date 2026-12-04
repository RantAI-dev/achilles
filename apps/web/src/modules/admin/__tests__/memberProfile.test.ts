import { describe, expect, test } from 'bun:test';
import {
  TIME_ZONES,
  buildProfilePatch,
  draftFromValues,
  endTimeError,
  startTimeError,
  validateProfileDraft,
  type ProfileDraft,
} from '../memberProfile';

const hours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
const initial: ProfileDraft = draftFromValues({
  departmentId: 'dept-1',
  jobTitle: 'Engineer',
  timeZone: 'Asia/Jakarta',
  workingHours: hours,
});

describe('buildProfilePatch', () => {
  test('an unchanged draft sends nothing, so the server sees a no-op', () => {
    expect(buildProfilePatch(initial, { ...initial })).toEqual({});
  });

  test('sends only the keys that changed', () => {
    expect(buildProfilePatch(initial, { ...initial, jobTitle: 'Staff Engineer' })).toEqual({ jobTitle: 'Staff Engineer' });
  });

  test('clearing a field sends null, except the job title which is sent as an empty string', () => {
    expect(buildProfilePatch(initial, { ...initial, departmentId: null, timeZone: null, workingHours: null })).toEqual({
      departmentId: null,
      timeZone: null,
      workingHours: null,
    });
    expect(buildProfilePatch(initial, { ...initial, jobTitle: '   ' })).toEqual({ jobTitle: '' });
  });

  test('trims the job title and compares it trimmed', () => {
    expect(buildProfilePatch(initial, { ...initial, jobTitle: '  Engineer  ' })).toEqual({});
  });

  test('working hours with the same values in another day order are unchanged', () => {
    const shuffled = { ...initial, workingHours: { days: [5, 4, 3, 2, 1], start: '09:00', end: '18:00' } };
    expect(buildProfilePatch(initial, shuffled)).toEqual({});
  });

  test('changed working hours are sent with the days sorted ascending', () => {
    const next = { ...initial, workingHours: { days: [7, 1], start: '10:00', end: '24:00' } };
    expect(buildProfilePatch(initial, next)).toEqual({ workingHours: { days: [1, 7], start: '10:00', end: '24:00' } });
  });

  test('setting an unset department and hours from nothing sends the new values', () => {
    const empty = draftFromValues(undefined);
    expect(buildProfilePatch(empty, { ...empty, departmentId: 'dept-2', timeZone: 'UTC' })).toEqual({
      departmentId: 'dept-2',
      timeZone: 'UTC',
    });
  });
});

describe('validateProfileDraft', () => {
  test('a valid draft has no errors', () => {
    expect(validateProfileDraft(initial)).toEqual({});
  });

  test('a job title over 120 characters is a /jobTitle error', () => {
    expect(Object.keys(validateProfileDraft({ ...initial, jobTitle: 'x'.repeat(121) }))).toEqual(['/jobTitle']);
    expect(validateProfileDraft({ ...initial, jobTitle: 'x'.repeat(120) })).toEqual({});
  });

  test('a time zone not in the committed list is a /timeZone error', () => {
    expect(TIME_ZONES).toContain('Asia/Jakarta');
    expect(Object.keys(validateProfileDraft({ ...initial, timeZone: 'Mars/Olympus' }))).toEqual(['/timeZone']);
  });

  test('the working hours rules map to their own field paths', () => {
    const at = (workingHours: ProfileDraft['workingHours']) => validateProfileDraft({ ...initial, workingHours });
    expect(Object.keys(at({ days: [], start: '09:00', end: '17:00' }))).toEqual(['/workingHours/days']);
    expect(Object.keys(at({ days: [1], start: '9:00', end: '17:00' }))).toEqual(['/workingHours/start']);
    expect(Object.keys(at({ days: [1], start: '24:00', end: '24:00' }))).toEqual(['/workingHours/start']);
    expect(Object.keys(at({ days: [1], start: '09:00', end: '24:01' }))).toEqual(['/workingHours/end']);
    expect(Object.keys(at({ days: [1], start: '17:00', end: '09:00' }))).toEqual(['/workingHours/end']);
    expect(Object.keys(at({ days: [1], start: '09:00', end: '09:00' }))).toEqual(['/workingHours/end']);
  });

  test('a day with a 24:00 end is valid', () => {
    expect(validateProfileDraft({ ...initial, workingHours: { days: [1], start: '20:00', end: '24:00' } })).toEqual({});
  });
});

describe('time field checks', () => {
  test('start rejects 24:00 and one-digit hours; end accepts 24:00 only in addition to HH:MM', () => {
    expect(startTimeError('09:30')).toBeNull();
    expect(startTimeError('24:00')).not.toBeNull();
    expect(startTimeError('9:30')).not.toBeNull();
    expect(endTimeError('24:00')).toBeNull();
    expect(endTimeError('18:00')).toBeNull();
    expect(endTimeError('24:30')).not.toBeNull();
  });
});
