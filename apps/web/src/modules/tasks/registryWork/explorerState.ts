import type { Clause, Criteria, Explorer, Field, Grouping, Ordering, Rule } from '../workQuery/contract';
import {
  DEFAULT_COLUMNS,
  DEFAULT_FILTERS,
  type ColumnPrefs,
  type GroupKey,
  type Layout,
  type SavedView,
  type SavedViewInput,
  type SortKey,
  type WorkFilters,
} from './types';

const emptyClause = (): Clause => ({ kind: 'all', children: [] });

function cloneRule(rule: Rule): Rule {
  return { kind: 'rule', field: rule.field, op: rule.op, values: [...rule.values] };
}

function cloneClause(clause: Clause): Clause {
  const out: Clause = {
    kind: clause.kind,
    children: clause.children.map((child) => (child.kind === 'rule' ? cloneRule(child) : cloneClause(child))),
  };
  if (clause.not) out.not = true;
  return out;
}

export function cloneCriteria(criteria: Criteria): Criteria {
  return {
    where: cloneClause(criteria.where),
    order: criteria.order.map((row) => ({ field: row.field, direction: row.direction })),
  };
}

export function cloneExplorer(explorer: Explorer): Explorer {
  return {
    where: cloneClause(explorer.where ?? emptyClause()),
    order: explorer.order.map((row) => ({ field: row.field, direction: row.direction })),
    groups: explorer.groups.map((row) => ({ field: row.field, direction: row.direction, bucket: row.bucket })),
  };
}

export function cloneFilters(filters: WorkFilters): WorkFilters {
  return { ...DEFAULT_FILTERS, ...filters };
}

export function hasExplorerWhere(explorer: Explorer): boolean {
  return explorer.where.children.length > 0;
}

export function clearExplorerWhere(explorer: Explorer): Explorer {
  return { ...cloneExplorer(explorer), where: emptyClause() };
}

export function explorerWithGroups(explorer: Explorer, groups: Grouping[]): Explorer {
  return { ...cloneExplorer(explorer), groups: groups.map((row) => ({ ...row })) };
}

export function explorerWithOrder(explorer: Explorer, order: Ordering[]): Explorer {
  return { ...cloneExplorer(explorer), order: order.map((row) => ({ ...row })) };
}

const GROUP_FIELDS: Record<Exclude<GroupKey, ''>, Field> = {
  Project: 'project',
  Team: 'team',
  Assignee: 'assignee',
  Type: 'type',
  Status: 'status',
};

const FIELD_GROUPS: Partial<Record<Field, GroupKey>> = {
  project: 'Project',
  team: 'Team',
  assignee: 'Assignee',
  type: 'Type',
  status: 'Status',
};

export function groupKeyForField(field: Field): GroupKey {
  return FIELD_GROUPS[field] ?? '';
}

export function groupsFromLegacyGroup(group: GroupKey): Grouping[] {
  if (!group) return [];
  return [{ field: GROUP_FIELDS[group], direction: 'asc', bucket: 'value' }];
}

export function groupFromExplorer(groups: Grouping[]): GroupKey {
  const first = groups[0];
  return first ? groupKeyForField(first.field) : '';
}

export function sortToOrdering(sort: SortKey): Ordering | null {
  if (sort === 'Manual order') return null;
  // Urgent ranks ahead of High, Medium and Low, so priority sorts descending.
  if (sort === 'Priority') return { field: 'priority', direction: 'desc' };
  if (sort === 'Title') return { field: 'title', direction: 'asc' };
  if (sort === 'Key') return { field: 'key', direction: 'asc' };
  return { field: 'due', direction: 'asc' };
}

export function orderingToSort(ordering: Ordering | undefined): SortKey | undefined {
  if (!ordering) return undefined;
  if (ordering.field === 'priority') return 'Priority';
  if (ordering.field === 'title') return 'Title';
  if (ordering.field === 'key') return 'Key';
  if (ordering.field === 'due') return 'Due date';
  return undefined;
}

/**
 * A view saved before the explorer existed keeps its rules in `filters`, which still apply.
 * Copying them into `where` too would leave a hidden second rule when someone edits a filter.
 */
export function explorerFromLegacy(sort?: SortKey, group?: GroupKey): Explorer {
  const ordering = sort ? sortToOrdering(sort) : null;
  return {
    where: emptyClause(),
    order: ordering ? [ordering] : [],
    groups: group ? groupsFromLegacyGroup(group) : [],
  };
}

export function buildSavedViewDefinition(data: SavedViewInput): Pick<SavedView, 'filters' | 'search' | 'explorer' | 'layout' | 'columns'> {
  const filters = cloneFilters(data.filters ?? DEFAULT_FILTERS);
  const search = data.search ?? data.filters?.q ?? '';
  filters.q = search;
  const explorer = data.explorer ? cloneExplorer(data.explorer) : explorerFromLegacy(data.sort, data.group);
  return {
    filters,
    search,
    explorer,
    layout: data.layout,
    columns: { ...DEFAULT_COLUMNS, ...data.columns },
  };
}

export interface SavedViewSnapshot {
  filters: WorkFilters;
  search: string;
  explorer: Explorer;
  layout: Layout;
  columns: ColumnPrefs;
}

function snapshotProjection(data: SavedViewSnapshot): SavedViewSnapshot {
  const filters = cloneFilters(data.filters);
  const search = data.search ?? filters.q ?? '';
  filters.q = search;
  return {
    filters,
    search,
    explorer: cloneExplorer(data.explorer),
    layout: data.layout,
    columns: { ...DEFAULT_COLUMNS, ...data.columns },
  };
}

function signature(data: SavedViewSnapshot): string {
  const normalized = snapshotProjection(data);
  const columns = {} as ColumnPrefs;
  for (const key of Object.keys(DEFAULT_COLUMNS) as (keyof ColumnPrefs)[]) columns[key] = normalized.columns[key];
  return JSON.stringify({
    filters: cloneFilters(normalized.filters),
    search: normalized.search,
    explorer: normalized.explorer,
    layout: normalized.layout,
    columns,
  });
}

export function isSavedViewDirty(view: SavedView, current: SavedViewSnapshot): boolean {
  const legacy = view as SavedView & { sort?: SortKey; group?: GroupKey };
  const viewExplorer = view.explorer ?? explorerFromLegacy(legacy.sort, legacy.group);
  const viewSnapshot: SavedViewSnapshot = {
    filters: view.filters,
    search: view.search ?? view.filters?.q ?? '',
    explorer: viewExplorer,
    layout: view.layout,
    columns: view.columns,
  };
  return signature(viewSnapshot) !== signature(current);
}
