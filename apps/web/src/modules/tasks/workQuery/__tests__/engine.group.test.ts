import { describe, expect, it } from 'bun:test';
import { groupRows } from '../engine';
import type { Grouping, QueryContext, QueryRow } from '../contract';

const context: QueryContext = {
  userId: 'jo',
  today: '2026-12-31',
  options: {
    team: [
      { value: 'tm1', label: 'Growth team' },
      { value: 'tm2', label: 'Platform team' },
    ],
    project: [
      { value: 'p1', label: 'Unified SSO' },
      { value: 'p2', label: 'TokenHub' },
    ],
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
  custom: [{ field: 'cf[score]', label: 'Score', kind: 'number' }],
};

const rows: QueryRow[] = [
  {
    id: 'a',
    values: {
      team: 'tm1',
      project: 'p1',
      assignee: 'jo',
      status: 'todo',
      priority: 'high',
      label: ['web', 'ui'],
      due: '2027-01-01',
      points: 3,
      'cf[score]': 2,
    },
  },
  {
    id: 'b',
    values: {
      team: 'tm1',
      project: 'p1',
      assignee: 'kim',
      status: 'in_progress',
      priority: 'urgent',
      label: ['web'],
      due: '2026-12-30',
      points: 5,
    },
  },
  {
    id: 'c',
    values: {
      team: null,
      project: null,
      assignee: null,
      status: 'done',
      priority: 'low',
      label: [],
      due: null,
      points: null,
    },
  },
  {
    id: 'd',
    values: {
      team: 'tm2',
      project: null,
      assignee: 'kim',
      status: 'in_progress',
      priority: 'medium',
      label: ['api'],
      due: '2027-01-08',
      points: 8,
    },
  },
  {
    id: 'e',
    values: {
      team: 'tm2',
      project: 'p2',
      assignee: 'jo',
      status: 'todo',
      priority: 'medium',
      label: ['web', 'api'],
      due: '2026-12-31',
      points: 1,
    },
  },
];

const by = (field: Grouping['field'], bucket: Grouping['bucket'] = 'value', direction: Grouping['direction'] = 'asc'): Grouping => ({
  field,
  bucket,
  direction,
});

const ids = (group: { rows: QueryRow[] }): string[] => group.rows.map((row) => row.id);

describe('Work query grouping', () => {
  it('uses current option names, missing labels and directional ordering', () => {
    const teams = groupRows(rows, [by('team')], context);
    expect(teams.map((group) => group.label)).toEqual(['Growth team', 'Platform team', 'No team']);
    expect(teams.map(ids)).toEqual([['a', 'b'], ['d', 'e'], ['c']]);
    expect(teams[0]!.field).toBe('team');
    expect(groupRows(rows, [by('team', 'value', 'desc')], context).map((group) => group.label)).toEqual([
      'Platform team',
      'Growth team',
      'No team',
    ]);

    const projects = groupRows(rows, [by('project')], context);
    expect(projects.map((group) => group.label)).toEqual(['TokenHub', 'Unified SSO', 'No project']);
    const assignees = groupRows(rows, [by('assignee')], context);
    expect(assignees.map((group) => group.label)).toEqual(['Jo', 'Kim', 'Unassigned']);
    const statuses = groupRows(rows, [by('status')], context);
    expect(statuses.map((group) => group.label)).toEqual(['To do', 'In progress', 'Done']);
    expect(groupRows(rows, [by('status', 'value', 'desc')], context).map((group) => group.label)).toEqual([
      'Done',
      'In progress',
      'To do',
    ]);
  });

  it('groups each multi-value entry separately and de-duplicates identities', () => {
    const labels = groupRows([...rows, rows[0]!, rows[0]!], [by('label')], context);
    expect(labels.map((group) => group.label)).toEqual(['api', 'ui', 'web', 'No label']);
    expect(labels.map(ids)).toEqual([['d', 'e'], ['a'], ['a', 'b', 'e'], ['c']]);
    const web = labels.find((group) => group.label === 'web')!;
    expect(web.rows.map((row) => row.id)).toEqual(['a', 'b', 'e']);
    expect(new Set(web.rows.map((row) => row.id)).size).toBe(web.rows.length);
  });

  it('nests two grouping levels, de-duplicates totals and caps at two fields', () => {
    const nested = groupRows(rows, [by('team'), by('label')], context);
    const growth = nested.find((group) => group.label === 'Growth team')!;
    expect(ids(growth)).toEqual(['a', 'b']);
    expect(growth.children.map((group) => group.label)).toEqual(['ui', 'web']);
    expect(ids(growth.children.find((group) => group.label === 'web')!)).toEqual(['a', 'b']);
    expect(ids(growth.children.find((group) => group.label === 'ui')!)).toEqual(['a']);
    const noTeam = nested.find((group) => group.label === 'No team')!;
    expect(noTeam.children.map((group) => group.label)).toEqual(['No label']);
    expect(ids(noTeam.children[0]!)).toEqual(['c']);

    const capped = groupRows(rows, [by('team'), by('label'), by('priority')], context);
    for (const group of capped) {
      for (const child of group.children) expect(child.children).toEqual([]);
    }
  });

  it('builds collision-free stable keys even when group names are duplicated', () => {
    const duplicateContext: QueryContext = {
      ...context,
      options: {
        ...context.options,
        team: [
          { value: 't1', label: 'Design' },
          { value: 't2', label: 'Design' },
          { value: 'a/b', label: 'Slash' },
          { value: 'a%2Fb', label: 'Encoded slash' },
        ],
      },
    };
    const duplicateRows: QueryRow[] = [
      { id: 'r1', values: { team: 't1', label: ['x'] } },
      { id: 'r2', values: { team: 't2', label: ['x'] } },
      { id: 'r3', values: { team: 'a/b', label: ['x'] } },
      { id: 'r4', values: { team: 'a%2Fb', label: ['x'] } },
    ];
    const groupings = [by('team'), by('label')];
    const first = groupRows(duplicateRows, groupings, duplicateContext);
    expect(first.map((group) => group.label)).toEqual(['Design', 'Design', 'Encoded slash', 'Slash']);
    expect(new Set(first.map((group) => group.key)).size).toBe(first.length);
    const childKeys = first.flatMap((group) => group.children.map((child) => child.key));
    expect(new Set(childKeys).size).toBe(childKeys.length);
    expect(childKeys.every((key) => key.includes('/'))).toBe(true);

    const reversed = groupRows([...duplicateRows].reverse(), groupings, duplicateContext);
    expect(reversed.map((group) => group.key).sort()).toEqual(first.map((group) => group.key).sort());
    expect(reversed.flatMap((group) => group.children.map((child) => child.key)).sort()).toEqual([...childKeys].sort());
  });

  it('sorts priority and numeric value groups with blanks last', () => {
    const priority = groupRows(rows, [by('priority', 'value', 'desc')], context);
    expect(priority.map((group) => group.label)).toEqual(['Urgent', 'High', 'Medium', 'Low']);
    expect(priority.map(ids)).toEqual([['b'], ['a'], ['d', 'e'], ['c']]);
    expect(groupRows(rows, [by('priority', 'value', 'asc')], context).map((group) => group.label)).toEqual([
      'Low',
      'Medium',
      'High',
      'Urgent',
    ]);
    const points = groupRows(rows, [by('points')], context);
    expect(points.map((group) => group.label)).toEqual(['1', '3', '5', '8', 'No points']);
    expect(points.map(ids)).toEqual([['e'], ['a'], ['b'], ['d'], ['c']]);
    const pointsDesc = groupRows(rows, [by('points', 'value', 'desc')], context);
    expect(pointsDesc.map((group) => group.label)).toEqual(['8', '5', '3', '1', 'No points']);
  });

  it('uses relative date buckets with Unscheduled last in both directions', () => {
    const dateRows: QueryRow[] = [
      { id: 'over', values: { due: '2026-12-30' } },
      { id: 'today', values: { due: '2026-12-31' } },
      { id: 'tomorrow', values: { due: '2027-01-01' } },
      { id: 'week2', values: { due: '2027-01-02' } },
      { id: 'week7', values: { due: '2027-01-07' } },
      { id: 'later', values: { due: '2027-01-08' } },
      { id: 'none', values: { due: null } },
    ];
    const asc = groupRows(dateRows, [by('due', 'relative')], context);
    expect(asc.map((group) => group.label)).toEqual([
      'Overdue',
      'Today',
      'Tomorrow',
      'Next 7 days',
      'Later',
      'Unscheduled',
    ]);
    expect(asc.map(ids)).toEqual([['over'], ['today'], ['tomorrow'], ['week2', 'week7'], ['later'], ['none']]);
    const desc = groupRows(dateRows, [by('due', 'relative', 'desc')], context);
    expect(desc.map((group) => group.label)).toEqual([
      'Later',
      'Next 7 days',
      'Tomorrow',
      'Today',
      'Overdue',
      'Unscheduled',
    ]);
  });

  it('buckets days, Monday-based weeks and months directionally', () => {
    const dateRows: QueryRow[] = [
      { id: 'sun', values: { due: '2026-12-27' } },
      { id: 'mon', values: { due: '2026-12-28' } },
      { id: 'nextSun', values: { due: '2027-01-03' } },
      { id: 'nextMon', values: { due: '2027-01-04' } },
      { id: 'none', values: { due: null } },
    ];
    const days = groupRows(dateRows, [by('due', 'day')], context);
    expect(days.map((group) => group.label)).toEqual([
      'Dec 27',
      'Dec 28',
      'Jan 3, 2027',
      'Jan 4, 2027',
      'Unscheduled',
    ]);
    const daysDesc = groupRows(dateRows, [by('due', 'day', 'desc')], context);
    expect(daysDesc.map((group) => group.label)).toEqual([
      'Jan 4, 2027',
      'Jan 3, 2027',
      'Dec 28',
      'Dec 27',
      'Unscheduled',
    ]);
    const weeks = groupRows(dateRows, [by('due', 'week')], context);
    expect(weeks.map((group) => group.label)).toEqual([
      'Week of Dec 21',
      'Week of Dec 28',
      'Week of Jan 4, 2027',
      'Unscheduled',
    ]);
    expect(ids(weeks.find((group) => group.label === 'Week of Dec 21')!)).toEqual(['sun']);
    expect(ids(weeks.find((group) => group.label === 'Week of Dec 28')!)).toEqual(['mon', 'nextSun']);
    const weeksDesc = groupRows(dateRows, [by('due', 'week', 'desc')], context);
    expect(weeksDesc.map((group) => group.label)).toEqual([
      'Week of Jan 4, 2027',
      'Week of Dec 28',
      'Week of Dec 21',
      'Unscheduled',
    ]);
    const months = groupRows(dateRows, [by('due', 'month')], context);
    expect(months.map((group) => group.label)).toEqual(['December 2026', 'January 2027', 'Unscheduled']);
    expect(ids(months[0]!)).toEqual(['sun', 'mon']);
    expect(ids(months[1]!)).toEqual(['nextSun', 'nextMon']);
  });

  it('handles custom field labels, empty inputs and never mutates its inputs', () => {
    const customRows: QueryRow[] = [
      { id: 'one', values: { 'cf[score]': 1 } },
      { id: 'none', values: {} },
    ];
    const customGroups = groupRows(customRows, [by('cf[score]')], context);
    expect(customGroups.map((group) => group.label)).toEqual(['1', 'No score']);

    const inputRows = structuredClone(rows);
    const groupings = [by('team'), by('label')];
    const beforeGroupings = JSON.stringify(groupings);
    const beforeContext = JSON.stringify(context);
    groupRows(inputRows, groupings, context);
    expect(inputRows).toEqual(rows);
    expect(JSON.stringify(groupings)).toBe(beforeGroupings);
    expect(JSON.stringify(context)).toBe(beforeContext);

    expect(groupRows([], [by('team')], context)).toEqual([]);
    expect(groupRows(rows, [], context)).toEqual([]);
  });

  it('rejects unknown grouping fields and buckets', () => {
    expect(() => groupRows(rows, [by('bogus' as never)], context)).toThrow();
    expect(() => groupRows(rows, [by('team', 'bogus' as never)], context)).toThrow();
  });
});
