import type { TaskIssueType, TaskPriority, TaskStatus } from '../../../types/achilles';
import type { Explorer } from '../workQuery/contract';

export type Layout = 'List' | 'Board' | 'Timeline';
export type GroupKey = '' | 'Project' | 'Team' | 'Assignee' | 'Type' | 'Status';
export type SortKey = 'Manual order' | 'Due date' | 'Priority' | 'Title' | 'Key';
export type ArchiveFilter = 'hide' | 'include' | 'only';

export interface WorkFilters {
  q: string;
  product: string;
  feature: string;
  project: string;
  team: string;
  assignee: string;
  type: string;
  status: string;
  priority: string;
  sprint: string;
  archive: ArchiveFilter;
  source: string;
  label: string;
  dueFrom: string;
  dueTo: string;
  blocker: string;
}

export const DEFAULT_FILTERS: WorkFilters = {
  q: '',
  product: '',
  feature: '',
  project: '',
  team: '',
  assignee: '',
  type: '',
  status: '',
  priority: '',
  sprint: '',
  archive: 'hide',
  source: '',
  label: '',
  dueFrom: '',
  dueTo: '',
  blocker: '',
};

export interface ColumnPrefs {
  start: boolean;
  priority: boolean;
  points: boolean;
  labels: boolean;
  source: boolean;
  customFields: boolean;
}

export const DEFAULT_COLUMNS: ColumnPrefs = {
  start: false,
  priority: true,
  points: false,
  labels: false,
  source: false,
  customFields: false,
};

export interface SavedView {
  id: string;
  ownerId: string;
  name: string;
  /** Legacy basic filters, including full-text q. */
  filters: WorkFilters;
  /** Full-text search stored separately from the AST and basic panel. */
  search: string;
  /** Whole Explorer AST: where, order and groups. Plain data only. */
  explorer: Explorer;
  layout: Layout;
  columns: ColumnPrefs;
}

/** New callers pass the explorer; legacy callers may still pass sort/group only. */
export interface SavedViewInput {
  layout: Layout;
  columns: ColumnPrefs;
  explorer?: Explorer;
  search?: string;
  filters?: WorkFilters;
  sort?: SortKey;
  group?: GroupKey;
}

export type CustomFieldType = 'text' | 'number' | 'date';

export interface CustomFieldSpec {
  label: string;
  type: CustomFieldType;
}

export interface CustomWorkType {
  name: string;
  field: CustomFieldSpec | null;
  stages: [string, string, string, string];
}

export interface TypeOption {
  name: string;
  issueType: TaskIssueType;
  workType?: string;
  custom?: CustomWorkType;
}

export interface CreateDraft {
  title: string;
  typeName: string;
  projectId: string;
  parentId: string;
  teamId: string;
  assigneeId: string;
  priority: TaskPriority;
  status: TaskStatus;
  startDate: string;
  dueDate: string;
  notes: string;
  acceptance: string;
  labels: string;
  publishDate: string;
  channel: string;
  environment: string;
  severity: string;
  stepsToReproduce: string;
  account: string;
  seats: string;
  customValue: string;
  repeat: '' | 'weekly' | 'monthly';
}

export interface SurfaceContext {
  focus: import('../workTeams/contract').ContextKey | null;
  inContext: import('../workSurface').WorkSurface['inContext'];
}
