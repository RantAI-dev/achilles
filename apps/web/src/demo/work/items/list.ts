import {
  type FieldError,
  fieldError,
  jsonResponse,
  parseUuid,
  trimWhitespace,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { WorkItem } from '../state';
import { invalidFields, openWork, requireProductRead, requireProjectRead, type WorkScope } from './access';
import {
  canonicalJson,
  decodeOpaque,
  decodeQueryComponent,
  encodeOpaque,
} from './extras';
import { activeBlockers } from './graph';
import { itemMatchesSources } from './query';
import { toSummary } from './projection';
import { compareDecimalStrings, isValidNumericCursor, rankOf } from './rank';
import {
  ALLOWED_CATEGORIES,
  ALLOWED_PRIORITIES,
  normalizeTypeKey,
  parseSortValue,
  utf8Length,
  validateDateValue,
} from './validation';

interface FocusFilter {
  kind: 'product' | 'project';
  id: string;
}

interface ItemSort {
  field: string;
  descending: boolean;
}

interface ItemsFilter {
  q: string | null;
  focus: FocusFilter | null;
  projectIds: string[];
  productIds: string[];
  featureIds: string[];
  teamIds: string[];
  assigneeIds: string[];
  typeKeys: string[];
  categories: string[];
  priorities: string[];
  sprintIds: string[];
  sources: string[];
  labels: string[];
  dueFromOn: string | null;
  dueToOn: string | null;
  isBlocked: boolean | null;
  isUnassigned: boolean | null;
  isUnassignedToProject: boolean | null;
  isUnassignedToTeam: boolean | null;
  archive: 'exclude' | 'include' | 'only';
  sort: ItemSort;
  limit: number;
  cursor: string | null;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function parseBool(value: string): boolean | null {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function parseItemsQuery(
  ctx: RequestContext,
): { ok: true; filter: ItemsFilter } | { ok: false; response: Response } {
  const errors: FieldError[] = [];
  const addError = (field: string): void => {
    errors.push(fieldError(field, 'invalid_value', 'Check the value of this field.'));
  };
  const filter: ItemsFilter = {
    q: null,
    focus: null,
    projectIds: [],
    productIds: [],
    featureIds: [],
    teamIds: [],
    assigneeIds: [],
    typeKeys: [],
    categories: [],
    priorities: [],
    sprintIds: [],
    sources: [],
    labels: [],
    dueFromOn: null,
    dueToOn: null,
    isBlocked: null,
    isUnassigned: null,
    isUnassignedToProject: null,
    isUnassignedToTeam: null,
    archive: 'exclude',
    sort: { field: 'dueOn', descending: false },
    limit: 50,
    cursor: null,
  };
  let focusKind: string | null = null;
  let focusIdRaw: string | null = null;
  let hasSort = false;
  let hasArchive = false;
  let hasLimit = false;

  const rawQuery = ctx.rawQuery;
  if (rawQuery) {
    for (const pair of rawQuery.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const key = decodeQueryComponent(eq === -1 ? pair : pair.slice(0, eq));
      const val = decodeQueryComponent(eq === -1 ? '' : pair.slice(eq + 1));
      switch (key) {
        case 'q': {
          const trimmed = trimWhitespace(val);
          if (utf8Length(trimmed) > 200) addError('q');
          else if (trimmed !== '') {
            if (filter.q !== null) addError('q');
            else filter.q = trimmed;
          }
          break;
        }
        case 'focusKind':
          if (focusKind !== null) addError('focusKind');
          else focusKind = val;
          break;
        case 'focusId':
          if (focusIdRaw !== null) addError('focusId');
          else focusIdRaw = val;
          break;
        case 'projectId':
        case 'productId':
        case 'featureId':
        case 'teamId':
        case 'assigneeId':
        case 'sprintId': {
          const id = parseUuid(val);
          if (!id) addError(key);
          else {
            const target =
              key === 'projectId' ? filter.projectIds :
              key === 'productId' ? filter.productIds :
              key === 'featureId' ? filter.featureIds :
              key === 'teamId' ? filter.teamIds :
              key === 'assigneeId' ? filter.assigneeIds :
              filter.sprintIds;
            target.push(id);
          }
          break;
        }
        case 'typeId':
        case 'typeKey': {
          const checked = normalizeTypeKey(val, key);
          if (checked.ok) filter.typeKeys.push(checked.value);
          else addError(key);
          break;
        }
        case 'category':
          if (ALLOWED_CATEGORIES.includes(val)) filter.categories.push(val);
          else addError('category');
          break;
        case 'priority':
          if (ALLOWED_PRIORITIES.includes(val)) filter.priorities.push(val);
          else addError('priority');
          break;
        case 'source': {
          const trimmed = trimWhitespace(val);
          if (trimmed === '' || utf8Length(trimmed) > 60) addError('source');
          else filter.sources.push(trimmed);
          break;
        }
        case 'label': {
          const trimmed = trimWhitespace(val);
          if (trimmed === '' || utf8Length(trimmed) > 60) addError('label');
          else filter.labels.push(trimmed);
          break;
        }
        case 'dueFromOn':
        case 'dueToOn': {
          if (!validateDateValue(val, key).ok) addError(key);
          else if (key === 'dueFromOn') {
            if (filter.dueFromOn !== null) addError('dueFromOn');
            else filter.dueFromOn = val;
          } else {
            if (filter.dueToOn !== null) addError('dueToOn');
            else filter.dueToOn = val;
          }
          break;
        }
        case 'isBlocked':
        case 'isUnassigned':
        case 'isUnassignedToProject':
        case 'isUnassignedToTeam': {
          const parsed = parseBool(val);
          if (parsed === null) addError(key);
          else if (key === 'isBlocked') {
            if (filter.isBlocked !== null) addError(key);
            else filter.isBlocked = parsed;
          } else if (key === 'isUnassigned') {
            if (filter.isUnassigned !== null) addError(key);
            else filter.isUnassigned = parsed;
          } else if (key === 'isUnassignedToProject') {
            if (filter.isUnassignedToProject !== null) addError(key);
            else filter.isUnassignedToProject = parsed;
          } else {
            if (filter.isUnassignedToTeam !== null) addError(key);
            else filter.isUnassignedToTeam = parsed;
          }
          break;
        }
        case 'archive':
          if (hasArchive) addError('archive');
          else {
            hasArchive = true;
            if (val === 'exclude' || val === 'include' || val === 'only') filter.archive = val;
            else addError('archive');
          }
          break;
        case 'sort':
          if (hasSort) addError('sort');
          else {
            hasSort = true;
            const parsed = parseSortValue(val, 'sort');
            if (parsed.ok) filter.sort = parsed.value;
            else addError('sort');
          }
          break;
        case 'limit':
          if (hasLimit) addError('limit');
          else {
            hasLimit = true;
            if (!/^[+-]?\d+$/.test(val)) addError('limit');
            else {
              const parsed = Number(val);
              if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed <= 0) addError('limit');
              else filter.limit = Math.min(parsed, 100);
            }
          }
          break;
        case 'cursor':
          if (filter.cursor !== null) addError('cursor');
          else filter.cursor = val;
          break;
        default:
          addError(key);
      }
    }
  }

  if (focusKind !== null && focusIdRaw !== null) {
    const id = parseUuid(focusIdRaw);
    if (!id) addError('focusId');
    else if (focusKind === 'product' || focusKind === 'project') filter.focus = { kind: focusKind, id };
    else addError('focusKind');
  } else if (focusKind !== null) addError('focusId');
  else if (focusIdRaw !== null) addError('focusKind');

  filter.projectIds = uniqueSorted(filter.projectIds);
  filter.productIds = uniqueSorted(filter.productIds);
  filter.featureIds = uniqueSorted(filter.featureIds);
  filter.teamIds = uniqueSorted(filter.teamIds);
  filter.assigneeIds = uniqueSorted(filter.assigneeIds);
  filter.typeKeys = uniqueSorted(filter.typeKeys);
  filter.categories = uniqueSorted(filter.categories);
  filter.priorities = uniqueSorted(filter.priorities);
  filter.sprintIds = uniqueSorted(filter.sprintIds);
  filter.sources = uniqueSorted(filter.sources);
  filter.labels = uniqueSorted(filter.labels);

  if (errors.length > 0) return { ok: false, response: invalidFields(ctx.requestId, errors) };
  return { ok: true, filter };
}

function queryFingerprint(work: WorkScope, filter: ItemsFilter): string {
  return canonicalJson({
    orgId: work.caller.orgId,
    userId: work.caller.userId,
    q: filter.q,
    focus: filter.focus,
    projectIds: filter.projectIds,
    productIds: filter.productIds,
    featureIds: filter.featureIds,
    teamIds: filter.teamIds,
    assigneeIds: filter.assigneeIds,
    typeKeys: filter.typeKeys,
    categories: filter.categories,
    priorities: filter.priorities,
    sprintIds: filter.sprintIds,
    sources: filter.sources,
    labels: filter.labels,
    dueFromOn: filter.dueFromOn,
    dueToOn: filter.dueToOn,
    isBlocked: filter.isBlocked,
    isUnassigned: filter.isUnassigned,
    isUnassignedToProject: filter.isUnassignedToProject,
    isUnassignedToTeam: filter.isUnassignedToTeam,
    archive: filter.archive,
    sort: filter.sort,
  });
}

interface DecodedCursor {
  id: string;
  k: string | null;
}

function decodeItemCursor(raw: string, fingerprint: string, sort: ItemSort): DecodedCursor | null {
  const value = decodeOpaque(raw);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.q !== fingerprint) return null;
  if (typeof record.id !== 'string') return null;
  const id = parseUuid(record.id);
  if (!id) return null;
  const k = record.k;
  if (k !== null && typeof k !== 'string') return null;
  switch (sort.field) {
    case 'DueOn':
      if (k !== null && !validateDateValue(k, 'cursor').ok) return null;
      break;
    case 'CreatedAt':
    case 'UpdatedAt':
    case 'Title':
    case 'Key':
      if (typeof k !== 'string') return null;
      break;
    case 'Priority': {
      if (typeof k !== 'string' || !/^[1-4]$/.test(k)) return null;
      break;
    }
    case 'Rank': {
      if (typeof k !== 'string' || !isValidNumericCursor(k)) return null;
      break;
    }
    case 'Id':
      if (k !== null) return null;
      break;
    default:
      return null;
  }
  return { id, k: k as string | null };
}

function priorityRank(priority: string): number {
  if (priority === 'urgent') return 4;
  if (priority === 'high') return 3;
  if (priority === 'medium') return 2;
  return 1;
}

function sortKey(work: WorkScope, row: WorkItem, field: string): string | null {
  switch (field) {
    case 'DueOn':
      return row.dueOn ?? null;
    case 'CreatedAt':
      return row.createdAt;
    case 'UpdatedAt':
      return row.updatedAt;
    case 'Priority':
      return String(priorityRank(row.priority));
    case 'Title':
      return row.title.toLowerCase();
    case 'Key':
      return row.key;
    case 'Rank':
      return rankOf(work.state, row.id);
    default:
      return null;
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRows(work: WorkScope, a: WorkItem, b: WorkItem, sort: ItemSort): number {
  const direction = sort.descending ? -1 : 1;
  if (sort.field === 'DueOn') {
    const dueA = a.dueOn ?? null;
    const dueB = b.dueOn ?? null;
    if (dueA === null && dueB === null) return compareText(a.id, b.id) * direction;
    if (dueA === null) return 1;
    if (dueB === null) return -1;
    if (dueA !== dueB) return compareText(dueA, dueB) * direction;
    return compareText(a.id, b.id) * direction;
  }
  if (sort.field === 'Rank') {
    const cmp = compareDecimalStrings(rankOf(work.state, a.id), rankOf(work.state, b.id));
    if (cmp !== 0) return cmp * direction;
    return compareText(a.id, b.id) * direction;
  }
  if (sort.field === 'Id') return compareText(a.id, b.id) * direction;
  const keyA = sortKey(work, a, sort.field) ?? '';
  const keyB = sortKey(work, b, sort.field) ?? '';
  if (keyA !== keyB) return compareText(keyA, keyB) * direction;
  return compareText(a.id, b.id) * direction;
}

function isAfterCursor(work: WorkScope, row: WorkItem, sort: ItemSort, cursor: DecodedCursor): boolean {
  const idAfter = sort.descending ? row.id < cursor.id : row.id > cursor.id;
  if (sort.field === 'DueOn') {
    const due = row.dueOn ?? null;
    if (due === null) return cursor.k === null ? idAfter : true;
    if (cursor.k === null) return false;
    if (due !== cursor.k) return sort.descending ? due < cursor.k : due > cursor.k;
    return idAfter;
  }
  if (sort.field === 'Rank') {
    const cmp = compareDecimalStrings(rankOf(work.state, row.id), cursor.k ?? '0');
    if (cmp !== 0) return sort.descending ? cmp < 0 : cmp > 0;
    return idAfter;
  }
  if (sort.field === 'Id') return idAfter;
  const key = sortKey(work, row, sort.field) ?? '';
  const cursorKey = cursor.k ?? '';
  if (key !== cursorKey) return sort.descending ? key < cursorKey : key > cursorKey;
  return idAfter;
}

function productMatches(work: WorkScope, row: WorkItem, productIds: string[]): boolean {
  for (const productId of productIds) {
    if (!work.acl.product(productId)) continue;
    if (row.productIds.includes(productId)) return true;
    for (const featureId of row.featureIds) {
      const feature = work.state.features.get(featureId);
      if (feature && feature.productId === productId) return true;
    }
    if (row.projectId) {
      const links = work.state.projectLinks.get(row.projectId) ?? [];
      if (links.some((link) => link.productId === productId && (link.mode === 'all' || link.itemIds.includes(row.id)))) {
        return true;
      }
    }
  }
  return false;
}

function featureMatches(work: WorkScope, row: WorkItem, featureIds: string[]): boolean {
  return row.featureIds.some((featureId) => {
    if (!featureIds.includes(featureId)) return false;
    const feature = work.state.features.get(featureId);
    return feature !== undefined && work.acl.product(feature.productId);
  });
}

function sprintMatches(work: WorkScope, row: WorkItem, sprintIds: string[]): boolean {
  for (const sprintId of sprintIds) {
    const sprint = work.state.sprints.get(sprintId);
    if (sprint && sprint.itemIds.includes(row.id)) return true;
  }
  return false;
}

function matchesFilters(work: WorkScope, row: WorkItem, filter: ItemsFilter): boolean {
  const archived = row.isArchived || (!!row.projectId && work.state.projects.get(row.projectId)?.state === 'archived');
  if (filter.archive === 'exclude' && archived) return false;
  if (filter.archive === 'only' && !archived) return false;
  if (filter.q !== null) {
    const needle = filter.q.toLowerCase();
    if (![row.title, row.key, row.description, ...row.labels].some(v => v.toLowerCase().includes(needle))) return false;
  }
  if (filter.focus !== null) {
    if (filter.focus.kind === 'project' && row.projectId !== filter.focus.id) return false;
    if (filter.focus.kind === 'product' && !productMatches(work, row, [filter.focus.id])) return false;
  }
  if (filter.projectIds.length > 0 && ((row.projectId ?? null) === null || !filter.projectIds.includes(row.projectId!))) return false;
  if (filter.isUnassignedToProject === true && (row.projectId ?? null) !== null) return false;
  if (filter.isUnassignedToProject === false && (row.projectId ?? null) === null) return false;
  if (filter.productIds.length > 0 && !productMatches(work, row, filter.productIds)) return false;
  if (filter.featureIds.length > 0 && !featureMatches(work, row, filter.featureIds)) return false;
  if (filter.teamIds.length > 0 && ((row.teamId ?? null) === null || !filter.teamIds.includes(row.teamId!))) return false;
  if (filter.isUnassignedToTeam === true && (row.teamId ?? null) !== null) return false;
  if (filter.isUnassignedToTeam === false && (row.teamId ?? null) === null) return false;
  if (filter.assigneeIds.length > 0 && (!row.assigneeId || !filter.assigneeIds.includes(row.assigneeId))) return false;
  if (filter.isUnassigned === true && (row.assigneeId ?? null) !== null) return false;
  if (filter.isUnassigned === false && (row.assigneeId ?? null) === null) return false;
  if (filter.typeKeys.length > 0 && !filter.typeKeys.includes(row.typeKey)) return false;
  if (filter.categories.length > 0 && !filter.categories.includes(row.category)) return false;
  if (filter.priorities.length > 0 && !filter.priorities.includes(row.priority)) return false;
  if (filter.sprintIds.length > 0 && !sprintMatches(work, row, filter.sprintIds)) return false;
  if (filter.labels.length > 0 && !filter.labels.some((label) => row.labels.includes(label))) return false;
  if (filter.dueFromOn !== null && ((row.dueOn ?? null) === null || (row.dueOn ?? '') < filter.dueFromOn)) return false;
  if (filter.dueToOn !== null && ((row.dueOn ?? null) === null || (row.dueOn ?? '') > filter.dueToOn)) return false;
  if (filter.isBlocked !== null) {
    const blocked = activeBlockers(work.state, row).length > 0;
    if (blocked !== filter.isBlocked) return false;
  }
  if (filter.sources.length > 0 && !itemMatchesSources(work, row.id, filter.sources)) return false;
  return true;
}

export function handleListWorkItems(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const parsed = parseItemsQuery(ctx);
  if (!parsed.ok) return parsed.response;
  const filter = parsed.filter;

  if (filter.isUnassigned === true && filter.assigneeIds.length > 0) {
    return invalidFields(ctx.requestId, [fieldError('isUnassigned', 'invalid_value', 'Cannot combine with assigneeId.')]);
  }
  if (filter.isUnassignedToProject === true && filter.projectIds.length > 0) {
    return invalidFields(ctx.requestId, [fieldError('isUnassignedToProject', 'invalid_value', 'Cannot combine with projectId.')]);
  }
  if (filter.isUnassignedToTeam === true && filter.teamIds.length > 0) {
    return invalidFields(ctx.requestId, [fieldError('isUnassignedToTeam', 'invalid_value', 'Cannot combine with teamId.')]);
  }
  if (filter.dueFromOn !== null && filter.dueToOn !== null && filter.dueFromOn > filter.dueToOn) {
    return invalidFields(ctx.requestId, [fieldError('dueToOn', 'invalid_value', 'Check the value of this field.')]);
  }

  const fingerprint = queryFingerprint(work, filter);
  let cursor: DecodedCursor | null = null;
  if (filter.cursor !== null) {
    cursor = decodeItemCursor(filter.cursor, fingerprint, filter.sort);
    if (cursor === null) {
      return invalidFields(ctx.requestId, [fieldError('cursor', 'invalid_value', 'Use the nextCursor of a previous page.')]);
    }
  }

  if (filter.focus !== null) {
    const denied =
      filter.focus.kind === 'product'
        ? requireProductRead(work, filter.focus.id, true)
        : requireProjectRead(work, filter.focus.id, false);
    if (denied) return denied;
  }

  const rows: WorkItem[] = [];
  for (const row of work.state.items.values()) {
    if (!work.acl.item(row.id)) continue;
    if (!matchesFilters(work, row, filter)) continue;
    if (cursor !== null && !isAfterCursor(work, row, filter.sort, cursor)) continue;
    rows.push(row);
  }
  rows.sort((a, b) => compareRows(work, a, b, filter.sort));
  const page = rows.slice(0, filter.limit + 1);
  const hasMore = page.length > filter.limit;
  const dataRows = hasMore ? page.slice(0, filter.limit) : page;
  let nextCursor: string | null = null;
  if (hasMore && dataRows.length > 0) {
    const last = dataRows[dataRows.length - 1]!;
    nextCursor = encodeOpaque({ q: fingerprint, id: last.id, k: sortKey(work, last, filter.sort.field) });
  }
  return jsonResponse(
    { data: dataRows.map((row) => toSummary(work, row, true)), nextCursor },
    200,
    ctx.requestId,
  );
}
