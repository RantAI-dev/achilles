import type {
  NewWorkView,
  PatchWorkView,
  SavedWorkView,
} from '../../../../api/clients/work/items';
import {
  emptyExplorer,
  type Clause,
  type Explorer,
  type Field,
  type Grouping,
  type Operator,
  type Ordering,
  type Rule,
} from '../../workQuery/contract';
import {
  DEFAULT_COLUMNS,
  DEFAULT_FILTERS,
  sortFromParam,
  sortToParam,
  type ColumnPrefs,
  type WorkFilterState,
  type WorkGroup,
  type WorkLayout,
  type WorkSort,
} from './types';

export interface WorkViewDefinition {
  filters: WorkFilterState;
  explorer: Explorer;
  sort: WorkSort;
  layout: WorkLayout;
  columns: ColumnPrefs;
}

const OPERATORS: readonly Operator[] = [
  '=', '!=', 'IN', 'NOT IN', '~', '!~', '<', '>', '<=', '>=', 'IS EMPTY', 'IS NOT EMPTY',
];
const BUCKETS: readonly Grouping['bucket'][] = ['value', 'day', 'week', 'month', 'relative'];
const LAYOUTS: readonly WorkLayout[] = ['List', 'Board', 'Timeline'];

export const WORK_GROUP_FIELDS: Record<Exclude<WorkGroup, ''>, Field> = {
  Project: 'project',
  Team: 'team',
  Assignee: 'assignee',
  Type: 'type',
  Status: 'status',
};

const FIELD_WORK_GROUP: Record<string, WorkGroup> = {
  project: 'Project',
  team: 'Team',
  assignee: 'Assignee',
  type: 'Type',
  status: 'Status',
  category: 'Status',
};

const GROUP_BY_FIELDS: Record<string, Field> = {
  project: 'project',
  team: 'team',
  assignee: 'assignee',
  type: 'type',
  status: 'status',
  category: 'status',
  priority: 'priority',
  product: 'product',
};

export function groupFromExplorer(groups: readonly Grouping[]): WorkGroup {
  const first = groups[0];
  if (!first) return '';
  return FIELD_WORK_GROUP[first.field] ?? '';
}

export function groupingForWorkGroup(group: WorkGroup): Grouping | null {
  if (!group) return null;
  return { field: WORK_GROUP_FIELDS[group], direction: 'asc', bucket: 'value' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeRule(raw: unknown): Rule | null {
  if (!isRecord(raw) || raw.kind !== 'rule') return null;
  if (typeof raw.field !== 'string' || raw.field.trim() === '') return null;
  if (typeof raw.op !== 'string' || !OPERATORS.includes(raw.op as Operator)) return null;
  if (!Array.isArray(raw.values) || !raw.values.every((value) => typeof value === 'string')) return null;
  return {
    kind: 'rule',
    field: raw.field as Field,
    op: raw.op as Operator,
    values: [...raw.values],
  };
}

function sanitizeClause(raw: unknown, depth = 0): Clause | null {
  if (depth > 32 || !isRecord(raw)) return null;
  if (raw.kind !== 'all' && raw.kind !== 'any') return null;
  if (!Array.isArray(raw.children) || raw.children.length > 200) return null;
  const children: (Rule | Clause)[] = [];
  for (const child of raw.children) {
    if (isRecord(child) && (child.kind === 'rule' || child.kind === 'all' || child.kind === 'any')) {
      const parsed = child.kind === 'rule' ? sanitizeRule(child) : sanitizeClause(child, depth + 1);
      if (!parsed) return null;
      children.push(parsed);
    } else {
      return null;
    }
  }
  const clause: Clause = { kind: raw.kind, children };
  if (raw.not === true) clause.not = true;
  else if (raw.not !== undefined && raw.not !== false) return null;
  return clause;
}

function sanitizeOrdering(raw: unknown): Ordering | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.field !== 'string' || raw.field.trim() === '') return null;
  if (raw.direction !== 'asc' && raw.direction !== 'desc') return null;
  return { field: raw.field as Field, direction: raw.direction };
}

