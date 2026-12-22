import { describe, expect, it } from 'bun:test';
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
