import { fieldKind } from '../contract';
import type { Bucket, FieldKind, Grouping, QueryContext, QueryRow, RowGroup } from '../contract';
import { dateLabel, diffDays, isoToEpochDay, monthLabel, normalizeDateValue, startOfWeekIso } from './dates';
import { findChoice, isKnownField, missingGroupLabel, normalizeStatus, statusRank } from './fields';
import {
  compareSortValues,
  compareText,
  MISSING_SORT,
  numberSort,
  textSort,
} from './order';
import type { SortValue } from './order';
import { dedupeRowsById } from './rows';
import {
  isEmptyRowValue,
  parseBooleanValue,
  priorityRank,
  rowScalars,
  toFiniteNumber,
} from './values';

const MAX_GROUP_LEVELS = 2;
const BUCKETS = new Set<Bucket>(['value', 'day', 'week', 'month', 'relative']);

interface GroupEntry {
  tag: string;
  label: string;
  missing: boolean;
  ordinal: number | null;
  sort: SortValue;
}

interface BucketDraft {
  key: string;
  label: string;
  missing: boolean;
  ordinal: number | null;
  sort: SortValue;
  rows: QueryRow[];
}

function validateGroupings(groups: Grouping[]): Grouping[] {
  if (!Array.isArray(groups)) throw new Error('Invalid groupings');
  const active = groups.slice(0, MAX_GROUP_LEVELS);
  for (const grouping of active) {
    if (!grouping || typeof grouping !== 'object') throw new Error('Invalid grouping');
    if (!isKnownField(grouping.field)) throw new Error(`Unknown field "${String(grouping.field)}"`);
    if (grouping.direction !== 'asc' && grouping.direction !== 'desc') {
      throw new Error(`Invalid sort direction "${String(grouping.direction)}"`);
    }
    if (!BUCKETS.has(grouping.bucket)) throw new Error(`Invalid grouping bucket "${String(grouping.bucket)}"`);
  }
  return active;
}

function missingValueEntry(field: Grouping['field'], context: QueryContext): GroupEntry {
  return {
    tag: 'm',
    label: missingGroupLabel(field, context),
    missing: true,
    ordinal: null,
    sort: MISSING_SORT,
  };
}

function missingDateEntry(): GroupEntry {
  return {
    tag: 'm',
    label: 'Unscheduled',
    missing: true,
    ordinal: null,
    sort: MISSING_SORT,
  };
}

function dateEntry(dateIso: string, bucket: Bucket, context: QueryContext): GroupEntry {
  if (bucket === 'relative') {
    const difference = diffDays(context.today, dateIso);
    let id = 'later';
    let label = 'Later';
    let ordinal = 4;
    if (difference !== null) {
      if (difference < 0) {
        id = 'overdue';
        label = 'Overdue';
        ordinal = 0;
      } else if (difference === 0) {
        id = 'today';
        label = 'Today';
        ordinal = 1;
      } else if (difference === 1) {
        id = 'tomorrow';
        label = 'Tomorrow';
        ordinal = 2;
      } else if (difference <= 7) {
        id = 'next7';
        label = 'Next 7 days';
        ordinal = 3;
      }
    }
    return {
      tag: `r:${id}`,
      label,
      missing: false,
      ordinal,
      sort: numberSort(isoToEpochDay(dateIso) ?? 0),
    };
  }
  if (bucket === 'day') {
    return {
      tag: `d:${dateIso}`,
      label: dateLabel(dateIso, context.today),
      missing: false,
      ordinal: null,
      sort: numberSort(isoToEpochDay(dateIso) ?? 0),
    };
  }
  if (bucket === 'week') {
    const monday = startOfWeekIso(dateIso) ?? dateIso;
    return {
      tag: `w:${monday}`,
      label: `Week of ${dateLabel(monday, context.today)}`,
      missing: false,
      ordinal: null,
      sort: numberSort(isoToEpochDay(monday) ?? 0),
    };
  }
  const month = dateIso.slice(0, 7);
  return {
    tag: `m:${month}`,
    label: monthLabel(month),
    missing: false,
    ordinal: null,
    sort: numberSort(isoToEpochDay(`${month}-01`) ?? 0),
  };
}

