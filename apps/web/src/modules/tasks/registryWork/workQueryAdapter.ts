import { isIsoDate } from '../../../lib/taskDates';
import type {
  TaskItem,
  TaskProject,
  TaskSprint,
  Team,
  UserProfile,
} from '../../../types/achilles';
import type { ProductWorkspaceState } from '../productWork/model/types';
import type { ContextKey, WorkContext } from '../workTeams/contract';
import type {
  Choice,
  FieldKind,
  QueryContext,
  QueryRow,
  RowValue,
} from '../workQuery/contract';
import type { CustomFieldType, CustomWorkType } from './types';
import { canonicalSource } from '../workQuery/engine/fields';
import { kindOf, typeOptions } from './workflow';
import { isBlocked, productIdsOf, featureIdsOf } from './workRules';

const PRODUCT_PREFIX = 'product:';

const rawProductId = (value: string): string =>
  value.startsWith(PRODUCT_PREFIX) ? value.slice(PRODUCT_PREFIX.length) : value;

const isoDateOnly = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  if (!match || !isIsoDate(match[1])) return null;
  return match[1];
};

const descriptionOf = (task: TaskItem): string =>
  (task as TaskItem & { description?: string }).description ?? task.notes ?? '';

const textOf = (task: TaskItem): string =>
  [task.key ?? '', task.title, ...(task.labels ?? []), descriptionOf(task)]
    .filter((part) => part.length > 0)
    .join(' ');

const dedupeChoices = (choices: Choice[]): Choice[] => {
  const seen = new Set<string>();
  const out: Choice[] = [];
  for (const choice of choices) {
    if (seen.has(choice.value)) continue;
    seen.add(choice.value);
    out.push({ value: choice.value, label: choice.label });
  }
  return out;
};

const STATUS_CODES: readonly [string, string][] = [
  ['triage', 'Triage'],
  ['backlog', 'Backlog'],
  ['todo', 'To do'],
  ['in_progress', 'In progress'],
  ['in_review', 'In review'],
  ['done', 'Done'],
  ['declined', 'Declined'],
];

const PRIORITY_CODES: readonly [string, string][] = [
  ['urgent', 'Urgent'],
  ['high', 'High'],
  ['medium', 'Medium'],
  ['low', 'Low'],
];

const SOURCE_CODES: readonly [string, string][] = [
  ['personal', 'Personal'],
  ['chat', 'Chat'],
  ['meetings', 'Meetings'],
  ['workspace', 'Docs'],
  ['base', 'Base'],
  ['mail', 'Mail'],
];

interface VisibleFeature {
  id: string;
  name: string;
  productKey: ContextKey;
  productId: string;
}

export interface WorkQuerySources {
  /** Authorized visible work rows, before local filters and focus. */
  items: TaskItem[];
  projects: TaskProject[];
  teams: Team[];
  users: UserProfile[];
  sprints: TaskSprint[];
  customTypes: CustomWorkType[];
  /** Authorized visible contexts from WorkTeams, including product contexts. */
  contexts: WorkContext[];
  /** Viewer-scoped product workspaces keyed by product context key. */
  workspaces: Record<string, ProductWorkspaceState | undefined>;
  inContext: (task: TaskItem, key: ContextKey) => boolean;
  productProjects?: (key: ContextKey) => string[];
  currentUserId: string;
  /** Local calendar date, resolved at the caller and never stored in a view. */
  today: string;
}

export interface WorkQueryModel {
  rows: QueryRow[];
  context: QueryContext;
  rowById: Map<string, QueryRow>;
  /** Normalized attribution per task, reused by the legacy filter panel. */
  attribution: Map<string, { productIds: string[]; featureIds: string[] }>;
}

interface TimedTask extends TaskItem {
  createdAt?: string;
  updatedAt?: string;
  created?: string;
  updated?: string;
  createdOn?: string;
  updatedOn?: string;
  createdDate?: string;
  updatedDate?: string;
}

const customKind = (type: CustomFieldType): FieldKind => type;

function customValue(value: string, kind: FieldKind): RowValue {
  if (kind === 'number') {
    const numeric = Number(value);
    return value.trim() !== '' && Number.isFinite(numeric) ? numeric : value;
  }
  if (kind === 'date') return isoDateOnly(value) ?? value;
  return value;
}

function customFieldName(name: string): `cf[${string}]` {
  return `cf[${name}]`;
}

