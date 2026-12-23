/** Typed custom field values and draft editing for work items. */
export const CUSTOM_FIELD_KINDS = ['text', 'number', 'date'] as const;

export type CustomFieldKind = (typeof CUSTOM_FIELD_KINDS)[number];

export interface TypedCustomValue {
  kind: CustomFieldKind;
  value: string | number;
}

export interface CustomFieldRow {
  id: string;
  name: string;
  kind: CustomFieldKind;
  value: string;
  original?: {
    name: string;
    kind: CustomFieldKind;
    value: string;
    raw: unknown;
  };
}

export interface PromptSpec {
  key: string;
  label: string;
  kind: 'text' | 'number' | 'select';
  options?: readonly string[];
  positiveInteger?: boolean;
}

export interface CustomFieldsDraft {
  rows: CustomFieldRow[];
  prompts: Record<string, string>;
  estimate: string;
}

export interface CustomFieldsResult {
  ok: boolean;
  error: string | null;
  errorsById: Record<string, string>;
  fieldValues: Record<string, unknown>;
  changed: boolean;
}

const POINTS_KEY = 'points';
const MAX_FIELD_NAME = 160;
let nextRowId = 0;

const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function normalizeTypeKey(typeKey: string): string {
  return typeKey.trim().toLowerCase();
}

export function promptSpecsForType(typeKey: string): PromptSpec[] {
  switch (normalizeTypeKey(typeKey)) {
    case 'bug':
      return [
        { key: 'environment', label: 'Environment', kind: 'text' },
        { key: 'severity', label: 'Severity', kind: 'select', options: ['Minor', 'Major', 'Critical'] },
      ];
    case 'content':
      return [{ key: 'channel', label: 'Channel', kind: 'text' }];
    case 'proposal':
      return [
        { key: 'account', label: 'Account', kind: 'text' },
        { key: 'seats', label: 'Seats', kind: 'number', positiveInteger: true },
      ];
    default:
      return [];
  }
}

export function emptyCustomFieldsDraft(): CustomFieldsDraft {
  return { rows: [], prompts: {}, estimate: '' };
}

export function newCustomFieldRow(): CustomFieldRow {
  nextRowId += 1;
  return { id: `new:${nextRowId}`, name: '', kind: 'text', value: '' };
}

export function parseNumberDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!NUMBER_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** True only for real proleptic Gregorian calendar dates such as 2024-02-29. */
export function isCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}

function readScalar(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return null;
}

interface ExistingField {
  kind: CustomFieldKind;
  value: string;
}

/** Reads the editable text/number/date shapes rowModel.ts understands without rewriting them. */
export function readEditableField(raw: unknown): ExistingField | null {
  if (typeof raw === 'string') {
    return { kind: /^\d{4}-\d{2}-\d{2}$/.test(raw) ? 'date' : 'text', value: raw };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { kind: 'number', value: String(raw) };
  }
  if (typeof raw === 'boolean') {
    return { kind: 'text', value: raw ? 'true' : 'false' };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const hasOptions = Array.isArray(row.options) || Array.isArray(row.choices);
  const kind = row.kind;
  if (kind === 'text' || kind === 'number' || kind === 'date') {
    if (hasOptions && kind !== 'text') return null;
    if (kind === 'text' && typeof row.value === 'string') {
      return { kind: 'text', value: row.value };
    }
    if (kind === 'date' && typeof row.value === 'string') {
      return { kind: 'date', value: row.value };
    }
    if (kind === 'number') {
      if (typeof row.value === 'number' && Number.isFinite(row.value)) {
        return { kind: 'number', value: String(row.value) };
      }
      if (typeof row.value === 'string' && parseNumberDraft(row.value) !== null) {
        return { kind: 'number', value: row.value };
      }
    }
    return null;
  }
  if (kind !== undefined) return null;
  if (hasOptions) return null;
  if ('value' in row) {
    const inner = row.value;
    if (typeof inner === 'number' && Number.isFinite(inner)) {
      return { kind: 'number', value: String(inner) };
    }
    if (typeof inner === 'string') {
      return { kind: /^\d{4}-\d{2}-\d{2}$/.test(inner) ? 'date' : 'text', value: inner };
    }
    if (typeof inner === 'boolean') {
      return { kind: 'text', value: inner ? 'true' : 'false' };
    }
  }
  return null;
}

function promptDisplay(raw: unknown): string {
  const readable = readScalar(raw);
  if (readable !== null) return readable;
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const inner = (raw as Record<string, unknown>).value;
    return readScalar(inner) ?? '';
  }
  return '';
}

