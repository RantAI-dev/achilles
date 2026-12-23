import { isValidDateLiteral, toFiniteNumber } from '../engine';
import { emptyExplorer, fieldKind } from '../contract';
import { FIELD_TITLES } from '../contract';
import type {
  Choice,
  Clause,
  Explorer,
  Field,
  FieldKind,
  Grouping,
  Operator,
  QueryContext,
  QueryRow,
  Rule,
} from '../contract';

export type QuickKey = 'mine' | 'open' | 'blocked' | 'overdue' | 'week';

export interface QuickDefinition {
  key: QuickKey;
  label: string;
}

export const QUICK_TOGGLES: readonly QuickDefinition[] = [
  { key: 'mine', label: 'Mine' },
  { key: 'open', label: 'Open' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'overdue', label: 'Overdue' },
  { key: 'week', label: 'Due this week' },
];

export const CORE_FIELDS = Object.keys(FIELD_TITLES) as Field[];

const BUILTIN_CHOICES: Partial<Record<Field, Choice[]>> = {
  status: [
    { value: 'backlog', label: 'Backlog' },
    { value: 'triage', label: 'Triage' },
    { value: 'todo', label: 'To do' },
    { value: 'in_progress', label: 'In progress' },
    { value: 'in_review', label: 'In review' },
    { value: 'done', label: 'Done' },
    { value: 'declined', label: 'Declined' },
  ],
  priority: [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'urgent', label: 'Urgent' },
  ],
  type: [
    { value: 'task', label: 'Task' },
    { value: 'story', label: 'Story' },
    { value: 'bug', label: 'Bug' },
    { value: 'epic', label: 'Epic' },
    { value: 'content', label: 'Content' },
    { value: 'proposal', label: 'Proposal' },
    { value: 'approval', label: 'Approval' },
    { value: 'request', label: 'Request' },
  ],
  blocked: [
    { value: 'true', label: 'Blocked' },
    { value: 'false', label: 'Not blocked' },
  ],
};

const DYNAMIC_FIELDS: Field[] = ['assignee', 'reporter'];

export function fieldTitle(field: Field, context: QueryContext): string {
  if (field.startsWith('cf[')) {
    return context.custom?.find((entry) => entry.field === field)?.label ?? field;
  }
  return FIELD_TITLES[field as keyof typeof FIELD_TITLES] ?? field;
}

export interface FieldOption {
  field: Field;
  label: string;
  kind: FieldKind;
}

export function fieldOptions(context: QueryContext): FieldOption[] {
  const core = CORE_FIELDS.map((field) => ({
    field,
    label: fieldTitle(field, context),
    kind: fieldKind(field, context),
  }));
  const custom = (context.custom ?? []).map((entry) => ({
    field: entry.field,
    label: entry.label,
    kind: entry.kind,
  }));
  return [...core, ...custom];
}

export function operatorsFor(field: Field, context: QueryContext): Operator[] {
  const kind = fieldKind(field, context);
  if (kind === 'choice') return ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY'];
  if (kind === 'text') return ['=', '!=', '~', '!~', 'IS EMPTY', 'IS NOT EMPTY'];
  return ['=', '!=', '<', '<=', '>', '>=', 'IS EMPTY', 'IS NOT EMPTY'];
}

export function operatorNeedsValue(operator: Operator): boolean {
  return operator !== 'IS EMPTY' && operator !== 'IS NOT EMPTY';
}

export function operatorIsMulti(operator: Operator): boolean {
  return operator === 'IN' || operator === 'NOT IN';
}

export function defaultOperator(field: Field, context: QueryContext): Operator {
  const options = operatorsFor(field, context);
  return options[0] ?? '=';
}

function observeChoices(field: Field, rows: QueryRow[], choices: Choice[]): void {
  const seen = new Set(choices.map((choice) => choice.value));
  for (const row of rows) {
    const value = row.values[field];
    const raw = Array.isArray(value) ? value : value === null || value === undefined || value === '' ? [] : [String(value)];
    for (const item of raw) {
      if (!seen.has(item)) {
        seen.add(item);
        choices.push({ value: item, label: item });
      }
    }
  }
}

/** Authorized choices plus values already visible in the current rows, keyed by raw value. */
export function choiceOptions(field: Field, context: QueryContext, rows: QueryRow[]): Choice[] {
  const choices: Choice[] = [];
  const seen = new Set<string>();
  const add = (choice: Choice) => {
    if (seen.has(choice.value)) return;
    seen.add(choice.value);
    choices.push(choice);
  };
  for (const choice of context.options[field] ?? []) add(choice);
  for (const choice of BUILTIN_CHOICES[field] ?? []) add(choice);
  const observed: Choice[] = [];
  observeChoices(field, rows, observed);
  for (const choice of observed) add(choice);
  if (DYNAMIC_FIELDS.includes(field)) add({ value: 'currentUser()', label: 'Current user' });
  return choices;
}

