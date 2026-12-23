import { describe, expect, it } from 'bun:test';
import { activeChips, quickActive, removeRuleAtPath, toggleQuick } from '../ui/queryModel';
import { filterRows, formatQuery, groupRows, parseQuery } from '../engine';
import type { Criteria, QueryContext, QueryRow } from '../contract';

const context: QueryContext = {
  userId: 'jo', today: '2026-12-31', options: { team: [{ value: 'tm1', label: 'Growth team' }] },
};
const rows: QueryRow[] = [
  { id: 'a', values: { priority: 'high', team: 'tm1', label: ['web', 'ui'], due: '2027-01-01', assignee: 'jo', status: 'todo' } },
  { id: 'b', values: { priority: 'urgent', team: 'tm1', label: ['web'], due: '2026-12-30', assignee: 'kim', status: 'in_progress' } },
  { id: 'c', values: { priority: 'low', team: null, label: [], due: null, assignee: 'jo', status: 'done' } },
];

function read(text: string): Criteria {
  const parsed = parseQuery(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}
const ids = (text: string, ctx = context) => filterRows(rows, read(text), ctx).map(row => row.id);

describe('Work query acceptance', () => {
  it('keeps boolean precedence, quoted choices and membership across a text round trip', () => {
    const query = 'team = "Growth team" AND priority IN (high, urgent) AND NOT (label = ui OR status = done) OR team IS EMPTY';
    expect(ids(query)).toEqual(['b', 'c']);
    expect(ids(formatQuery(read(query)))).toEqual(['b', 'c']);
    expect(ids('label IN (ui, web) AND label != ui')).toEqual(['b']);
  });
  it('resolves dynamic dates and currentUser on every use, including year ends', () => {
    const query = 'assignee = currentUser() AND due <= "+1d"';
    expect(ids(query)).toEqual(['a']);
    expect(ids(query, { ...context, today: '2026-12-28' })).toEqual([]);
    expect(ids(query, { ...context, userId: 'kim' })).toEqual(['b']);
    expect(ids('due < today()')).toEqual(['b']);
  });
  it('orders by urgency, with nulls last, even when descending', () => {
    expect(ids('ORDER BY priority DESC, due ASC')).toEqual(['b', 'a', 'c']);
    expect(ids('ORDER BY due DESC')).toEqual(['a', 'b', 'c']);
  });
  it('keeps a single identity across overlapping groups and shows missing values', () => {
    const grouped = groupRows([...rows, rows[0]!], [
      { field: 'team', direction: 'asc', bucket: 'value' },
      { field: 'label', direction: 'asc', bucket: 'value' },
    ], context);
    const growth = grouped.find(group => group.label === 'Growth team')!;
    expect(growth.rows.map(row => row.id)).toEqual(['a', 'b']);
    expect(growth.children.map(group => group.label).sort()).toEqual(['ui', 'web']);
    expect(grouped.find(group => group.label === 'No team')?.rows[0]?.id).toBe('c');
  });
  it('rejects invalid or abusive input instead of matching everything', () => {
    for (const text of ['x = 1', 'status IN ()', 'team =', 'team = "oops', 'label = web garbage', '('.repeat(2000)]) {
      expect(parseQuery(text).ok).toBe(false);
    }
  });
});

describe('advanced search across both registries', () => {
  it('keeps OR and NOT intact when a quick filter matches a nested rule', () => {
    for (const text of ['assignee = jo OR priority = urgent', 'NOT (assignee = jo AND priority = high)']) {
      const initial = { ...read(text), groups: [] };
      expect(quickActive(initial, 'mine', context)).toBe(false);
      expect(activeChips(initial, context).quick.mine).toBe(false);
      const withMine = toggleQuick(initial, 'mine', context);
      expect(filterRows(rows, withMine, context)).toEqual(
        filterRows(rows, initial, context).filter(row => row.values.assignee === context.userId),
      );
      expect(filterRows(rows, toggleQuick(withMine, 'mine', context), context))
        .toEqual(filterRows(rows, initial, context));
    }
  });

  it('deleting the last term of an OR group restores an unfiltered list', () => {
    const base = read('priority = low OR priority = urgent');
    const where = removeRuleAtPath(removeRuleAtPath(base.where, [0]), [0]);
    expect(filterRows(rows, { where, order: [] }, context)).toHaveLength(rows.length);
  });

  it('sorts actors by visible names and keeps equal names in the original order', () => {
    const options = { assignee: [{ value: 'jo', label: 'Zoe' }, { value: 'kim', label: 'Al' }] };
    expect(filterRows(rows, read('ORDER BY assignee ASC'), { ...context, options }).map(r => r.id))
      .toEqual(['b', 'a', 'c']);
  });

  it('rejects an unpersistable order or a field inherited from Object', () => {
    for (const text of ['ORDER BY key, points, due, priority', 'ORDER BY due, due DESC', 'constructor = 1']) {
      expect(parseQuery(text).ok).toBe(false);
    }
  });

  it('reads docs and workspace as one source in either registry', () => {
    const sourceRows: QueryRow[] = [
      { id: 'demo', values: { source: 'docs' } },
      { id: 'server', values: { source: ['workspace'] } },
      { id: 'mail', values: { source: ['mail'] } },
    ];
    for (const text of ['source = docs', 'source = workspace', 'source IN (Docs)']) {
      expect(filterRows(sourceRows, read(text), context).map(r => r.id)).toEqual(['demo', 'server']);
    }
    expect(filterRows(sourceRows, read('source != docs'), context).map(r => r.id)).toEqual(['mail']);
  });

  it('matches display names in any case and every person who shares a name', () => {
    const options = { assignee: [
      { value: 'jo', label: 'Sam Lee' }, { value: 'kim', label: 'Sam Lee' }, { value: 'x', label: 'jo' },
    ] };
    const people = [{ id: '1', values: { assignee: 'jo' } }, { id: '2', values: { assignee: 'kim' } }, { id: '3', values: { assignee: 'x' } }] as QueryRow[];
    const run = (text: string) => filterRows(people, read(text), { ...context, options }).map(r => r.id);
    expect(run('assignee = "sam lee"')).toEqual(['1', '2']);
    // An exact ID wins over someone whose display name happens to equal it.
    expect(run('assignee = jo')).toEqual(['1']);
  });
});