function sanitizeGrouping(raw: unknown): Grouping | null {
  const ordering = sanitizeOrdering(raw);
  if (!ordering || !isRecord(raw)) return null;
  if (typeof raw.bucket !== 'string' || !BUCKETS.includes(raw.bucket as Grouping['bucket'])) return null;
  return { ...ordering, bucket: raw.bucket as Grouping['bucket'] };
}

/** Defensive read of the structured explorer saved in a view; malformed input is ignored. */
export function parseSavedExplorer(raw: unknown): Explorer | null {
  if (!isRecord(raw)) return null;
  const where = sanitizeClause(raw.where);
  if (!where) return null;
  if (!Array.isArray(raw.order) || !Array.isArray(raw.groups)) return null;
  if (raw.order.length > 20 || raw.groups.length > 5) return null;
  const order: Ordering[] = [];
  for (const entry of raw.order) {
    const parsed = sanitizeOrdering(entry);
    if (!parsed) return null;
    order.push(parsed);
  }
  const groups: Grouping[] = [];
  for (const entry of raw.groups) {
    const parsed = sanitizeGrouping(entry);
    if (!parsed) return null;
    groups.push(parsed);
  }
  return { where, order, groups };
}

/** Stores definitions only: never evaluated dates, resolved actor IDs or global focus. */
export function encodeExplorer(explorer: Explorer): Explorer {
  return parseSavedExplorer(explorer) ?? emptyExplorer();
}

export function encodeSavedFilters(
  filters: WorkFilterState,
  explorer: Explorer,
): Record<string, unknown> {
  const stored: Record<string, unknown> = {};
  const q = filters.q.trim();
  if (q) stored.q = q;
  if (filters.projectId === '__none__') stored.isUnassignedToProject = true;
  else if (filters.projectId) stored.projectId = filters.projectId;
  if (filters.productId) stored.productId = filters.productId;
  if (filters.teamId === '__none__') stored.isUnassignedToTeam = true;
  else if (filters.teamId) stored.teamId = filters.teamId;
  if (filters.assigneeId) stored.assigneeId = filters.assigneeId;
  if (filters.typeKey) stored.typeKey = filters.typeKey;
  if (filters.category) stored.category = filters.category;
  if (filters.priority) stored.priority = filters.priority;
  if (filters.label.trim()) stored.label = filters.label.trim();
  if (filters.dueFromOn) stored.dueFromOn = filters.dueFromOn;
  if (filters.dueToOn) stored.dueToOn = filters.dueToOn;
  if (filters.blocker === 'blocked') stored.isBlocked = true;
  else if (filters.blocker === 'ready') stored.isBlocked = false;
  if (filters.archive !== 'exclude') stored.archive = filters.archive;
  stored.explorer = encodeExplorer(explorer);
  return stored;
}

function storedString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value.find((entry) => typeof entry === 'string');
    return typeof first === 'string' ? first : '';
  }
  return '';
}

function storedBoolean(value: unknown): boolean {
  return value === true || value === 'true';
}

export function decodeSavedFilters(raw: unknown): { filters: WorkFilterState; explorer: Explorer } {
  const stored = isRecord(raw) ? raw : {};
  const filters: WorkFilterState = { ...DEFAULT_FILTERS };
  filters.q = storedString(stored.q);
  filters.productId = storedString(stored.productId);
  filters.projectId = storedBoolean(stored.isUnassignedToProject)
    ? '__none__'
    : storedString(stored.projectId);
  filters.teamId = storedBoolean(stored.isUnassignedToTeam)
    ? '__none__'
    : storedString(stored.teamId);
  filters.assigneeId = storedString(stored.assigneeId);
  filters.typeKey = storedString(stored.typeKey);
  filters.category = storedString(stored.category);
  filters.priority = storedString(stored.priority);
  filters.label = storedString(stored.label);
  filters.dueFromOn = storedString(stored.dueFromOn);
  filters.dueToOn = storedString(stored.dueToOn);
  if (stored.isBlocked === true || stored.isBlocked === 'true') filters.blocker = 'blocked';
  else if (stored.isBlocked === false || stored.isBlocked === 'false') filters.blocker = 'ready';
  const archive = storedString(stored.archive);
  if (archive === 'include' || archive === 'only' || archive === 'exclude') filters.archive = archive;
  const explorer = parseSavedExplorer(stored.explorer) ?? emptyExplorer();
  return { filters, explorer };
}