export function choiceLabel(field: Field, value: string, context: QueryContext): string {
  if (value === 'currentUser()') return 'Current user';
  const match = (context.options[field] ?? []).find((choice) => choice.value === value);
  if (match) return match.label;
  const builtin = (BUILTIN_CHOICES[field] ?? []).find((choice) => choice.value === value);
  return builtin?.label ?? value;
}

export function optionLabel(
  field: Field,
  value: string,
  context: QueryContext,
  rows: QueryRow[],
): string {
  const match = choiceOptions(field, context, rows).find((choice) => choice.value === value);
  return match?.label ?? choiceLabel(field, value, context);
}

export function quickRules(key: QuickKey, context: QueryContext): Rule[] {
  const rule = (field: Field, op: Operator, values: string[]): Rule => ({ kind: 'rule', field, op, values });
  switch (key) {
    case 'mine':
      return [rule('assignee', '=', [context.userId])];
    case 'open':
      return [rule('type', '!=', ['epic']), rule('status', 'NOT IN', ['done', 'declined'])];
    case 'blocked':
      return [rule('blocked', '=', ['true'])];
    case 'overdue':
      return [rule('due', '<', ['today()'])];
    case 'week':
      return [rule('due', '>=', ['today()']), rule('due', '<=', ['endOfWeek()'])];
  }
}

export function rulesEqual(a: Rule, b: Rule): boolean {
  return (
    a.field === b.field &&
    a.op === b.op &&
    a.values.length === b.values.length &&
    a.values.every((value, index) => value === b.values[index])
  );
}

// A matching term inside OR or NOT does not constrain the whole result set.
function hasRule(clause: Clause, target: Rule): boolean {
  return clause.kind === 'all' && !clause.not &&
    clause.children.some(child => child.kind === 'rule' && rulesEqual(child, target));
}

export function quickActive(value: Explorer, key: QuickKey, context: QueryContext): boolean {
  const rules = quickRules(key, context);
  return rules.length > 0 && rules.every((rule) => hasRule(value.where, rule));
}

function removeRules(clause: Clause, targets: Rule[]): Clause {
  const children = clause.children.filter(child =>
    child.kind !== 'rule' || !targets.some(rule => rulesEqual(child, rule)),
  );
  return { ...clause, children };
}

function addRules(clause: Clause, rules: Rule[]): Clause {
  if (rules.length === 0) return clause;
  if (clause.children.length === 0) return { kind: 'all', children: rules };
  if (clause.kind === 'all' && !clause.not) {
    return { ...clause, children: [...clause.children, ...rules] };
  }
  return { kind: 'all', children: [clause, ...rules] };
}

export function toggleQuick(
  value: Explorer,
  key: QuickKey,
  context: QueryContext,
  next?: boolean,
): Explorer {
  const rules = quickRules(key, context);
  const active = quickActive(value, key, context);
  const wanted = next ?? !active;
  if (wanted === active) return value;
  const where = wanted
    ? addRules(value.where, rules.filter((rule) => !hasRule(value.where, rule)))
    : removeRules(value.where, rules);
  return { ...value, where };
}

export function clearAll(): Explorer {
  return emptyExplorer();
}

export interface LeafRule {
  rule: Rule;
  path: number[];
}

export function collectLeaves(clause: Clause, path: number[] = []): LeafRule[] {
  const leaves: LeafRule[] = [];
  clause.children.forEach((child, index) => {
    const nextPath = [...path, index];
    if (child.kind === 'rule') leaves.push({ rule: child, path: nextPath });
    else leaves.push(...collectLeaves(child, nextPath));
  });
  return leaves;
}

export function removeRuleAtPath(clause: Clause, path: number[]): Clause {
  if (path.length === 0) return clause;
  const [head, ...rest] = path;
  const children = clause.children.flatMap((child, index) => {
    if (index !== head) return [child];
    if (rest.length === 0) return [];
    if (child.kind === 'rule') return [child];
    const updated = removeRuleAtPath(child, rest);
    return updated.children.length === 0 ? [] : [updated];
  });
  return children.length ? { ...clause, children } : emptyExplorer().where;
}

const OPERATOR_LABELS: Record<Operator, string> = {
  '=': 'is',
  '!=': 'is not',
  IN: 'is any of',
  'NOT IN': 'is none of',
  '~': 'contains',
  '!~': 'does not contain',
  '<': 'is before',
  '>': 'is after',
  '<=': 'is on or before',
  '>=': 'is on or after',
  'IS EMPTY': 'is empty',
  'IS NOT EMPTY': 'is not empty',
};

const ORDERED = new Set<Operator>(['<', '>', '<=', '>=']);

/** Plain words for people who never type a query. Only dates come before or after something. */
export function operatorLabel(op: Operator, field: Field, context: QueryContext): string {
  return ORDERED.has(op) && fieldKind(field, context) !== 'date' ? op : OPERATOR_LABELS[op];
}

const FUNCTION_LABELS: Record<string, string> = {
  'currentuser()': 'me',
  'today()': 'today',
  'startofweek()': 'start of week',
  'endofweek()': 'end of week',
  'startofmonth()': 'start of month',
  'endofmonth()': 'end of month',
};