function productMember(
  task: TaskItem,
  context: WorkContext,
  workspace: ProductWorkspaceState | undefined,
  sources: WorkQuerySources,
  featureProduct: Map<string, string>,
  extraProducts: Set<string>,
): boolean {
  const productId = rawProductId(context.key);
  if (extraProducts.has(productId)) return true;
  if (sources.inContext(task, context.key)) return true;
  if (workspace) {
    if (workspace.directTaskIds.includes(task.id)) return true;
    if ((workspace.featureLinks[task.id] ?? []).some((id) => featureProduct.get(id) === context.key)) {
      return true;
    }
    const linked = sources.productProjects?.(context.key) ?? [];
    if (task.projectId && linked.includes(task.projectId)) {
      const scope = workspace.projectScopes?.[task.projectId];
      if (!scope || scope.mode === 'all' || scope.itemIds.includes(task.id)) return true;
    }
    return false;
  }
  if (task.projectId && (sources.productProjects?.(context.key) ?? []).includes(task.projectId)) return true;
  return false;
}

export function buildWorkQuery(sources: WorkQuerySources): WorkQueryModel {
  const productContexts = sources.contexts.filter(
    (context): context is WorkContext & { key: `product:${string}` } =>
      context.key.startsWith(PRODUCT_PREFIX),
  );
  const visibleProducts = new Map<string, WorkContext>();
  const productChoices: Choice[] = [];
  for (const context of productContexts) {
    const id = rawProductId(context.key);
    if (!visibleProducts.has(id)) {
      visibleProducts.set(id, context);
      productChoices.push({ value: id, label: context.name });
    }
  }

  const featureRecords: VisibleFeature[] = [];
  const featureProduct = new Map<string, string>();
  const seenFeatures = new Set<string>();
  for (const context of productContexts) {
    const productId = rawProductId(context.key);
    const state = sources.workspaces[context.key] ?? sources.workspaces[productId];
    if (!state) continue;
    for (const feature of state.features) {
      if (seenFeatures.has(feature.id)) continue;
      seenFeatures.add(feature.id);
      featureRecords.push({ id: feature.id, name: feature.name, productKey: context.key, productId });
      featureProduct.set(feature.id, context.key);
    }
  }
  const featureChoices = featureRecords.map((feature) => ({ value: feature.id, label: feature.name }));

  const projectChoices = dedupeChoices(sources.projects.map((project) => ({ value: project.id, label: project.name })));
  const visibleProjectIds = new Set(sources.projects.map((project) => project.id));
  const teamChoices = dedupeChoices(sources.teams.map((team) => ({ value: team.id, label: team.name })));
  const userChoices = dedupeChoices(sources.users.map((user) => ({ value: user.id, label: user.name })));
  const sprintChoices = dedupeChoices(
    sources.sprints
      .filter((sprint) => !sprint.projectId || visibleProjectIds.has(sprint.projectId))
      .map((sprint) => ({ value: sprint.id, label: sprint.name })),
  );

  const typeLabels = new Map<string, string>();
  for (const option of typeOptions(sources.customTypes)) {
    const kind = kindOf({ issueType: option.issueType, workType: option.workType });
    typeLabels.set(kind.toLowerCase(), kind);
  }
  for (const item of sources.items) {
    const kind = kindOf(item);
    if (!typeLabels.has(kind.toLowerCase())) typeLabels.set(kind.toLowerCase(), kind);
  }
  const typeChoices = [...typeLabels.entries()].map(([value, label]) => ({ value, label }));

  const customKinds = new Map<string, FieldKind>();
  for (const custom of sources.customTypes) {
    if (custom.field) customKinds.set(custom.field.label, customKind(custom.field.type));
  }
  for (const item of sources.items) {
    for (const name of Object.keys(item.customFields ?? {})) {
      if (!customKinds.has(name)) customKinds.set(name, 'text');
    }
  }

  const labelSet = new Set<string>();
  for (const item of sources.items) for (const label of item.labels ?? []) labelSet.add(label);
  const labelChoices = [...labelSet]
    .sort((a, b) => a.localeCompare(b))
    .map((label) => ({ value: label, label }));
  const parentChoices = dedupeChoices(
    sources.items.map((item) => ({ value: item.id, label: item.key ?? item.title })),
  );

  const options: QueryContext['options'] = {
    project: projectChoices,
    product: productChoices,
    feature: featureChoices,
    team: teamChoices,
    assignee: userChoices,
    reporter: userChoices,
    status: STATUS_CODES.map(([value, label]) => ({ value, label })),
    priority: PRIORITY_CODES.map(([value, label]) => ({ value, label })),
    type: dedupeChoices(typeChoices),
    label: labelChoices,
    parent: parentChoices,
    sprint: sprintChoices,
    source: SOURCE_CODES.map(([value, label]) => ({ value, label })),
    blocked: [
      { value: 'true', label: 'Blocked' },
      { value: 'false', label: 'Ready' },
    ],
  };

  const context: QueryContext = {
    userId: sources.currentUserId,
    today: sources.today,
    options,
    custom: [...customKinds.entries()].map(([name, kind]) => ({
      field: customFieldName(name),
      label: name,
      kind,
    })),
  };

  const rows: QueryRow[] = [];
  const rowById = new Map<string, QueryRow>();
  const attribution = new Map<string, { productIds: string[]; featureIds: string[] }>();
  for (const task of sources.items) {
    const extrasFeatureIds = new Set(featureIdsOf(task));
    const extraProducts = new Set(productIdsOf(task).map(rawProductId));
    const productIds: string[] = [];
    for (const contextRow of productContexts) {
      const productId = rawProductId(contextRow.key);
      const workspace = sources.workspaces[contextRow.key] ?? sources.workspaces[productId];
      if (productMember(task, contextRow, workspace, sources, featureProduct, extraProducts)) {
        productIds.push(productId);
      }
    }
    const uniqueProducts = [...new Set(productIds)];

    const featureIds = featureRecords
      .filter((feature) => {
        if (extrasFeatureIds.has(feature.id)) return true;
        const workspace = sources.workspaces[feature.productKey] ?? sources.workspaces[feature.productId];
        return !!workspace?.featureLinks[task.id]?.includes(feature.id);
      })
      .map((feature) => feature.id);
    const uniqueFeatures = [...new Set(featureIds)];

    const timed = task as TimedTask;
    const activityDates = (task.activityLog ?? [])
      .map((entry) => isoDateOnly(entry.timestamp))
      .filter((value): value is string => value !== null);
    const created =
      isoDateOnly(timed.createdAt ?? timed.created ?? timed.createdOn ?? timed.createdDate) ??
      activityDates[0] ??
      null;
    const updated =
      isoDateOnly(timed.updatedAt ?? timed.updated ?? timed.updatedOn ?? timed.updatedDate) ??
      activityDates[activityDates.length - 1] ??
      null;
    const rawPoints = task.storyPoints as unknown;
    const numericPoints =
      typeof rawPoints === 'number'
        ? rawPoints
        : typeof rawPoints === 'string' && rawPoints.trim() !== ''
          ? Number(rawPoints)
          : Number.NaN;
    const points = Number.isFinite(numericPoints) ? numericPoints : null;
    const blocked = isBlocked(task, sources.items) ? 'true' : 'false';

    const values: QueryRow['values'] = {
      text: textOf(task),
      key: task.key ?? null,
      title: task.title,
      description: descriptionOf(task),
      project: task.projectId || null,
      product: uniqueProducts,
      feature: uniqueFeatures,
      team: task.teamId || null,
      assignee: task.assigneeId || null,
      reporter: task.reporterId || null,
      status: task.status ?? 'todo',
      priority: String(task.priority ?? 'medium').toLowerCase(),
      type: kindOf(task).toLowerCase(),
      label: task.labels ? [...task.labels] : [],
      parent: task.parentId || null,
      sprint: task.sprintId || null,
      source: canonicalSource(task.sourceType),
      blocked,
      points,
      start: isoDateOnly(task.startDate),
      due: isoDateOnly(task.dueDate),
      publish: isoDateOnly(task.publishDate),
      created,
      updated,
    };
    for (const [name, raw] of Object.entries(task.customFields ?? {})) {
      values[customFieldName(name)] = customValue(raw, customKinds.get(name) ?? 'text');
    }

    const row: QueryRow = { id: task.id, values };
    rows.push(row);
    rowById.set(task.id, row);
    attribution.set(task.id, { productIds: uniqueProducts, featureIds: uniqueFeatures });
  }

  return { rows, context, rowById, attribution };
}

/** Legacy basic filter matching uses the same authorized attribution as the Explorer. */
export function legacyFilterLookup(model: WorkQueryModel): (task: TaskItem) => { productIds: string[]; featureIds: string[] } | undefined {
  return (task: TaskItem) => model.attribution.get(task.id);
}

