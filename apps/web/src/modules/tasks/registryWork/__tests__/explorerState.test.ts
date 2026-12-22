import { describe, expect, it } from 'bun:test';
import type { Explorer } from '../../workQuery/contract';
import { emptyExplorer } from '../../workQuery/contract';
import { DEFAULT_COLUMNS, DEFAULT_FILTERS, type SavedView, type SavedViewInput } from '../types';
import {
  buildSavedViewDefinition,
  clearExplorerWhere,
  cloneExplorer,
  explorerFromLegacy,
  explorerWithGroups,
  explorerWithOrder,
  groupFromExplorer,
  groupsFromLegacyGroup,
  hasExplorerWhere,
  isSavedViewDirty,
  orderingToSort,
  sortToOrdering,
} from '../explorerState';
import { createSavedView } from '../workRules';

const explorer = (): Explorer => ({
  where: {
    kind: 'all',
    children: [
      {
        kind: 'any',
        not: true,
        children: [
          { kind: 'rule', field: 'status', op: '=', values: ['done'] },
          { kind: 'rule', field: 'blocked', op: '=', values: ['true'] },
        ],
      },
    ],
  },
  order: [
    { field: 'priority', direction: 'desc' },
    { field: 'due', direction: 'asc' },
  ],
  groups: [{ field: 'team', direction: 'asc', bucket: 'value' }],
});

const data = (over: Partial<SavedViewInput> = {}): SavedViewInput => ({
  filters: { ...DEFAULT_FILTERS, q: 'sso', project: 'p1' },
  search: 'sso',
  explorer: explorer(),
  layout: 'Board',
  columns: { ...DEFAULT_COLUMNS, labels: true },
  ...over,
});