function estimateDisplay(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const inner = (raw as Record<string, unknown>).value;
    if (typeof inner === 'number' && Number.isFinite(inner)) return String(inner);
    if (typeof inner === 'string') return inner.trim();
  }
  return '';
}

export function parseCustomFields(
  fieldValues: Record<string, unknown> | null | undefined,
  typeKey: string,
): CustomFieldsDraft {
  const base = fieldValues ?? {};
  const specs = promptSpecsForType(typeKey);
  const promptKeys = new Set(specs.map((spec) => spec.key));
  const rows: CustomFieldRow[] = [];
  for (const [name, raw] of Object.entries(base)) {
    if (name === POINTS_KEY || promptKeys.has(name)) continue;
    const field = readEditableField(raw);
    if (!field) continue;
    rows.push({
      id: `existing:${name}`,
      name,
      kind: field.kind,
      value: field.value,
      original: { name, kind: field.kind, value: field.value, raw },
    });
  }
  const prompts: Record<string, string> = {};
  for (const spec of specs) prompts[spec.key] = promptDisplay(base[spec.key]);
  return { rows, prompts, estimate: estimateDisplay(base[POINTS_KEY]) };
}

export function sameCustomFieldsDraft(a: CustomFieldsDraft, b: CustomFieldsDraft): boolean {
  if (a.estimate !== b.estimate) return false;
  const promptKeys = new Set([...Object.keys(a.prompts), ...Object.keys(b.prompts)]);
  for (const key of promptKeys) {
    if ((a.prompts[key] ?? '') !== (b.prompts[key] ?? '')) return false;
  }
  if (a.rows.length !== b.rows.length) return false;
  return a.rows.every((row, index) => {
    const other = b.rows[index]!;
    return (
      row.id === other.id &&
      row.name === other.name &&
      row.kind === other.kind &&
      row.value === other.value
    );
  });
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((entry, index) => jsonEqual(entry, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => key in right && jsonEqual(left[key], right[key]));
}

function parseRowValue(kind: CustomFieldKind, raw: string): string | number | null {
  const trimmed = raw.trim();
  if (kind === 'text') return trimmed === '' ? null : trimmed;
  if (kind === 'number') return parseNumberDraft(trimmed);
  return isCalendarDate(trimmed) ? trimmed : null;
}

function invalidRowMessage(kind: CustomFieldKind, name: string): string {
  if (kind === 'number') return `Enter a valid number for ${name}.`;
  if (kind === 'date') return `Enter a valid date for ${name}.`;
  return `Enter a value for ${name}.`;
}

interface RowPlan {
  row: CustomFieldRow;
  name: string;
  action: 'ignore' | 'keep' | 'set';
  typed?: TypedCustomValue;
}

export function validateCustomFields(
  baseFieldValues: Record<string, unknown> | null | undefined,
  draft: CustomFieldsDraft,
  typeKey: string,
): CustomFieldsResult {
  const base = baseFieldValues ?? {};
  const specs = promptSpecsForType(typeKey);
  const promptKeys = new Set(specs.map((spec) => spec.key));
  const reservedKeys = new Set([...promptKeys, POINTS_KEY]);
  const initial = parseCustomFields(base, typeKey);
  const errorsById: Record<string, string> = {};
  let firstError: string | null = null;

  const fail = (id: string, message: string): void => {
    if (!errorsById[id]) errorsById[id] = message;
    if (!firstError) firstError = message;
  };

  const final: Record<string, unknown> = { ...base };
  const initialNames = new Set(initial.rows.map((row) => row.original!.name));
  const activeOriginalNames = new Set(
    draft.rows.map((row) => row.original?.name).filter((name): name is string => Boolean(name)),
  );
  for (const name of initialNames) {
    if (!activeOriginalNames.has(name)) delete final[name];
  }

  const preservedKeys = new Set(
    Object.keys(base).filter(
      (key) => !reservedKeys.has(key) && !initialNames.has(key),
    ),
  );

  const plans: RowPlan[] = [];
  for (const row of draft.rows) {
    const name = row.name.trim();
    if (!row.original && name === '' && row.value.trim() === '') {
      plans.push({ row, name, action: 'ignore' });
      continue;
    }
    if (name === '') {
      fail(row.id, 'Enter a field name.');
      plans.push({ row, name, action: 'ignore' });
      continue;
    }
    if (name.length > MAX_FIELD_NAME) {
      fail(row.id, 'Use a field name of 1 to 160 characters.');
      plans.push({ row, name, action: 'ignore' });
      continue;
    }
    const unchanged =
      row.original !== undefined &&
      row.original.name === name &&
      row.original.kind === row.kind &&
      row.original.value === row.value;
    if (unchanged) {
      plans.push({ row, name, action: 'keep' });
      continue;
    }
    if (row.value.trim() === '') {
      fail(row.id, invalidRowMessage(row.kind, name));
      plans.push({ row, name, action: 'ignore' });
      continue;
    }
    const parsed = parseRowValue(row.kind, row.value);
    if (parsed === null) {
      fail(row.id, invalidRowMessage(row.kind, name));
      plans.push({ row, name, action: 'ignore' });
      continue;
    }
    plans.push({
      row,
      name,
      action: 'set',
      typed: { kind: row.kind, value: parsed },
    });
  }

  const seenNames = new Map<string, string>();
  for (const plan of plans) {
    if (plan.action === 'ignore' || plan.name === '') continue;
    const duplicate = seenNames.get(plan.name);
    if (duplicate !== undefined || reservedKeys.has(plan.name) || preservedKeys.has(plan.name)) {
      fail(plan.row.id, `Duplicate field name: ${plan.name}.`);
      continue;
    }
    seenNames.set(plan.name, plan.row.id);
  }

  for (const plan of plans) {
    if (plan.action === 'ignore') continue;
    const errorsForPlan = errorsById[plan.row.id];
    if (errorsForPlan) continue;
    if (plan.action === 'keep') continue;
    const originalName = plan.row.original?.name;
    if (originalName && originalName !== plan.name) delete final[originalName];
    final[plan.name] = plan.typed;
  }

  for (const spec of specs) {
    const initialValue = initial.prompts[spec.key] ?? '';
    const current = draft.prompts[spec.key] ?? '';
    if (current === initialValue) continue;
    const trimmed = current.trim();
    if (trimmed === '') {
      delete final[spec.key];
      continue;
    }
    if (spec.positiveInteger) {
      if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1 || !Number.isSafeInteger(Number(trimmed))) {
        fail(`prompt:${spec.key}`, `Enter a positive whole number for ${spec.label}.`);
        continue;
      }
      final[spec.key] = { kind: 'number', value: Number(trimmed) } satisfies TypedCustomValue;
      continue;
    }
    if (spec.kind === 'number') {
      const parsed = parseNumberDraft(trimmed);
      if (parsed === null) {
        fail(`prompt:${spec.key}`, `Enter a valid number for ${spec.label}.`);
        continue;
      }
      final[spec.key] = { kind: 'number', value: parsed } satisfies TypedCustomValue;
      continue;
    }
    final[spec.key] = { kind: 'text', value: trimmed } satisfies TypedCustomValue;
  }

  const initialEstimate = estimateDisplay(base[POINTS_KEY]);
  const currentEstimate = draft.estimate ?? '';
  if (currentEstimate !== initialEstimate) {
    const trimmed = currentEstimate.trim();
    if (trimmed === '') {
      delete final[POINTS_KEY];
    } else {
      const parsed = parseNumberDraft(trimmed);
      if (parsed === null || parsed < 0) {
        fail('estimate', 'Enter an estimate of 0 or more.');
      } else {
        final[POINTS_KEY] = {
          kind: 'number',
          value: Object.is(parsed, -0) ? 0 : parsed,
        } satisfies TypedCustomValue;
      }
    }
  }

  const ok = firstError === null;
  return {
    ok,
    error: firstError,
    errorsById,
    fieldValues: final,
    changed: !jsonEqual(final, base),
  };
}

export function customFieldsWithPrompt(
  draft: CustomFieldsDraft,
  key: string,
  value: string,
): CustomFieldsDraft {
  return { ...draft, prompts: { ...draft.prompts, [key]: value } };
}