function valueEntry(
  field: Grouping['field'],
  element: string | number,
  kind: FieldKind,
  context: QueryContext,
): GroupEntry {
  const raw = String(element);
  if (field === 'priority') {
    const choice = findChoice(field, raw, context);
    const label = choice ? choice.label : raw;
    const rank = priorityRank(raw) ?? priorityRank(choice?.value ?? '') ?? priorityRank(label) ?? 0;
    const canonical = choice ? choice.value : raw;
    return {
      tag: `v:${encodeURIComponent(canonical)}`,
      label,
      missing: false,
      ordinal: null,
      sort: numberSort(rank),
    };
  }
  if (field === 'blocked') {
    const parsed = parseBooleanValue(element);
    if (parsed !== null) {
      const canonical = parsed ? 'true' : 'false';
      return {
        tag: `v:${canonical}`,
        label: findChoice(field, canonical, context)?.label ?? (parsed ? 'Blocked' : 'Not blocked'),
        missing: false,
        ordinal: null,
        sort: numberSort(parsed ? 1 : 0),
      };
    }
  }
  if (field === 'status') {
    const choice = findChoice(field, raw, context, true);
    const canonical = normalizeStatus(choice ? choice.value : raw);
    const label = choice ? choice.label : raw;
    return {
      tag: `v:${encodeURIComponent(canonical)}`,
      label,
      missing: false,
      ordinal: null,
      sort: numberSort(statusRank(raw, context)),
    };
  }
  if (kind === 'number') {
    const numeric = toFiniteNumber(element);
    const canonical = numeric !== null ? String(numeric) : raw.trim();
    return {
      tag: `v:${encodeURIComponent(canonical)}`,
      label: raw.trim(),
      missing: false,
      ordinal: null,
      sort: numeric !== null ? numberSort(numeric) : textSort(raw.trim()),
    };
  }
  if (kind === 'date') {
    const date = normalizeDateValue(raw);
    if (date) {
      return {
        tag: `v:${date}`,
        label: dateLabel(date, context.today),
        missing: false,
        ordinal: null,
        sort: numberSort(isoToEpochDay(date) ?? 0),
      };
    }
  }
  if (kind === 'choice') {
    const choice = findChoice(field, raw, context);
    const canonical = choice ? choice.value : raw;
    const label = choice ? choice.label : raw;
    return {
      tag: `v:${encodeURIComponent(canonical)}`,
      label,
      missing: false,
      ordinal: null,
      sort: textSort(label),
    };
  }
  return {
    tag: `v:${encodeURIComponent(raw)}`,
    label: raw,
    missing: false,
    ordinal: null,
    sort: textSort(raw),
  };
}

function entriesForRow(
  row: QueryRow,
  grouping: Grouping,
  kind: FieldKind,
  context: QueryContext,
): GroupEntry[] {
  const rawValue = row.values?.[grouping.field];
  const bucket = grouping.bucket;
  if (bucket === 'relative' || bucket === 'day' || bucket === 'week' || bucket === 'month') {
    if (isEmptyRowValue(rawValue)) return [missingDateEntry()];
    const dates = new Set<string>();
    for (const element of rowScalars(rawValue)) {
      const normalized = normalizeDateValue(String(element));
      if (normalized) dates.add(normalized);
    }
    if (!dates.size) return [missingDateEntry()];
    const entries: GroupEntry[] = [];
    const seen = new Set<string>();
    for (const date of dates) {
      const entry = dateEntry(date, bucket, context);
      if (seen.has(entry.tag)) continue;
      seen.add(entry.tag);
      entries.push(entry);
    }
    return entries;
  }
  if (isEmptyRowValue(rawValue)) return [missingValueEntry(grouping.field, context)];
  const elements = rowScalars(rawValue);
  if (!elements.length) return [missingValueEntry(grouping.field, context)];
  const entries: GroupEntry[] = [];
  const seen = new Set<string>();
  for (const element of elements) {
    const entry = valueEntry(grouping.field, element, kind, context);
    if (seen.has(entry.tag)) continue;
    seen.add(entry.tag);
    entries.push(entry);
  }
  return entries.length ? entries : [missingValueEntry(grouping.field, context)];
}

function compareBuckets(a: BucketDraft, b: BucketDraft, grouping: Grouping): number {
  if (a.missing || b.missing) {
    if (a.missing && b.missing) return compareText(a.label, b.label) || compareText(a.key, b.key);
    return a.missing ? 1 : -1;
  }
  let primary: number;
  if (grouping.bucket === 'relative') primary = (a.ordinal ?? 0) - (b.ordinal ?? 0);
  else primary = compareSortValues(a.sort, b.sort);
  if (primary !== 0) return grouping.direction === 'desc' ? -primary : primary;
  return compareText(a.label, b.label) || compareText(a.key, b.key);
}

function buildGroups(
  rows: QueryRow[],
  groupings: Grouping[],
  level: number,
  context: QueryContext,
  parentKey: string,
): RowGroup[] {
  const grouping = groupings[level] as Grouping;
  const kind = fieldKind(grouping.field, context);
  const buckets = new Map<string, BucketDraft>();
  for (const row of rows) {
    for (const entry of entriesForRow(row, grouping, kind, context)) {
      const segment = `${encodeURIComponent(grouping.field)}:${grouping.bucket}:${entry.tag}`;
      const key = parentKey ? `${parentKey}/${segment}` : segment;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          key,
          label: entry.label,
          missing: entry.missing,
          ordinal: entry.ordinal,
          sort: entry.sort,
          rows: [],
        };
        buckets.set(key, bucket);
      }
      bucket.rows.push(row);
    }
  }
  const ordered = [...buckets.values()].sort((a, b) => compareBuckets(a, b, grouping));
  return ordered.map((bucket) => ({
    key: bucket.key,
    label: bucket.label,
    field: grouping.field,
    rows: bucket.rows,
    children:
      level + 1 < groupings.length
        ? buildGroups(bucket.rows, groupings, level + 1, context, bucket.key)
        : [],
  }));
}

export function groupRows(rows: QueryRow[], groups: Grouping[], context: QueryContext): RowGroup[] {
  if (!Array.isArray(rows)) throw new Error('Invalid rows');
  const active = validateGroupings(groups);
  if (!active.length) return [];
  const unique = dedupeRowsById(rows);
  if (!unique.length) return [];
  return buildGroups(unique, active, 0, context, '');
}
