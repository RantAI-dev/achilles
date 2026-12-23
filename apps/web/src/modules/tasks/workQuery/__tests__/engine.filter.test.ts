import { describe, expect, it } from 'bun:test';
import { filterRows, parseQuery } from '../engine';
import type { Criteria, QueryContext, QueryRow } from '../contract';

const context: QueryContext = {
  userId: 'jo',
  today: '2026-12-31',
  options: {
    team: [
      { value: 'tm1', label: 'Growth team' },
      { value: 'tm2', label: 'Platform team' },
    ],
    project: [{ value: 'p1', label: 'Unified SSO' }],
    assignee: [
      { value: 'jo', label: 'Jo' },
      { value: 'kim', label: 'Kim' },
    ],
    status: [
      { value: 'todo', label: 'To do' },
      { value: 'in_progress', label: 'In progress' },
      { value: 'done', label: 'Done' },
    ],
    priority: [
      { value: 'urgent', label: 'Urgent' },
      { value: 'high', label: 'High' },
      { value: 'medium', label: 'Medium' },
      { value: 'low', label: 'Low' },
    ],
  },
  custom: [
    { field: 'cf[score]', label: 'Score', kind: 'number' },
    { field: 'cf[launch]', label: 'Launch', kind: 'date' },
    { field: 'cf[note]', label: 'Note', kind: 'text' },
  ],
};

const rows: QueryRow[] = [
  {
    id: 'a',
    values: {
      priority: 'high',
      team: 'tm1',
      project: 'p1',
      label: ['web', 'ui'],
      due: '2027-01-01',
      start: '2026-12-28',
      assignee: 'jo',
      status: 'todo',
      blocked: 'false',
      points: 0,
      text: 'Search onboarding copy',
      title: 'Onboarding',
      'cf[score]': 0,
      'cf[launch]': '2027-01-01',
      'cf[note]': 'Alpha note',
    },
  },
  {
    id: 'b',
    values: {
      priority: 'urgent',
      team: 'tm1',
      project: 'p1',
      label: ['web'],
      due: '2026-12-30',
      start: '2026-12-21',
      assignee: 'kim',
      status: 'in_progress',
      blocked: 'true',
      points: 3,
      text: 'Fix login',
      title: 'Login bug',
      'cf[score]': 5,
      'cf[launch]': '2026-12-31',
      'cf[note]': 'Beta note',
    },
  },
  {
    id: 'c',
    values: {
      priority: 'low',
      team: null,
      project: null,
      label: [],
      due: null,
      start: null,
      assignee: 'jo',
      status: 'done',
      blocked: 'false',
      points: null,
      text: null,
      title: 'Archive',
      'cf[score]': null,
      'cf[launch]': null,
      'cf[note]': '',
    },
  },
  {
    id: 'd',
    values: {
      priority: 'medium',
      team: 'tm2',
      project: null,
      label: ['api'],
      due: '2027-01-08',
      start: '2027-01-02',
      assignee: 'kim',
      status: 'in_progress',
      blocked: 'true',
      points: 8,
      text: 'API docs',
      title: 'Docs',
      'cf[score]': 2,
      'cf[launch]': '2027-01-08',
      'cf[note]': 'Gamma',
    },
  },
  {
    id: 'e',
    values: {
      priority: null,
      team: 'tm2',
      project: null,
      label: ['web', 'api'],
      due: '2026-12-31',
      start: '2026-12-31',
      assignee: null,
      status: 'todo',
      blocked: null,
      points: 1,
      text: 'Today item',
      title: 'Today',
    },
  },
];