export function ruleSummary(rule: Rule, context: QueryContext): string {
  const field = fieldTitle(rule.field, context);
  const values = rule.values
    .map((value) =>
      FUNCTION_LABELS[value.trim().toLowerCase()] ??
      (fieldKind(rule.field, context) === 'choice' ? choiceLabel(rule.field, value, context) : value),
    )
    .join(', ');
  if (rule.op === '=') return `${field}: ${values}`;
  return `${field} ${operatorLabel(rule.op, rule.field, context)} ${values}`.trim();
}

export interface ChipEntry {
  key: string;
  label: string;
  quick?: QuickKey;
  path?: number[];
  prefix?: string;
  suffix?: string;
}

function expressionChips(where: Clause, context: QueryContext): ChipEntry[] {
  const chips: ChipEntry[] = [];
  function visit(group: Clause, path: number[], prefix: string, suffix: string) {
    const bracket = path.length > 0 || group.not;
    group.children.forEach((child, index) => {
      const before = index > 0 ? (group.kind === 'all' ? ' AND ' : ' OR ') :
        prefix + (group.not ? 'NOT (' : bracket ? '(' : '');
      const after = index + 1 === group.children.length ? (bracket ? ')' : '') + suffix : '';
      const next = [...path, index];
      if (child.kind !== 'rule') visit(child, next, before, after);
      else chips.push({ key: 'term-' + next.join('-'), label: ruleSummary(child, context),
        path: next, prefix: before, suffix: after });
    });
  }
  visit(where, [], '', '');
  return chips;
}

export function activeChips(value: Explorer, context: QueryContext): {
  chips: ChipEntry[];
  quick: Partial<Record<QuickKey, boolean>>;
} {
  const leaves = collectLeaves(value.where);
  const consumed = new Set<number>();
  const quickState: Partial<Record<QuickKey, boolean>> = {};
  const chips: ChipEntry[] = [];

  for (const definition of QUICK_TOGGLES) {
    const rules = quickRules(definition.key, context);
    const matches = rules.map((rule) =>
      leaves.findIndex((leaf, index) => leaf.path.length === 1 && !consumed.has(index) && rulesEqual(leaf.rule, rule)),
    );
    const active = value.where.kind === 'all' && !value.where.not && matches.length > 0 && matches.every((index) => index >= 0);
    quickState[definition.key] = active;
    if (!active) continue;
    for (const index of matches) consumed.add(index);
    chips.push({ key: `quick-${definition.key}`, label: definition.label, quick: definition.key });
  }

  if (value.where.not || value.where.kind === 'any' || value.where.children.some(c => c.kind !== 'rule')) {
    return { chips: expressionChips(value.where, context), quick: quickState };
  }
  leaves.forEach((leaf, index) => {
    if (consumed.has(index)) return;
    chips.push({
      key: `rule-${leaf.path.join('-')}`,
      label: ruleSummary(leaf.rule, context),
      path: leaf.path,
    });
  });

  return { chips, quick: quickState };
}

export function cloneClause(clause: Clause): Clause {
  return {
    ...clause,
    children: clause.children.map((child) =>
      child.kind === 'rule' ? { ...child, values: [...child.values] } : cloneClause(child),
    ),
  };
}

export function cloneExplorer(value: Explorer): Explorer {
  return {
    where: cloneClause(value.where),
    order: value.order.map((entry) => ({ ...entry })),
    groups: value.groups.map((entry) => ({ ...entry })),
  };
}

export function validateClause(clause: Clause, context: QueryContext): string | null {
  for (const child of clause.children) {
    if (child.kind !== 'rule') {
      if (child.children.length === 0) return 'Add a condition to the group or remove it.';
      const problem = validateClause(child, context);
      if (problem) return problem;
      continue;
    }
    if (operatorNeedsValue(child.op)) {
      if (child.values.length === 0 || child.values.some((value) => value === '')) {
        return `Choose a value for ${fieldTitle(child.field, context)}.`;
      }
      if (child.op === '~' || child.op === '!~') continue;
      const kind = fieldKind(child.field, context);
      const bad = kind === 'number' ? child.values.find((value) => toFiniteNumber(value) === null)
        : kind === 'date' ? child.values.find((value) => !isValidDateLiteral(value))
          : undefined;
      if (bad !== undefined) {
        return `“${bad}” is not a valid ${kind} for ${fieldTitle(child.field, context)}.`;
      }
    }
  }
  return null;
}

export function normalizeGroups(groups: Grouping[]): Grouping[] {
  const result: Grouping[] = [];
  const seen = new Set<Field>();
  for (const group of groups) {
    if (seen.has(group.field)) continue;
    seen.add(group.field);
    result.push({ ...group });
    if (result.length >= 2) break;
  }
  return result;
}

export function groupingSignature(groups: Grouping[]): string {
  return groups.map((group) => `${group.field}:${group.direction}:${group.bucket}`).join('|');
}
