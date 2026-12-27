import { describe, expect, it } from 'bun:test';
import {
  addDaysIso,
  compareByDueDate,
  formatDateRange,
  formatTaskDueDate,
  getTaskDateBucket,
  isTaskDueToday,
  isTaskOverdue,
  normalizeTaskDate,
  WORKSPACE_TODAY_ISO,
} from '../taskDates';

// WORKSPACE_TODAY_ISO is pinned to 2026-12-01 (Tuesday) so every assertion below is deterministic.

describe('WORKSPACE_TODAY_ISO', () => {
  it('is the pinned workspace reference date', () => {
    expect(WORKSPACE_TODAY_ISO).toBe('2026-12-01');
  });
});

describe('normalizeTaskDate', () => {
  it('returns ISO dates unchanged, including surrounding whitespace trimmed', () => {
    expect(normalizeTaskDate('2026-12-04')).toBe('2026-12-04');
    expect(normalizeTaskDate('  2026-12-04  ')).toBe('2026-12-04');
  });

  it('rejects ISO-shaped strings that are not real calendar dates', () => {
    expect(normalizeTaskDate('2026-02-30')).toBe('');
    expect(normalizeTaskDate('2026-13-01')).toBe('');
  });

  it('resolves relative words against the workspace date', () => {
    expect(normalizeTaskDate('today')).toBe('2026-12-01');
    expect(normalizeTaskDate('tomorrow')).toBe('2026-12-02');
    expect(normalizeTaskDate('yesterday')).toBe('2026-11-30');
  });

  it('parses legacy month-day strings in the workspace year', () => {
    expect(normalizeTaskDate('Dec 4')).toBe('2026-12-04');
    expect(normalizeTaskDate('Thu, Dec 3')).toBe('2026-12-03');
    expect(normalizeTaskDate('Sept 9')).toBe('2026-09-09');
  });

  it('keeps an explicit year in legacy strings', () => {
    expect(normalizeTaskDate('Jan 5, 2027')).toBe('2027-01-05');
  });

  it('returns an empty string for placeholder labels and missing values', () => {
    for (const placeholder of ['Triage', 'Backlog', 'No due date', 'Unscheduled']) {
      expect(normalizeTaskDate(placeholder)).toBe('');
    }
    expect(normalizeTaskDate('')).toBe('');
    expect(normalizeTaskDate(undefined)).toBe('');
    expect(normalizeTaskDate('someday')).toBe('');
  });
});