function read(text: string): Criteria {
  const result = parseQuery(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function ids(text: string, source: QueryRow[] = rows, ctx: QueryContext = context): string[] {
  return filterRows(source, read(text), ctx).map((row) => row.id);
}

describe('Work query filtering and ordering', () => {
  it('evaluates boolean precedence, nested parentheses and negated groups', () => {
    expect(
      ids('team = "Growth team" AND priority IN (high, urgent) AND NOT (label = ui OR status = done) OR team IS EMPTY'),
    ).toEqual(['b', 'c']);
    expect(ids('priority = high OR priority = low AND label = api')).toEqual(['a']);
    expect(ids('(priority = high OR priority = low) AND team = tm1')).toEqual(['a']);
    expect(ids('NOT (status = done) AND team IS NOT EMPTY')).toEqual(['a', 'b', 'd', 'e']);
  });

  it('matches raw ids, visible option labels and normalized statuses', () => {
    expect(ids('team = tm1')).toEqual(['a', 'b']);
    expect(ids('team = "Growth team"')).toEqual(['a', 'b']);
    expect(ids('team = "growth team"')).toEqual(['a', 'b']);
    expect(ids('status = "In progress"')).toEqual(['b', 'd']);
    expect(ids('status = in_progress')).toEqual(['b', 'd']);
    expect(ids('status = "IN PROGRESS"')).toEqual(['b', 'd']);
    expect(ids('status ~ progress')).toEqual(['b', 'd']);
    expect(ids('status ~ "In progress"')).toEqual(['b', 'd']);
    expect(ids('status !~ progress')).toEqual(['a', 'c', 'e']);
  });

  it('treats positive membership as ANY and negative membership as NONE over non-empty values', () => {
    expect(ids('label IN (ui, web)')).toEqual(['a', 'b', 'e']);
    expect(ids('label = ui')).toEqual(['a']);
    expect(ids('label IN (ui, web) AND label != ui')).toEqual(['b', 'e']);
    expect(ids('label != ui')).toEqual(['b', 'd', 'e']);
    expect(ids('label NOT IN (ui, web)')).toEqual(['d']);
    expect(ids('label !~ u')).toEqual(['b', 'd', 'e']);
    expect(ids('label IS EMPTY')).toEqual(['c']);
    expect(ids('label IS NOT EMPTY')).toEqual(['a', 'b', 'd', 'e']);
    expect(ids('team != tm1')).toEqual(['d', 'e']);
    expect(ids('team NOT IN (tm1)')).toEqual(['d', 'e']);
    expect(ids('team IS EMPTY')).toEqual(['c']);
  });

  it('matches text only against row.values.text and supports case-insensitive contains', () => {
    expect(ids('text ~ "search"')).toEqual(['a']);
    expect(ids('title ~ "search"')).toEqual([]);
    expect(ids('text ~ "LOGIN"')).toEqual(['b']);
    expect(ids('text !~ login')).toEqual(['a', 'd', 'e']);
    expect(ids('text = "Fix login"')).toEqual(['b']);
    expect(ids('text = "fix login"')).toEqual([]);
    expect(ids('text IS EMPTY')).toEqual(['c']);
  });

  it('supports boolean blocked values and numeric comparisons while preserving zero', () => {
    expect(ids('blocked = true')).toEqual(['b', 'd']);
    expect(ids('blocked = false')).toEqual(['a', 'c']);
    expect(ids('blocked = 1')).toEqual(['b', 'd']);
    expect(ids('blocked != true')).toEqual(['a', 'c']);
    expect(ids('blocked IS EMPTY')).toEqual(['e']);
    expect(ids('blocked IS NOT EMPTY')).toEqual(['a', 'b', 'c', 'd']);
    expect(ids('points = 0')).toEqual(['a']);
    expect(ids('points >= 0')).toEqual(['a', 'b', 'd', 'e']);
    expect(ids('points < 3')).toEqual(['a', 'e']);
    expect(ids('points IS EMPTY')).toEqual(['c']);
    expect(ids('points IS NOT EMPTY')).toEqual(['a', 'b', 'd', 'e']);
    expect(ids('points = 0 AND points != 1')).toEqual(['a']);
    expect(ids('points IN (0, 8)')).toEqual(['a', 'd']);
    expect(ids('points NOT IN (0, 8)')).toEqual(['b', 'e']);
    expect(ids('points > 3')).toEqual(['d']);
    expect(ids('points >= 3 AND points <= 8')).toEqual(['b', 'd']);
  });

  it('resolves dynamic dates, relative values and custom fields against the supplied context', () => {
    expect(ids('due < today()')).toEqual(['b']);
    expect(ids('due <= today()')).toEqual(['b', 'e']);
    expect(ids('due > today()')).toEqual(['a', 'd']);
    expect(ids('due <= "+1d"')).toEqual(['a', 'b', 'e']);
    expect(ids('due <= +1d')).toEqual(['a', 'b', 'e']);
    expect(ids('due >= -7d')).toEqual(['a', 'b', 'd', 'e']);
    expect(ids('start >= startOfWeek()')).toEqual(['a', 'd', 'e']);
    expect(ids('start <= endOfWeek()')).toEqual(['a', 'b', 'd', 'e']);
    expect(ids('due <= endOfMonth()')).toEqual(['b', 'e']);
    expect(ids('due <= endOfWeek()')).toEqual(['a', 'b', 'e']);
    expect(ids('start >= startOfDay()')).toEqual(['d', 'e']);
    expect(ids('start <= endOfDay()')).toEqual(['a', 'b', 'e']);
    expect(ids('assignee = currentUser()')).toEqual(['a', 'c']);
    expect(ids('cf[launch] >= today()')).toEqual(['a', 'b', 'd']);
    expect(ids('cf[launch] <= today()')).toEqual(['b']);
    expect(ids('cf[score] >= 2')).toEqual(['b', 'd']);
    expect(ids('cf[score] = 0')).toEqual(['a']);
    expect(ids('cf[note] ~ alpha')).toEqual(['a']);
    expect(ids('cf[note] !~ note')).toEqual(['d']);
  });

  it('re-evaluates dynamic values on every call', () => {
    expect(ids('assignee = currentUser() AND due <= "+1d"', rows, { ...context, userId: 'kim' })).toEqual(['b']);
    expect(ids('assignee = currentUser() AND due <= "+1d"', rows, { ...context, today: '2026-12-28' })).toEqual([]);
    expect(ids('assignee = currentUser() AND due <= "+1d"', rows, { ...context, userId: 'kim', today: '2026-12-29' })).toEqual(['b']);
    expect(ids('due < today()', rows, { ...context, today: '2027-01-02' })).toEqual(['a', 'b', 'e']);
  });

  it('de-duplicates rows by id and preserves input order for ties and blank sort keys', () => {
    const duplicate = { ...rows[0]!, values: { ...rows[0]!.values, title: 'Duplicate' } };
    expect(filterRows([...rows, duplicate], read('team = tm1'), context).map((row) => row.id)).toEqual(['a', 'b']);
    const tied: QueryRow[] = [
      { id: 'x', values: { priority: 'high' } },
      { id: 'y', values: { priority: 'high' } },
      { id: 'z', values: { priority: 'high' } },
    ];
    expect(filterRows(tied, read('ORDER BY priority DESC'), context).map((row) => row.id)).toEqual(['x', 'y', 'z']);
    expect(filterRows([...tied].reverse(), read('ORDER BY priority DESC'), context).map((row) => row.id)).toEqual(['z', 'y', 'x']);
    expect(ids('ORDER BY priority DESC')).toEqual(['b', 'a', 'd', 'c', 'e']);
    expect(ids('ORDER BY priority ASC')).toEqual(['c', 'd', 'a', 'b', 'e']);
    expect(ids('ORDER BY due ASC')).toEqual(['b', 'e', 'a', 'd', 'c']);
    expect(ids('ORDER BY due DESC')).toEqual(['d', 'a', 'e', 'b', 'c']);
    expect(ids('ORDER BY priority DESC, due ASC')).toEqual(['b', 'a', 'd', 'c', 'e']);
    expect(ids('ORDER BY points DESC')).toEqual(['d', 'b', 'e', 'a', 'c']);
    expect(ids('ORDER BY points ASC')).toEqual(['a', 'e', 'b', 'd', 'c']);
    expect(ids('ORDER BY due DESC')).toEqual(filterRows(rows, read('ORDER BY due DESC'), context).map((row) => row.id));
  });

  it('does not mutate rows, criteria or context', () => {
    const inputRows = structuredClone(rows);
    const criteria = read('label != ui ORDER BY due DESC');
    const beforeCriteria = JSON.stringify(criteria);
    const beforeContext = JSON.stringify(context);
    filterRows(inputRows, criteria, context);
    expect(inputRows).toEqual(rows);
    expect(JSON.stringify(criteria)).toBe(beforeCriteria);
    expect(JSON.stringify(context)).toBe(beforeContext);
  });

  it('rejects malformed hand-built criteria rather than matching everything', () => {
    expect(() =>
      filterRows(
        rows,
        {
          where: {
            kind: 'all',
            children: [{ kind: 'rule', field: 'bogus' as never, op: '=', values: ['1'] }],
          },
          order: [],
        },
        context,
      ),
    ).toThrow();
    expect(() =>
      filterRows(
        rows,
        {
          where: { kind: 'all', children: [] },
          order: [{ field: 'bogus' as never, direction: 'asc' }],
        },
        context,
      ),
    ).toThrow();
  });
});