describe('Explorer state and saved views', () => {
  it('clones plain query data without focus, rows or evaluated dates', () => {
    const source = explorer();
    const cloned = cloneExplorer(source);
    expect(cloned).toEqual(source);
    expect(cloned).not.toBe(source);
    expect(cloned.where).not.toBe(source.where);
    expect(cloned.order[0]).not.toBe(source.order[0]);
    expect(clearExplorerWhere(cloned).where.children).toEqual([]);
    expect(clearExplorerWhere(cloned).order).toEqual(source.order);
    expect(hasExplorerWhere(source)).toBe(true);
    expect(hasExplorerWhere(clearExplorerWhere(source))).toBe(false);

    const definition = buildSavedViewDefinition(data());
    const serialized = JSON.stringify(definition);
    expect(serialized).not.toContain('focus');
    expect(serialized).not.toContain('rows');
    expect(serialized).not.toContain('today');
    expect(JSON.parse(serialized)).toEqual(definition);
    (definition.explorer.order[0]!.direction as string) = 'asc';
    expect(source.order[0]!.direction).toBe('desc');
  });

  it('keeps sync helpers plain and maps legacy sort and group both ways', () => {
    expect(sortToOrdering('Due date')).toEqual({ field: 'due', direction: 'asc' });
    expect(sortToOrdering('Priority')).toEqual({ field: 'priority', direction: 'desc' });
    expect(sortToOrdering('Title')).toEqual({ field: 'title', direction: 'asc' });
    expect(sortToOrdering('Key')).toEqual({ field: 'key', direction: 'asc' });
    expect(orderingToSort({ field: 'priority', direction: 'desc' })).toBe('Priority');
    expect(orderingToSort({ field: 'status', direction: 'asc' })).toBeUndefined();
    expect(groupsFromLegacyGroup('Team')).toEqual([{ field: 'team', direction: 'asc', bucket: 'value' }]);
    expect(groupsFromLegacyGroup('')).toEqual([]);
    expect(groupFromExplorer(groupsFromLegacyGroup('Status'))).toBe('Status');
    expect(groupFromExplorer([])).toBe('');
    const base = emptyExplorer();
    const grouped = explorerWithGroups(base, groupsFromLegacyGroup('Project'));
    expect(explorerWithOrder(grouped, [sortToOrdering('Priority')])).toEqual({
      where: { kind: 'all', children: [] },
      order: [{ field: 'priority', direction: 'desc' }],
      groups: [{ field: 'project', direction: 'asc', bucket: 'value' }],
    });
    expect(base.groups).toEqual([]);
  });

  it('converts legacy saved view inputs into a full Explorer definition', () => {
    const legacy = buildSavedViewDefinition({
      filters: { ...DEFAULT_FILTERS, q: 'mine', project: '__none__', product: 'product:ach', blocker: 'blocked' },
      sort: 'Priority',
      group: 'Team',
      layout: 'Timeline',
      columns: { ...DEFAULT_COLUMNS, points: true },
    });
    expect(legacy.search).toBe('mine');
    expect(legacy.filters.q).toBe('mine');
    expect(legacy.explorer.order).toEqual([{ field: 'priority', direction: 'desc' }]);
    expect(legacy.explorer.groups).toEqual([{ field: 'team', direction: 'asc', bucket: 'value' }]);
    expect(legacy.explorer.where.children).toContainEqual({ kind: 'rule', field: 'project', op: 'IS EMPTY', values: [] });
    expect(legacy.explorer.where.children).toContainEqual({ kind: 'rule', field: 'product', op: '=', values: ['ach'] });
    expect(legacy.explorer.where.children).toContainEqual({ kind: 'rule', field: 'blocked', op: '=', values: ['true'] });
    expect(legacy.layout).toBe('Timeline');
    expect(legacy.columns.points).toBe(true);
    expect(explorerFromLegacy({ ...DEFAULT_FILTERS }, undefined, undefined).where.children).toEqual([]);
  });

  it('creates, updates and scopes saved views by owner with whole query definitions', () => {
    const first = createSavedView([], 'u1', '', 'Board view', data());
    expect(first.error).toBeNull();
    expect(first.views).toHaveLength(1);
    const view = first.views[0]!;
    expect(Object.keys(view).sort()).toEqual([
      'columns',
      'explorer',
      'filters',
      'id',
      'layout',
      'name',
      'ownerId',
      'search',
    ]);
    expect(view.ownerId).toBe('u1');
    expect(view.search).toBe('sso');
    expect(view.explorer).toEqual(explorer());
    expect(view.layout).toBe('Board');
    expect(view.columns.labels).toBe(true);
    expect(createSavedView(first.views, 'u1', '', 'board view', data()).error).toBe('Use a unique name.');
    const other = createSavedView(first.views, 'u2', '', 'Board view', data());
    expect(other.error).toBeNull();
    expect(other.views).toHaveLength(2);
    expect(createSavedView(first.views, 'u1', '', ' ', data()).error).toBe('Enter a name for this view.');

    const updatedExplorer: Explorer = {
      where: { kind: 'all', children: [{ kind: 'rule', field: 'type', op: '=', values: ['bug'] }] },
      order: [{ field: 'due', direction: 'desc' }],
      groups: groupsFromLegacyGroup('Assignee'),
    };
    const updated = createSavedView(other.views, 'u1', first.id, 'Board view', data({
      explorer: updatedExplorer,
      search: 'bugs',
      filters: { ...DEFAULT_FILTERS, q: 'bugs' },
      layout: 'List',
      columns: { ...DEFAULT_COLUMNS },
    }));
    expect(updated.error).toBeNull();
    expect(updated.id).toBe(first.id);
    const row = updated.views.find((entry) => entry.id === first.id) as SavedView;
    expect(row.ownerId).toBe('u1');
    expect(row.explorer).toEqual(updatedExplorer);
    expect(row.search).toBe('bugs');
    expect(row.layout).toBe('List');
    expect(updated.views.find((entry) => entry.ownerId === 'u2')).toBeTruthy();
    const created = createSavedView(updated.views, 'u1', first.id, 'Other', data());
    expect(created.error).toBeNull();
    expect(createSavedView(created.views, 'u1', '', 'Other', data()).error).toBe('Use a unique name.');
    expect(first.views[0]!.explorer).toEqual(explorer());
  });

  it('detects dirty state across filters, search, order, grouping, layout and columns', () => {
    const view = createSavedView([], 'u1', '', 'Mine', data()).views[0]!;
    const current = {
      filters: { ...view.filters },
      search: view.search,
      explorer: cloneExplorer(view.explorer),
      layout: view.layout,
      columns: { ...view.columns },
    };
    expect(isSavedViewDirty(view, current)).toBe(false);
    expect(isSavedViewDirty(view, { ...current, search: 'changed' })).toBe(true);
    expect(isSavedViewDirty(view, { ...current, filters: { ...current.filters, project: '' } })).toBe(true);
    expect(isSavedViewDirty(view, { ...current, explorer: { ...current.explorer, order: [] } })).toBe(true);
    expect(isSavedViewDirty(view, { ...current, explorer: explorerWithGroups(current.explorer, []) })).toBe(true);
    expect(isSavedViewDirty(view, { ...current, layout: 'Timeline' })).toBe(true);
    expect(isSavedViewDirty(view, { ...current, columns: { ...current.columns, labels: false } })).toBe(true);
  });
});