describe('addDaysIso', () => {
  it('moves forward across a year boundary', () => {
    expect(addDaysIso('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('moves backward across a month boundary', () => {
    expect(addDaysIso('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('respects leap years', () => {
    expect(addDaysIso('2028-02-28', 1)).toBe('2028-02-29');
  });

  it('falls back to the workspace date when the base is invalid', () => {
    expect(addDaysIso('not-a-date', 3)).toBe('2026-12-04');
  });
});

describe('isTaskOverdue', () => {
  it('flags a task due before today', () => {
    expect(isTaskOverdue('2026-11-30')).toBe(true);
  });

  it('does not flag a task due today or later', () => {
    expect(isTaskOverdue('2026-12-01')).toBe(false);
    expect(isTaskOverdue('2026-12-05')).toBe(false);
  });

  it('never flags a completed, done or declined task', () => {
    expect(isTaskOverdue('2026-11-30', true)).toBe(false);
    expect(isTaskOverdue('2026-11-30', false, 'done')).toBe(false);
    expect(isTaskOverdue('2026-11-30', false, 'declined')).toBe(false);
  });

  it('still flags an overdue task in an open status', () => {
    expect(isTaskOverdue('2026-11-30', false, 'in_progress')).toBe(true);
  });

  it('returns false when there is no parseable due date', () => {
    expect(isTaskOverdue(undefined)).toBe(false);
    expect(isTaskOverdue('Backlog')).toBe(false);
  });
});

describe('isTaskDueToday', () => {
  it('is true only for a task due on the workspace date', () => {
    expect(isTaskDueToday('2026-12-01')).toBe(true);
    expect(isTaskDueToday('today')).toBe(true);
    expect(isTaskDueToday('2026-12-02')).toBe(false);
    expect(isTaskDueToday('2026-11-30')).toBe(false);
  });

  it('is false for a completed task due today', () => {
    expect(isTaskDueToday('2026-12-01', true)).toBe(false);
    expect(isTaskDueToday('2026-12-01', false, 'done')).toBe(false);
  });

  it('is false when there is no due date', () => {
    expect(isTaskDueToday(undefined)).toBe(false);
  });
});

describe('getTaskDateBucket', () => {
  it('buckets open tasks as overdue, today or upcoming', () => {
    expect(getTaskDateBucket('2026-11-20')).toBe('overdue');
    expect(getTaskDateBucket('2026-12-01')).toBe('today');
    expect(getTaskDateBucket('2026-12-10')).toBe('upcoming');
  });

  it('treats a task with no due date as upcoming', () => {
    expect(getTaskDateBucket(undefined)).toBe('upcoming');
    expect(getTaskDateBucket('Triage')).toBe('upcoming');
  });

  it('never buckets a completed past task as overdue', () => {
    expect(getTaskDateBucket('2026-11-20', true)).toBe('upcoming');
    expect(getTaskDateBucket('2026-11-20', false, 'done')).toBe('upcoming');
  });

  it('keeps a completed task due today in the today bucket', () => {
    expect(getTaskDateBucket('2026-12-01', true)).toBe('today');
  });
});

describe('compareByDueDate', () => {
  it('orders earlier due dates first', () => {
    const early = { dueDate: '2026-12-01' };
    const late = { dueDate: '2026-12-05' };
    expect(compareByDueDate(early, late)).toBeLessThan(0);
    expect(compareByDueDate(late, early)).toBeGreaterThan(0);
  });

  it('returns zero for equal or two missing due dates', () => {
    expect(compareByDueDate({ dueDate: '2026-12-01' }, { dueDate: '2026-12-01' })).toBe(0);
    expect(compareByDueDate({}, {})).toBe(0);
  });

  it('sorts tasks without a due date after dated tasks', () => {
    expect(compareByDueDate({}, { dueDate: '2026-12-01' })).toBe(1);
    expect(compareByDueDate({ dueDate: '2026-12-01' }, {})).toBe(-1);
  });

  it('produces an ascending list with undefined dates last when used with sort', () => {
    const tasks = [
      { id: 'c', dueDate: '2026-12-09' },
      { id: 'none' },
      { id: 'a', dueDate: '2026-11-01' },
      { id: 'b', dueDate: '2026-12-01' },
    ];
    expect(tasks.sort(compareByDueDate).map((t) => t.id)).toEqual(['a', 'b', 'c', 'none']);
  });
});

describe('formatTaskDueDate and formatDateRange reference year', () => {
  it('uses options.todayIso year for server dates while keeping demo defaults on the demo year', () => {
    // From 2027, current-year dates omit the year and 2026 dates include it.
    expect(formatTaskDueDate('2027-02-10', { todayIso: '2027-01-15' })).toBe('Feb 10');
    expect(formatTaskDueDate('2026-12-20', { completed: true, todayIso: '2027-01-15' })).toBe('Dec 20, 2026');
    expect(formatTaskDueDate('2026-12-20', { todayIso: '2027-01-15' })).toBe('Dec 20, 2026');

    // Demo mode (no todayIso) stays anchored to WORKSPACE_TODAY_ISO (2026).
    expect(formatTaskDueDate('2026-12-10')).toBe('Dec 10');
    expect(formatTaskDueDate('2027-01-10')).toBe('Jan 10, 2027');

    // formatDateRange honors the supplied todayIso year as well.
    expect(formatDateRange('2027-01-10', '2027-01-20', '2027-01-15')).toBe('Jan 10 – Jan 20');
    expect(formatDateRange('2026-12-10', '2026-12-20', '2027-01-15')).toBe('Dec 10 – Dec 20, 2026');
    expect(formatDateRange('2027-02-01', undefined, '2027-01-15')).toBe('Starts Feb 1');
    expect(formatDateRange(undefined, '2026-12-15', '2027-01-15')).toBe('Due Dec 15, 2026');
    expect(formatDateRange('2026-12-01', '2026-12-14')).toBe('Dec 1 – Dec 14');
  });
});
