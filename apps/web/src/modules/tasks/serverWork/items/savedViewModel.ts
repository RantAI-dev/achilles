import { isExplorer } from '../../workQuery/validation';
import type {
  NewWorkView,
  PatchWorkView,
  SavedWorkView,
} from '../../../../api/clients/work/items';
import {
  emptyExplorer,
  type Explorer,
  type Field,
  type Grouping,
} from '../../workQuery/contract';
import {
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

export function parseSavedExplorer(raw: unknown): Explorer | null {
  return isExplorer(raw) ? structuredClone(raw) : null;
}

/** Saving an empty query in place of an invalid one would lose the rules without telling anyone. */
export class InvalidExplorerError extends Error {
  constructor() {
    super('This search is too large to save. Remove some rules or shorten its values.');
  }
}

/** Stores definitions only: never evaluated dates, resolved actor IDs or global focus. */
export function encodeExplorer(explorer: Explorer): Explorer {
  const valid = parseSavedExplorer(explorer);
  if (!valid) throw new InvalidExplorerError();
  return valid;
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
  if (filters.assigneeId === '__none__') stored.isUnassigned = true;
  else if (filters.assigneeId) stored.assigneeId = filters.assigneeId;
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
  filters.assigneeId = storedBoolean(stored.isUnassigned)
    ? '__none__'
    : storedString(stored.assigneeId);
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
  // The view lists every column it shows, so one it leaves out stays off whatever the default is.
  const columns: ColumnPrefs = { start: false, priority: false, labels: false };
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
