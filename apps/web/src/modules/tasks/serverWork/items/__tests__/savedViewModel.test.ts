import { describe, expect, it } from 'bun:test';
import type { SavedWorkView } from '../../../../../api/clients/work/items';
import { emptyExplorer } from '../../../workQuery/contract';
import {
  buildNewWorkView,
  buildPatchWorkView,
  decodeSavedFilters,
  decodeSavedView,
  encodeSavedFilters,
  groupFromExplorer,
  groupingForWorkGroup,
  parseSavedExplorer,
} from '../savedViewModel';
import { DEFAULT_COLUMNS, DEFAULT_FILTERS, type WorkFilterState } from '../types';

const filters: WorkFilterState = {
  ...DEFAULT_FILTERS,
  q: '  onboarding ',
  projectId: '__none__',
  productId: 'prod-1',
  teamId: 'team-1',
  assigneeId: 'user-1',
  typeKey: 'bug',
  category: 'open',
  priority: 'high',
  label: 'launch',
  dueFromOn: '2026-12-01',
  dueToOn: '2026-12-31',
  blocker: 'ready',
  archive: 'include',
};

const explorer = {
  where: {
    kind: 'all' as const,
    children: [
      {
        kind: 'rule' as const,
        field: 'assignee' as const,
        op: '=' as const,
        values: ['currentUser()'],
      },
      {
        kind: 'any' as const,
        not: true,
        children: [
          { kind: 'rule' as const, field: 'due', op: '<=' as const, values: ['today()'] },
          { kind: 'rule' as const, field: 'status', op: 'IN' as const, values: ['todo', 'in_review'] },
        ],
      },
    ],
  },
  order: [{ field: 'priority' as const, direction: 'desc' as const }],
  groups: [{ field: 'team' as const, direction: 'asc' as const, bucket: 'value' as const }],
};

function savedView(overrides: Partial<SavedWorkView> = {}): SavedWorkView {
  return {
    id: 'v1',
    ownerId: 'owner-1',
    name: 'My view',
    filters: {},
    sort: 'dueOn',
    layout: 'list',
    groupBy: 'none',
    columns: [],
    schemaVersion: 1,
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('saved Work view mapping', () => {
  it('stores definitions, allowed legacy filter keys and structured explorer without results or focus', () => {
    const stored = encodeSavedFilters(filters, explorer);
    expect(stored).toEqual({
      q: 'onboarding',
      isUnassignedToProject: true,
      productId: 'prod-1',
      teamId: 'team-1',
      assigneeId: 'user-1',
      typeKey: 'bug',
      category: 'open',
      priority: 'high',
      label: 'launch',
      dueFromOn: '2026-12-01',
      dueToOn: '2026-12-31',
      isBlocked: false,
      archive: 'include',
      explorer,
    });
    expect(Object.keys(stored)).not.toContain('focusKind');
    expect(Object.keys(stored)).not.toContain('focusId');
    expect(Object.keys(stored)).not.toContain('results');
    expect(JSON.stringify(stored)).toContain('currentUser()');
    expect(JSON.stringify(stored)).toContain('today()');
    expect(JSON.stringify(stored)).not.toContain('owner-1');
  });

  it('round-trips legacy filters and explorer clauses', () => {
    const decoded = decodeSavedFilters(encodeSavedFilters(filters, explorer));
    expect(decoded.filters).toEqual({ ...filters, q: 'onboarding' });
    expect(decoded.explorer).toEqual(explorer);
    const teamOnly = decodeSavedFilters({ isUnassignedToTeam: true, isBlocked: true, archive: 'only' });
    expect(teamOnly.filters.teamId).toBe('__none__');
    expect(teamOnly.filters.blocker).toBe('blocked');
    expect(teamOnly.filters.archive).toBe('only');
    expect(teamOnly.filters.projectId).toBe('');
  });

  it('rejects malformed explorers instead of matching everything from a corrupt rule', () => {
    expect(parseSavedExplorer({ where: { kind: 'all', children: [] }, order: [], groups: [] })).toEqual(emptyExplorer());
    for (const bad of [
      null,
      { where: { kind: 'all', children: [{ kind: 'rule', field: 'x', op: 'LIKE', values: ['a'] }] }, order: [], groups: [] },
      { where: { kind: 'all', children: [] }, order: [{ field: 'due', direction: 'sideways' }], groups: [] },
      { where: { kind: 'all', children: [] }, order: [], groups: [{ field: 'team', direction: 'asc', bucket: 'forever' }] },
      { where: { kind: 'all', children: [{ kind: 'rule', field: 'team', op: '=', values: [1] }] }, order: [], groups: [] },
      { where: { kind: 'all', children: 'nope' }, order: [], groups: [] },
    ]) {
      expect(parseSavedExplorer(bad)).toBeNull();
    }
  });

  it('encodes server sort, layout, groupBy and column names for create and update', () => {
    const created = buildNewWorkView('  Board view  ', {
      filters,
      explorer,
      sort: 'Priority',
      layout: 'Board',
      columns: { start: true, priority: false, labels: true },
    });
    expect(created).toMatchObject({
      name: 'Board view',
      sort: '-priority',
      layout: 'board',
      groupBy: 'team',
      columns: ['start', 'labels'],
    });
    const patch = buildPatchWorkView(4, {
      filters,
      explorer: emptyExplorer(),
      sort: 'Title',
      layout: 'Timeline',
      columns: DEFAULT_COLUMNS,
    });
    expect(patch).toMatchObject({
      expectedVersion: 4,
      sort: 'title',
      layout: 'timeline',
      groupBy: 'none',
      columns: ['priority'],
    });
    expect(decodeSavedView(savedView({ columns: [] })).columns.priority).toBe(false);
    expect(patch.name).toBeUndefined();
  });

  it('decodes saved layout, sort, columns and falls back to legacy groupBy when explorer groups are absent', () => {
    const decoded = decodeSavedView(savedView({
      filters: { q: 'sync' } as SavedWorkView['filters'],
      sort: '-updatedAt',
      layout: 'timeline',
      groupBy: 'category',
      columns: ['priority', 'fixture', 'priority', 'labels'],
    }));
    expect(decoded.filters.q).toBe('sync');
    expect(decoded.sort).toBe('Recently updated');
    expect(decoded.layout).toBe('Timeline');
    expect(decoded.columns).toEqual({ start: false, priority: true, labels: true });
    expect(decoded.explorer.groups).toEqual([
      { field: 'status', direction: 'asc', bucket: 'value' },
    ]);
    expect(decodeSavedView(savedView({ layout: 'calendar', sort: 'weird' })).layout).toBe('List');
    expect(decodeSavedView(savedView({ layout: 'calendar', sort: 'weird' })).sort).toBe('Due date');
  });

  it('synchronizes Display group choices with Explorer groups', () => {
    expect(groupFromExplorer(explorer.groups)).toBe('Team');
    expect(groupingForWorkGroup('Status')).toEqual({
      field: 'status',
      direction: 'asc',
      bucket: 'value',
    });
    expect(groupingForWorkGroup('')).toBeNull();
    expect(encodeSavedFilters(DEFAULT_FILTERS, emptyExplorer()).explorer).toEqual(emptyExplorer());
  });

  it('refuses to store a query it cannot read back', () => {
    const order = (['due', 'priority', 'title', 'key'] as const).map((field) => ({ field, direction: 'asc' as const }));
    expect(() => encodeSavedFilters(filters, { ...explorer, order })).toThrow('too large to save');
  });
});
