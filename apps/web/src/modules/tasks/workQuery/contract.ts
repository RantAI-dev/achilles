import type { ReactNode } from 'react';

export const FIELD_TITLES = {
  text: 'Text', key: 'Key', title: 'Title', description: 'Description', project: 'Project',
  product: 'Product', feature: 'Feature', team: 'Team', assignee: 'Assignee', reporter: 'Reporter',
  status: 'Status', priority: 'Priority', type: 'Type', label: 'Label', parent: 'Parent',
  sprint: 'Sprint', source: 'Source', blocked: 'Blocked', points: 'Points', start: 'Start date',
  due: 'Due date', publish: 'Publish date', created: 'Created', updated: 'Updated',
} as const;

export type Field = keyof typeof FIELD_TITLES | `cf[${string}]`;
export type FieldKind = 'choice' | 'date' | 'number' | 'text';
export type Operator = '=' | '!=' | 'IN' | 'NOT IN' | '~' | '!~' | '<' | '>' | '<=' | '>=' | 'IS EMPTY' | 'IS NOT EMPTY';
export interface Rule {
  kind: 'rule';
  field: Field;
  op: Operator;
  values: string[];
}
export interface Clause {
  kind: 'all' | 'any';
  not?: boolean;
  children: (Rule | Clause)[];
}
export interface Ordering { field: Field; direction: 'asc' | 'desc' }
export interface Criteria { where: Clause; order: Ordering[] }
export type Bucket = 'value' | 'day' | 'week' | 'month' | 'relative';
export interface Grouping extends Ordering { bucket: Bucket }
export interface Explorer extends Criteria { groups: Grouping[] }
export const emptyExplorer = (): Explorer => ({ where: { kind: 'all', children: [] }, order: [], groups: [] });

export type RowValue = string | string[] | number | null;
export interface QueryRow {
  id: string;
  values: Partial<Record<Field, RowValue>>;
}
export interface Choice { value: string; label: string }
export interface QueryContext {
  userId: string;
  /** Local calendar date (YYYY-MM-DD). Never persist the evaluated value of today() in a view. */
  today: string;
  /** Only authorized choices. Query terms may use IDs or current display labels. */
  options: Partial<Record<Field, Choice[]>>;
  custom?: { field: `cf[${string}]`; label: string; kind: FieldKind }[];
}
export interface RowGroup {
  key: string;
  label: string;
  field: Field;
  rows: QueryRow[];
  children: RowGroup[];
}
export type QueryParseResult = { ok: true; value: Criteria } | { ok: false; error: string; position: number };
export interface QueryEngine {
  parseQuery: (text: string) => QueryParseResult;
  formatQuery: (criteria: Criteria) => string;
  filterRows: (rows: QueryRow[], criteria: Criteria, context: QueryContext) => QueryRow[];
  groupRows: (rows: QueryRow[], groups: Grouping[], context: QueryContext) => RowGroup[];
}
export interface ExplorerControlsProps {
  value: Explorer;
  onChange: (value: Explorer) => void;
  context: QueryContext;
  /** Authorized rows before applying the explorer. Used to suggest values. */
  rows: QueryRow[];
  /** Load the remaining pages for an option picker when needed. */
  onExplore?: () => void;
  loading?: boolean;
}
export interface GroupedResultsProps {
  /** Already filtered and sorted. A leaf renders once with its ordered rows. */
  rows: QueryRow[];
  groups: Grouping[];
  context: QueryContext;
  children: (rows: QueryRow[], label?: string) => ReactNode;
}

/** Populated on the paged registry response only, after projecting current ACLs. */
export interface WorkFacets {
  products: Choice[];
  features: Choice[];
  sprints: Choice[];
  sources: string[];
  description: string;
  fields: Record<string, unknown>;
}

export function fieldKind(field: Field, context?: QueryContext): FieldKind {
  if (field.startsWith('cf[')) return context?.custom?.find(c => c.field === field)?.kind ?? 'text';
  if (['start', 'due', 'publish', 'created', 'updated'].includes(field)) return 'date';
  if (field === 'points') return 'number';
  if (['key', 'text', 'title', 'description'].includes(field)) return 'text';
  return 'choice';
}

export const hasCriteria = (query: Explorer) =>
  !!(query.where.children.length || query.order.length || query.groups.length);

export const localDay = (now = new Date()) =>
  [String(now.getFullYear()).padStart(4, '0'), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')].join('-');
