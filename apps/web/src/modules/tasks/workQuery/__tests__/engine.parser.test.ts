import { describe, expect, it } from 'bun:test';
import { formatQuery, parseQuery } from '../engine';
import type { Clause, Criteria, Rule } from '../contract';

function parsed(text: string): Criteria {
  const result = parseQuery(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function roundTrip(text: string): Criteria {
  return parsed(formatQuery(parsed(text)));
}

describe('Work query parser and formatter', () => {
  it('applies NOT > AND > OR precedence and keeps nested groups', () => {
    const criteria = parsed(
      'priority = high OR team = tm1 AND NOT (label = ui OR status = done)',
    );
    expect(criteria.where).toEqual({
      kind: 'any',
      children: [
        { kind: 'rule', field: 'priority', op: '=', values: ['high'] },
        {
          kind: 'all',
          children: [
            { kind: 'rule', field: 'team', op: '=', values: ['tm1'] },
            {
              kind: 'any',
              not: true,
              children: [
                { kind: 'rule', field: 'label', op: '=', values: ['ui'] },
                { kind: 'rule', field: 'status', op: '=', values: ['done'] },
              ],
            },
          ],
        },
      ],
    });
  });

  it('is case-insensitive for keywords and resolves field aliases', () => {
    const criteria = parsed(
      'Summary ~ "Hello" and ISSUETYPE in (bug, task) and labels not in ("ui", web) ' +
        'and dueDate is not empty order by dueDate desc, Priority asc',
    );
    expect(criteria.where.kind).toBe('all');
    const rules = criteria.where.children as Rule[];
    expect(rules.map((rule) => [rule.field, rule.op, rule.values])).toEqual([
      ['title', '~', ['Hello']],
      ['type', 'IN', ['bug', 'task']],
      ['label', 'NOT IN', ['ui', 'web']],
      ['due', 'IS NOT EMPTY', []],
    ]);
    expect(criteria.order).toEqual([
      { field: 'due', direction: 'desc' },
      { field: 'priority', direction: 'asc' },
    ]);
  });

  it('parses every operator, quoted escape, dynamic value and custom field', () => {
    const queries = [
      'text ~ "Hello world"',
      'title !~ "draft"',
      'points >= 0 AND points < 10',
      'blocked = true',
      'cf["Story Points"] >= 3',
      'cf[estimate] IS NOT EMPTY',
      'start <= today() AND due >= endOfWeek()',
      'assignee = currentUser()',
      'due <= "+1d"',
      'due >= -7d',
      'label IN (ui, "web app") AND NOT (label = ui)',
      'title = "say \\"hi\\"\\n"',
      "title = 'single quoted'",
      'ORDER BY priority DESC, due ASC',
      'ORDER BY due',
      '',
    ];
    for (const query of queries) {
      const criteria = parsed(query);
      expect(parsed(formatQuery(criteria))).toEqual(criteria);
    }
  });

  it('parses all dynamic date functions and relative values', () => {
    const criteria = parsed(
      'due >= startOfWeek() AND due <= endOfWeek() AND start >= startOfMonth() ' +
        'AND start <= endOfMonth() AND created >= startOfDay() AND updated <= endOfDay() ' +
        'AND publish <= "+1w" AND due >= -1m AND created <= +1y',
    );
    expect(criteria.where.kind).toBe('all');
    expect((criteria.where.children as Rule[]).map((rule) => rule.values[0])).toEqual([
      'startOfWeek()',
      'endOfWeek()',
      'startOfMonth()',
      'endOfMonth()',
      'startOfDay()',
      'endOfDay()',
      '+1w',
      '-1m',
      '+1y',
    ]);
  });

  it('round-trips hand-built contract ASTs including negated groups and multi-value rules', () => {
    const rule = (field: Rule['field'], op: Rule['op'], values: string[] = []): Rule => ({
      kind: 'rule',
      field,
      op,
      values,
    });
    const cases: Criteria[] = [
      { where: { kind: 'all', children: [] }, order: [] },
      {
        where: { kind: 'all', children: [] },
        order: [{ field: 'due', direction: 'asc' }],
      },
      {
        where: {
          kind: 'any',
          not: true,
          children: [rule('label', '=', ['ui']), rule('status', '=', ['done'])],
        },
        order: [],
      },
      {
        where: {
          kind: 'all',
          children: [
            rule('team', 'IN', ['tm1', 'Growth team']),
            {
              kind: 'any',
              children: [
                rule('due', '<=', ['today()']),
                rule('points', '=', ['0']),
              ],
            },
          ],
        },
        order: [{ field: 'priority', direction: 'desc' }],
      },
      {
        where: {
          kind: 'all',
          children: [
            rule('cf[custom field]', '=', ['a"b\nc']),
            rule('cf[plain]', 'IS EMPTY'),
            rule('title', '=', ['AND']),
            rule('label', '=', ['a', 'b']),
            rule('blocked', '!=', ['false']),
          ],
        },
        order: [],
      },
    ];
    for (const criteria of cases) {
      expect(parsed(formatQuery(criteria))).toEqual(criteria);
    }
  });

  it('formats negated groups as NOT (...) and preserves operator keywords', () => {
    const criteria = parsed('NOT (team = tm1 OR status = done)');
    const formatted = formatQuery(criteria);
    expect(formatted).toBe('NOT (team = tm1 OR status = done)');
    expect(parsed(formatted)).toEqual(criteria);
  });

  it('reports helpful errors with positions instead of matching everything', () => {
    const cases: Array<[string, string]> = [
      ['x = 1', 'Unknown field'],
      ['status IN ()', 'at least one value'],
      ['team =', 'Expected a value'],
      ['team = "oops', 'Unterminated string'],
      ['label = web garbage', 'Unexpected token'],
      ['(', 'Expected a field'],
      ['team IS', 'Expected EMPTY'],
      ['team IS NOT', 'Expected EMPTY'],
      ['team IN (a,)', 'Expected a value'],
      ['team IN (a b)', 'Expected "," or ")"'],
      ['team = foo()', 'Unknown function'],
      ['due = "not-a-date"', 'Invalid date'],
      ['points >= nope', 'Invalid number'],
      ['blocked = maybe', 'Invalid boolean'],
      ['cf[] = x', 'Custom field'],
      ['title = AND', 'Unexpected keyword'],
      ['ORDER BY', 'Expected a field'],
      ['ORDER BY x', 'Unknown field'],
      ['team = a ORDER BY', 'Expected a field'],
      ['team = a ORDER BY due UP', 'Unexpected token'],
      ['team = a ORDER BY due,', 'Expected a field'],
      ['team NOT status = done', 'Expected IN after NOT'],
      ['team = (a, b', 'Expected "," or ")"'],
      ['team = a AND', 'Expected a field'],
      ['team = a)', 'Unexpected token'],
    ];
    for (const [text, fragment] of cases) {
      const result = parseQuery(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain(fragment);
        expect(result.error).toContain(`position ${result.position}`);
        expect(result.position).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('bounds deep, long and large queries', () => {
    const huge = '('.repeat(2000);
    const deep = `${'NOT '.repeat(1000)}status = done`;
    const long = `title = "${'a'.repeat(9000)}"`;
    const manyValues = `status IN (${Array.from({ length: 201 }, (_, i) => `v${i}`).join(', ')})`;
    const manyRules = Array.from({ length: 501 }, (_, i) => `title = t${i}`).join(' AND ');
    for (const text of [huge, deep, long, manyValues, manyRules]) {
      const result = parseQuery(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.position).toBeGreaterThanOrEqual(0);
        expect(result.error.length).toBeGreaterThan(0);
      }
    }
    const nonString = parseQuery(null as unknown as string);
    expect(nonString.ok).toBe(false);
  });

  it('does not mutate the AST when formatting', () => {
    const criteria = parsed('NOT (label = ui OR status = done) ORDER BY priority DESC');
    const before = JSON.stringify(criteria);
    formatQuery(criteria);
    expect(JSON.stringify(criteria)).toBe(before);
  });

  it('exposes the contract engine signature', () => {
    const criteria = parsed('team = tm1');
    const clause: Clause = criteria.where;
    expect(clause.kind).toBe('all');
  });
});