export function encodeSavedLayout(layout: WorkLayout): string {
  return layout.toLowerCase();
}

export function decodeSavedLayout(raw: string): WorkLayout {
  const match = LAYOUTS.find((layout) => layout.toLowerCase() === raw.trim().toLowerCase());
  return match ?? 'List';
}

export function encodeSavedGroupBy(explorer: Explorer, group: WorkGroup): string {
  if (explorer.groups.length > 0) {
    const field = explorer.groups[0]!.field;
    const mapped = Object.entries(WORK_GROUP_FIELDS).find(([, value]) => value === field)?.[0];
    if (mapped) return mapped.toLowerCase();
    if (field === 'priority' || field === 'product') return field;
    return 'none';
  }
  return group ? group.toLowerCase() : 'none';
}

export function decodeSavedGroupBy(raw: string | null | undefined): WorkGroup {
  if (!raw) return '';
  return FIELD_WORK_GROUP[raw.trim().toLowerCase()] ?? '';
}

export function decodeSavedGrouping(raw: string | null | undefined): Grouping | null {
  if (!raw) return null;
  const field = GROUP_BY_FIELDS[raw.trim().toLowerCase()];
  if (!field) return null;
  return { field, direction: 'asc', bucket: 'value' };
}

export function encodeSavedColumns(columns: ColumnPrefs): string[] {
  const names: string[] = [];
  if (columns.start) names.push('start');
  if (columns.priority) names.push('priority');
  if (columns.labels) names.push('labels');
  return names;
}

export function decodeSavedColumns(raw: readonly string[]): ColumnPrefs {
  const columns: ColumnPrefs = { ...DEFAULT_COLUMNS };
  for (const entry of raw) {
    if (entry === 'start') columns.start = true;
    else if (entry === 'priority') columns.priority = true;
    else if (entry === 'labels') columns.labels = true;
  }
  return columns;
}

export function buildNewWorkView(name: string, definition: WorkViewDefinition): NewWorkView {
  const filters = encodeSavedFilters(definition.filters, definition.explorer);
  return {
    name: name.trim(),
    filters: filters as unknown as NewWorkView['filters'],
    sort: sortToParam(definition.sort),
    layout: encodeSavedLayout(definition.layout),
    groupBy: encodeSavedGroupBy(definition.explorer, groupFromExplorer(definition.explorer.groups)),
    columns: encodeSavedColumns(definition.columns),
  };
}

export function buildPatchWorkView(
  expectedVersion: number,
  definition: WorkViewDefinition,
  name?: string,
): PatchWorkView {
  const filters = encodeSavedFilters(definition.filters, definition.explorer);
  const patch: PatchWorkView = {
    expectedVersion,
    filters: filters as unknown as NonNullable<PatchWorkView['filters']>,
    sort: sortToParam(definition.sort),
    layout: encodeSavedLayout(definition.layout),
    groupBy: encodeSavedGroupBy(definition.explorer, groupFromExplorer(definition.explorer.groups)),
    columns: encodeSavedColumns(definition.columns),
  };
  if (name !== undefined) patch.name = name.trim();
  return patch;
}

export function decodeSavedView(view: SavedWorkView): WorkViewDefinition {
  const { filters, explorer } = decodeSavedFilters(view.filters);
  const fromColumn = decodeSavedGrouping(view.groupBy);
  const resolvedExplorer = explorer.groups.length > 0 || !fromColumn
    ? explorer
    : { ...explorer, groups: [fromColumn] };
  return {
    filters,
    explorer: resolvedExplorer,
    sort: sortFromParam(view.sort),
    layout: decodeSavedLayout(view.layout),
    columns: decodeSavedColumns(view.columns),
  };
}
