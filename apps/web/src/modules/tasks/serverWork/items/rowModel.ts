import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import type {
  Choice,
  Field,
  FieldKind,
  QueryContext,
  QueryRow,
  RowValue,
  WorkFacets,
} from '../../workQuery/contract';
import type { PersonOption } from './people';
import { statusLabel, typeLabel } from './labels';
import { NAME_UNAVAILABLE } from '../unknownName';

export type SummaryWithFacets = WorkItemSummary & { facets?: WorkFacets | null };

export interface QueryLookups {
  projects: readonly WorkProject[];
  products: readonly WorkProduct[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  /** What a choice says for a person the directory does not resolve, in place of the raw id. */
  unknownName?: string;
}

const SOURCE_LABELS: Record<string, string> = {
  personal: 'Personal', chat: 'Chat', meetings: 'Meetings', calendar: 'Calendar',
  workspace: 'Docs', base: 'Base', mail: 'Mail',
};

const STATUS_VALUES = ['todo', 'in_progress', 'in_review', 'done', 'declined'] as const;
const PRIORITY_VALUES = ['low', 'medium', 'high', 'urgent'] as const;

function normalizeStatus(category: string): string {
  if (category === 'in_progress' || category === 'in_review' || category === 'done' || category === 'declined') {
    return category;
  }
  // Backlog, triage and todo share the query stage used by saved views.
  return 'todo';
}

function toScalar(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

function unwrapFacetValue(raw: unknown): unknown {
  if (
    raw !== null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'value' in raw
  ) {
    return (raw as { value: unknown }).value;
  }
  return raw;
}

function normalizeRowValue(raw: unknown, kind: FieldKind): RowValue {
  const unwrapped = unwrapFacetValue(raw);
  if (unwrapped === null || unwrapped === undefined) return null;
  if (Array.isArray(unwrapped)) {
    if (unwrapped.length === 0) return [];
    return unwrapped
      .map((entry) => {
        const value = unwrapFacetValue(entry);
        if (value === null || value === undefined) return null;
        if (typeof value === 'string') return value;
        if (typeof value === 'number') return String(value);
        if (typeof value === 'boolean') return value ? 'true' : 'false';
        return null;
      })
      .filter((entry): entry is string => entry !== null);
  }
  if (kind === 'number') {
    if (typeof unwrapped === 'number' && Number.isFinite(unwrapped)) return unwrapped;
    if (typeof unwrapped === 'string') {
      const parsed = Number(unwrapped);
      return unwrapped.trim() !== '' && Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }
  if (typeof unwrapped === 'number') return Number.isFinite(unwrapped) ? unwrapped : null;
  if (typeof unwrapped === 'boolean') return unwrapped ? 'true' : 'false';
  if (typeof unwrapped === 'string') return unwrapped;
  return null;
}

function inferKind(raw: unknown): FieldKind {
  const value = unwrapFacetValue(raw);
  if (typeof value === 'number') return 'number';
  if (Array.isArray(value)) {
    const first = unwrapFacetValue(value[0]);
    if (typeof first === 'number') return 'number';
    return 'choice';
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return 'date';
  return 'text';
}

function choicesFrom(raw: unknown): Choice[] {
  if (!Array.isArray(raw)) return [];
  const choices: Choice[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' || typeof entry === 'number') {
      choices.push({ value: String(entry), label: String(entry) });
      continue;
    }
    if (entry && typeof entry === 'object') {
      const row = entry as Record<string, unknown>;
      const value = toScalar(row.value ?? row.id);
      if (value === null) continue;
      const label = toScalar(row.label ?? row.name) ?? String(value);
      choices.push({ value: String(value), label: String(label) });
    }
  }
  return choices;
}

function fieldMeta(raw: unknown): {
  value: unknown;
  kind: FieldKind;
  options: Choice[];
} {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const row = raw as Record<string, unknown>;
    const explicitKind = row.kind;
    const options = choicesFrom(row.options ?? row.choices);
    if (explicitKind === 'choice' || explicitKind === 'date' || explicitKind === 'number' || explicitKind === 'text') {
      return { value: row.value, kind: explicitKind, options };
    }
    if ('value' in row || 'options' in row || 'choices' in row) {
      const kind = inferKind(row.value);
      return { value: row.value, kind: options.length ? 'choice' : kind, options };
    }
  }
  const value = unwrapFacetValue(raw);
  const options = choicesFrom(Array.isArray(value) ? [] : null);
  const kind = Array.isArray(value) ? (value.length ? inferKind(value) : 'choice') : inferKind(raw);
  return { value, kind, options };
}

function readPoints(fields: Record<string, unknown>, facets: WorkFacets | null | undefined): number | null {
  const candidates = [
    fields.points,
    fields.Points,
    (facets as { points?: unknown } | null | undefined)?.points,
  ];
  for (const candidate of candidates) {
    const value = normalizeRowValue(candidate, 'number');
    if (typeof value === 'number') return value;
  }
  return null;
}

class ChoiceCollector {
  private map = new Map<string, string>();

  add(choice: Choice): void {
    if (!choice.value) return;
    if (!this.map.has(choice.value)) this.map.set(choice.value, choice.label || choice.value);
  }

  addAll(choices: readonly Choice[]): void {
    for (const choice of choices) this.add(choice);
  }

  values(): Choice[] {
    return [...this.map.entries()].map(([value, label]) => ({ value, label }));
  }
}

function addObserved(
  collector: ChoiceCollector,
  value: string | null | undefined,
  label?: string,
): void {
  if (!value) return;
  collector.add({ value, label: label || value });
}

export interface QueryData {
  rows: QueryRow[];
  context: QueryContext;
}

export function buildQueryData(
  items: readonly SummaryWithFacets[],
  lookups: QueryLookups,
  userId: string,
  today: string,
): QueryData {
  const projectChoices = new ChoiceCollector();
  const productChoices = new ChoiceCollector();
  const featureChoices = new ChoiceCollector();
  const sprintChoices = new ChoiceCollector();
  const teamChoices = new ChoiceCollector();
  const assigneeChoices = new ChoiceCollector();
  const reporterChoices = new ChoiceCollector();
  const parentChoices = new ChoiceCollector();
  const typeChoices = new ChoiceCollector();
  const labelChoices = new ChoiceCollector();
  const sourceChoices = new ChoiceCollector();
  const customCollectors = new Map<string, ChoiceCollector>();
  const customDefs = new Map<string, NonNullable<QueryContext['custom']>[number]>();

  for (const project of lookups.projects) projectChoices.add({ value: project.id, label: project.name || project.key });
  for (const product of lookups.products) productChoices.add({ value: product.id, label: product.name });
  for (const team of lookups.teams) teamChoices.add({ value: team.id, label: team.name });
  for (const person of lookups.people) {
    const choice = { value: person.id, label: person.name };
    assigneeChoices.add(choice);
    reporterChoices.add(choice);
  }

  const rows: QueryRow[] = [];
  for (const item of items) {
    const facets = item.facets ?? null;
    const facetProducts = facets?.products ?? [];
    const facetFeatures = facets?.features ?? [];
    const facetSprints = facets?.sprints ?? [];
    const facetSources = Array.isArray(facets?.sources) ? facets.sources.filter(Boolean) : [];
    const fields =
      facets?.fields && typeof facets.fields === 'object' && !Array.isArray(facets.fields)
        ? facets.fields
        : {};

    productChoices.addAll(facetProducts);
    featureChoices.addAll(facetFeatures);
    sprintChoices.addAll(facetSprints);
    for (const source of facetSources) sourceChoices.add({ value: source, label: SOURCE_LABELS[source] ?? source });
    const unknown = lookups.unknownName ?? NAME_UNAVAILABLE;
    addObserved(assigneeChoices, item.assigneeId, unknown);
    addObserved(reporterChoices, item.reporterId, unknown);
    addObserved(parentChoices, item.id, item.key);
    for (const label of item.labels) labelChoices.add({ value: label, label });
    const typeValue = item.typeKey.trim().toLowerCase();
    addObserved(typeChoices, typeValue, typeLabel(item.typeKey));

    const customValues: Partial<Record<Field, RowValue>> = {};
    for (const [name, raw] of Object.entries(fields)) {
      if (name === 'points') continue;
      const meta = fieldMeta(raw);
      const field = `cf[${name}]` as const;
      const kind = meta.kind;
      customValues[field] = normalizeRowValue(meta.value, kind);
      if (!customDefs.has(field)) {
        customDefs.set(field, { field, label: name, kind });
      }
      if (meta.options.length) {
        const collector = customCollectors.get(field) ?? new ChoiceCollector();
        collector.addAll(meta.options);
        customCollectors.set(field, collector);
      }
    }

    const description =
      typeof facets?.description === 'string' && facets.description.trim() !== ''
        ? facets.description
        : null;
    const text = facets
      ? [item.key, item.title, item.labels.join(' '), facets.description, facetSources.join(' ')]
          .filter(Boolean)
          .join(' ')
          .trim() || null
      : null;

    rows.push({
      id: item.id,
      values: {
        key: item.key,
        title: item.title,
        text,
        description,
        project: item.projectId ?? null,
        product: facetProducts.map((choice) => choice.value),
        feature: facetFeatures.map((choice) => choice.value),
        sprint: facetSprints.map((choice) => choice.value),
        team: item.teamId ?? null,
        assignee: item.assigneeId ?? null,
        reporter: item.reporterId,
        parent: item.parentId ?? null,
        status: normalizeStatus(item.category),
        priority: item.priority.trim().toLowerCase(),
        type: typeValue,
        label: [...item.labels],
        source: facetSources,
        blocked: item.isBlocked ? 'true' : 'false',
        points: readPoints(fields, facets),
        start: item.startOn ?? null,
        due: item.dueOn ?? null,
        publish: item.publishOn ?? null,
        created: item.createdAt,
        updated: item.updatedAt,
        ...customValues,
      },
    });
  }

  const options: QueryContext['options'] = {
    project: projectChoices.values(),
    product: productChoices.values(),
    feature: featureChoices.values(),
    sprint: sprintChoices.values(),
    team: teamChoices.values(),
    assignee: assigneeChoices.values(),
    reporter: reporterChoices.values(),
    parent: parentChoices.values(),
    type: typeChoices.values(),
    status: STATUS_VALUES.map((value) => ({ value, label: statusLabel('task', value) })),
    priority: PRIORITY_VALUES.map((value) => ({
      value,
      label: value[0]!.toUpperCase() + value.slice(1),
    })),
    blocked: [
      { value: 'true', label: 'Blocked' },
      { value: 'false', label: 'Ready' },
    ],
    label: labelChoices.values(),
    source: sourceChoices.values(),
  };
  for (const [field, collector] of customCollectors) {
    options[field as Field] = collector.values();
  }

  const custom = [...customDefs.values()].sort((a, b) => a.label.localeCompare(b.label));
  return {
    rows,
    context: {
      userId,
      today,
      options,
      custom: custom.length ? custom : undefined,
    },
  };
}

export function rowsToItems(
  rows: readonly QueryRow[],
  itemById: ReadonlyMap<string, SummaryWithFacets>,
): SummaryWithFacets[] {
  const seen = new Set<string>();
  const items: SummaryWithFacets[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    const item = itemById.get(row.id);
    if (!item) continue;
    seen.add(row.id);
    items.push(item);
  }
  return items;
}

export function parentIdsOf(items: readonly SummaryWithFacets[]): (string | null | undefined)[] {
  return items.map((item) => item.parentId);
}
