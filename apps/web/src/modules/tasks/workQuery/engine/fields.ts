import { FIELD_TITLES } from '../contract';
import type { Choice, Field, QueryContext } from '../contract';

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

const ALIASES: Record<string, Field> = Object.create(null);
for (const key of Object.keys(FIELD_TITLES)) {
  ALIASES[normalizeKey(key)] = key as Field;
}

Object.assign(ALIASES, {
  labels: 'label',
  labelname: 'label',
  issuetype: 'type',
  issue: 'type',
  typeid: 'type',
  issuetypeid: 'type',
  summary: 'title',
  name: 'title',
  duedate: 'due',
  dueon: 'due',
  duedateon: 'due',
  startdate: 'start',
  starton: 'start',
  publishdate: 'publish',
  publishon: 'publish',
  published: 'publish',
  createdat: 'created',
  createdon: 'created',
  updatedat: 'updated',
  updatedon: 'updated',
  projectid: 'project',
  productid: 'product',
  featureid: 'feature',
  teamid: 'team',
  assigneeid: 'assignee',
  reporterid: 'reporter',
  parentid: 'parent',
  sprintid: 'sprint',
  point: 'points',
  storypoints: 'points',
  estimate: 'points',
  isblocked: 'blocked',
  blockedby: 'blocked',
});

export const DYNAMIC_FUNCTIONS = new Set([
  'currentuser',
  'today',
  'startofweek',
  'endofweek',
  'startofmonth',
  'endofmonth',
  'startofday',
  'endofday',
]);

export interface DynamicFunctionCall {
  name: string;
  lower: string;
}

export function parseDynamicFunction(raw: string): DynamicFunctionCall | null {
  const match = /^([A-Za-z][A-Za-z0-9_]*)\(\)$/.exec(raw.trim());
  if (!match) return null;
  const name = match[1] as string;
  return { name, lower: name.toLowerCase() };
}

export function resolveFieldToken(raw: string): Field | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('cf[') && trimmed.endsWith(']')) {
    const content = trimmed.slice(3, -1);
    return content ? (`cf[${content}]` as Field) : null;
  }
  const found = ALIASES[normalizeKey(trimmed)];
  return found ?? null;
}

export function isKnownField(field: string): boolean {
  if (field.startsWith('cf[') && field.endsWith(']')) return field.slice(3, -1).length > 0;
  return Object.prototype.hasOwnProperty.call(FIELD_TITLES, field);
}

export function quoteDouble(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case '\\':
        out += '\\\\';
        break;
      case '"':
        out += '\\"';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\b':
        out += '\\b';
        break;
      case '\f':
        out += '\\f';
        break;
      default: {
        const code = ch.charCodeAt(0);
        out += code < 0x20 ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
      }
    }
  }
  return `${out}"`;
}

export function formatFieldName(field: Field): string {
  if (field.startsWith('cf[') && field.endsWith(']')) {
    const content = field.slice(3, -1);
    if (content && /^[A-Za-z0-9_.:-]+$/.test(content)) return `cf[${content}]`;
    return `cf[${quoteDouble(content)}]`;
  }
  return field;
}

export function normalizeStatus(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/** The demo registry calls Workspace documents `docs`; the server calls their module `workspace`. */
export function canonicalSource(value: string): string {
  const name = value.trim().toLowerCase();
  return name === 'docs' ? 'workspace' : name;
}

export function normalizeFieldValue(field: Field, raw: string): string {
  return field === 'status' ? normalizeStatus(raw) : raw;
}

export function findChoice(
  field: Field,
  raw: string,
  context: QueryContext,
  normalizeStatusValue = false,
): Choice | undefined {
  const options = context.options?.[field] ?? [];
  if (!options.length) return undefined;
  const direct = options.find((option) => option.value === raw) ?? options.find((option) => option.label === raw);
  if (direct) return direct;
  if (normalizeStatusValue || field === 'status') {
    const normalized = normalizeStatus(raw);
    return options.find(
      (option) => normalizeStatus(option.value) === normalized || normalizeStatus(option.label) === normalized,
    );
  }
  return undefined;
}

/** Statuses follow the workflow, in the order the context lists them. Unknown ones come last. */
export function statusRank(raw: string, context: QueryContext): number {
  const options = context.options?.status ?? [];
  const choice = findChoice('status', raw, context, true);
  return choice ? options.indexOf(choice) : options.length;
}

const MISSING_LABELS: Partial<Record<Field, string>> = {
  team: 'No team',
  project: 'No project',
  product: 'No product',
  feature: 'No feature',
  assignee: 'Unassigned',
  reporter: 'No reporter',
  parent: 'No parent',
  sprint: 'No sprint',
  label: 'No label',
  priority: 'No priority',
  status: 'No status',
  type: 'No type',
  source: 'No source',
  key: 'No key',
  title: 'No title',
  description: 'No description',
  text: 'No text',
  points: 'No points',
  blocked: 'No blocked',
  start: 'Unscheduled',
  due: 'Unscheduled',
  publish: 'Unscheduled',
  created: 'Unscheduled',
  updated: 'Unscheduled',
};

export function missingGroupLabel(field: Field, context: QueryContext): string {
  if (field.startsWith('cf[')) {
    const custom = context.custom?.find((entry) => entry.field === field);
    return custom ? `No ${custom.label.toLowerCase()}` : 'No value';
  }
  const known = MISSING_LABELS[field];
  if (known) return known;
  const title = FIELD_TITLES[field as keyof typeof FIELD_TITLES];
  return title ? `No ${title.toLowerCase()}` : 'No value';
}

export function fieldTitle(field: Field, context: QueryContext): string {
  if (field.startsWith('cf[')) {
    return context.custom?.find((entry) => entry.field === field)?.label ?? field;
  }
  return FIELD_TITLES[field as keyof typeof FIELD_TITLES] ?? field;
}
