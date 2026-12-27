import {
  charLength,
  hasControlChars,
  jsonResponse,
  noContentResponse,
  parseUuid,
  trimWhitespace,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import {
  denied,
  invalidField,
  missing,
  openWork,
  type WorkScope,
} from '../items/access';
import { activeBlockers } from '../items/graph';
import { validateDateValue } from '../items/validation';
import type { Schema, WorkItem } from '../state';
import {
  decodeHexText,
  encodeHexText,
  parsePageQuery,
  type PageParams,
} from './pagination';
import { compareText } from './state';

interface FocusFilter {
  kind: 'product' | 'project';
  id: string;
}

interface MarkerRow {
  markerKind: string;
  itemId: string;
  itemKey: string;
  title: string;
  dateOn: string;
}

const BASE_FIELDS = new Set([
  'id',
  'key',
  'title',
  'status',
  'category',
  'type',
  'typeKey',
  'assigneeId',
  'assignee',
  'teamId',
  'team',
  'projectId',
  'project',
  'priority',
  'startOn',
  'dueOn',
  'publishOn',
  'isBlocked',
  'labels',
]);
const DEFAULT_BASE_FIELDS = [
  'id',
  'key',
  'title',
  'status',
  'type',
  'assigneeId',
  'teamId',
  'projectId',
  'priority',
  'dueOn',
];
const GROUP_BY_FIELDS = new Set(['status', 'team', 'project', 'assignee', 'type', 'priority']);

function singleFilters(
  ctx: RequestContext,
  filters: Array<[string, string]>,
): { ok: true; values: Map<string, string> } | { ok: false; response: Response } {
  const values = new Map<string, string>();
  for (const [key, value] of filters) {
    if (values.has(key)) return { ok: false, response: invalidField(ctx.requestId, `/${key}`) };
    values.set(key, value);
  }
  return { ok: true, values };
}

function parseFocus(
  ctx: RequestContext,
  values: Map<string, string>,
): { ok: true; focus: FocusFilter | null } | { ok: false; response: Response } {
  const kind = values.get('focusKind');
  const rawId = values.get('focusId');
  if (kind === undefined && rawId === undefined) return { ok: true, focus: null };
  if (kind !== undefined && rawId === undefined) {
    return { ok: false, response: invalidField(ctx.requestId, '/focusId') };
  }
  if (kind === undefined && rawId !== undefined) {
    return { ok: false, response: invalidField(ctx.requestId, '/focusKind') };
  }
  const id = parseUuid(rawId ?? '');
  if (!id) return { ok: false, response: invalidField(ctx.requestId, '/focusId') };
  if (kind !== 'product' && kind !== 'project') {
    return { ok: false, response: invalidField(ctx.requestId, '/focusKind') };
  }
  return { ok: true, focus: { kind, id } };
}

function requireFocusRead(work: WorkScope, focus: FocusFilter | null): Response | null {
  if (focus === null) return null;
  if (focus.kind === 'product') {
    const product = work.state.products.get(focus.id);
    if (!product || !work.acl.product(focus.id)) return missing(work.ctx.requestId);
    return null;
  }
  const project = work.state.projects.get(focus.id);
  if (!project || !work.acl.project(focus.id)) return missing(work.ctx.requestId);
  return null;
}

function itemContributesToProduct(work: WorkScope, item: WorkItem, productId: string): boolean {
  if (item.productIds.includes(productId)) return true;
  for (const featureId of item.featureIds) {
    const feature = work.state.features.get(featureId);
    if (feature && feature.productId === productId) return true;
  }
  const projectId = item.projectId ?? null;
  if (projectId !== null) {
    const links = work.state.projectLinks.get(projectId) ?? [];
    if (
      links.some(
        (link) =>
          link.productId === productId &&
          (link.mode === 'all' || link.itemIds.includes(item.id)),
      )
    ) {
      return true;
    }
  }
  return false;
}

function liveVisibleItems(work: WorkScope): WorkItem[] {
  const rows: WorkItem[] = [];
  for (const item of work.state.items.values()) {
    if (!work.acl.item(item.id)) continue;
    if (item.isArchived) continue;
    if (item.typeKey === 'epic') continue;
    const projectId = item.projectId ?? null;
    if (projectId !== null) {
      const project = work.state.projects.get(projectId);
      if (project && project.state === 'archived') continue;
    }
    rows.push(item);
  }
  return rows;
}

function parseBaseFields(
  ctx: RequestContext,
  raw: string | undefined,
): { ok: true; fields: string[] } | { ok: false; response: Response } {
  if (raw === undefined || trimWhitespace(raw) === '') {
    return { ok: true, fields: DEFAULT_BASE_FIELDS };
  }
  const fields: string[] = [];
  for (const part of raw.split(',')) {
    const name = trimWhitespace(part);
    if (!BASE_FIELDS.has(name)) {
      return { ok: false, response: invalidField(ctx.requestId, '/fields') };
    }
    if (!fields.includes(name)) fields.push(name);
  }
  if (fields.length === 0) return { ok: false, response: invalidField(ctx.requestId, '/fields') };
  return { ok: true, fields };
}

function parseGroupBy(
  ctx: RequestContext,
  raw: string | undefined,
): { ok: true; groupBy: string | null } | { ok: false; response: Response } {
  if (raw === undefined) return { ok: true, groupBy: null };
  const trimmed = trimWhitespace(raw);
  if (trimmed === '') return { ok: true, groupBy: null };
  if (!GROUP_BY_FIELDS.has(trimmed)) {
    return { ok: false, response: invalidField(ctx.requestId, '/groupBy') };
  }
  return { ok: true, groupBy: trimmed };
}

function parseSearch(
  ctx: RequestContext,
  raw: string | undefined,
): { ok: true; search: string | null } | { ok: false; response: Response } {
  if (raw === undefined) return { ok: true, search: null };
  const trimmed = trimWhitespace(raw);
  if (trimmed === '') return { ok: true, search: null };
  if (charLength(trimmed) > 200 || hasControlChars(trimmed)) {
    return { ok: false, response: invalidField(ctx.requestId, '/query') };
  }
  return { ok: true, search: trimmed.toLowerCase() };
}

function projectionRow(work: WorkScope, item: WorkItem, fields: string[]): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (const field of fields) {
    let value: unknown;
    switch (field) {
      case 'id':
        value = item.id;
        break;
      case 'key':
        value = item.key;
        break;
      case 'title':
        value = item.title;
        break;
      case 'status':
      case 'category':
        value = item.category;
        break;
      case 'type':
      case 'typeKey':
        value = item.typeKey;
        break;
      case 'assigneeId':
      case 'assignee':
        value = item.assigneeId ?? null;
        break;
      case 'teamId':
        value = item.teamId ?? null;
        break;
      case 'team': {
        const team = item.teamId ? work.ctx.store.teams.get(item.teamId) : undefined;
        value = team && team.orgId === work.caller.orgId ? team.name : 'No team';
        break;
      }
      case 'projectId':
        value = item.projectId ?? null;
        break;
      case 'project': {
        const project = item.projectId ? work.state.projects.get(item.projectId) : undefined;
        value = project ? project.name : 'No project';
        break;
      }
      case 'priority':
        value = item.priority;
        break;
      case 'startOn':
        value = item.startOn ?? null;
        break;
      case 'dueOn':
        value = item.dueOn ?? null;
        break;
      case 'publishOn':
        value = item.publishOn ?? null;
        break;
      case 'isBlocked':
        value = activeBlockers(work.state, item).length > 0;
        break;
      case 'labels':
        value = [...item.labels];
        break;
      default:
        continue;
    }
    const key =
      field === 'category' ? 'status' : field === 'typeKey' ? 'type' : field === 'assignee' ? 'assigneeId' : field;
    map[key] = value;
  }
  return map;
}

function groupKeyOf(work: WorkScope, item: WorkItem, groupBy: string): string | null {
  switch (groupBy) {
    case 'team': {
      const team = item.teamId ? work.ctx.store.teams.get(item.teamId) : undefined;
      return team && team.orgId === work.caller.orgId ? team.name : 'No team';
    }
    case 'project': {
      const project = item.projectId ? work.state.projects.get(item.projectId) : undefined;
      return project ? project.name : 'No project';
    }
    case 'status':
      return item.category;
    case 'type':
      return item.typeKey;
    case 'priority':
      return item.priority;
    case 'assignee':
      return item.assigneeId ?? null;
    default:
      return 'No group';
  }
}

function compareNullableText(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return compareText(a, b);
}

function groupFieldOf(groupBy: string): string {
  if (groupBy === 'assignee') return 'assigneeId';
  return groupBy;
}

export function handleBaseWorkItemsSource(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const parsed = parsePageQuery(ctx, ['focusKind', 'focusId', 'fields', 'groupBy', 'query']);
  if (!parsed.ok) return parsed.response;
  const singles = singleFilters(ctx, parsed.query.filters);
  if (!singles.ok) return singles.response;
  const focusRes = parseFocus(ctx, singles.values);
  if (!focusRes.ok) return focusRes.response;
  const fieldsRes = parseBaseFields(ctx, singles.values.get('fields'));
  if (!fieldsRes.ok) return fieldsRes.response;
  const groupRes = parseGroupBy(ctx, singles.values.get('groupBy'));
  if (!groupRes.ok) return groupRes.response;
  const searchRes = parseSearch(ctx, singles.values.get('query'));
  if (!searchRes.ok) return searchRes.response;
  const focus = focusRes.focus;
  const focusError = requireFocusRead(work, focus);
  if (focusError) return focusError;

  const rows = liveVisibleItems(work).filter((item) => {
    if (searchRes.search !== null) {
      const needle = searchRes.search;
      if (!item.title.toLowerCase().includes(needle) && !item.key.toLowerCase().includes(needle)) {
        return false;
      }
    }
    if (focus !== null) {
      if (focus.kind === 'project') {
        if (item.projectId !== focus.id) return false;
      } else if (!itemContributesToProduct(work, item, focus.id)) {
        return false;
      }
    }
    return true;
  });
  rows.sort((a, b) => compareText(a.id, b.id));
  const page: PageParams = parsed.query.page;

  if (groupRes.groupBy !== null) {
    const groupBy = groupRes.groupBy;
    const counts = new Map<string | null, number>();
    for (const row of rows) {
      const key = groupKeyOf(work, row, groupBy);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const groups = [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || compareNullableText(a[0], b[0]),
    );
    let start = 0;
    if (page.cursor !== null) {
      const decoded = page.cursor === '' ? '' : decodeHexText(page.cursor);
      if (decoded === null) return invalidField(ctx.requestId, '/cursor');
      const target = decoded === '' || decoded === '\0' ? null : decoded;
      const index = groups.findIndex(([key]) => key === target);
      if (index === -1) return invalidField(ctx.requestId, '/cursor');
      start = index + 1;
    }
    const remaining = groups.slice(start);
    const pageItems = remaining.slice(0, page.limit);
    const hasMore = remaining.length > page.limit;
    const nextCursor =
      hasMore && pageItems.length > 0
        ? encodeHexText(pageItems[pageItems.length - 1]![0] ?? '\0')
        : null;
    const field = groupFieldOf(groupBy);
    const data = pageItems.map(([key, count]) => ({ [field]: key, count }));
    return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
  }

  let cursor: string | null = null;
  if (page.cursor !== null) {
    cursor = parseUuid(page.cursor);
    if (!cursor) return invalidField(ctx.requestId, '/cursor');
  }
  const filtered = cursor === null ? rows : rows.filter((row) => row.id > cursor);
  const dataRows = filtered.slice(0, page.limit);
  const hasMore = filtered.length > page.limit;
  const nextCursor =
    hasMore && dataRows.length > 0 ? dataRows[dataRows.length - 1]!.id : null;
  const data = dataRows.map((row) => projectionRow(work, row, fieldsRes.fields));
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

export function handleForbiddenBaseWrite(ctx: RequestContext): Response {
  return denied(ctx.requestId);
}

function tupleAfter(
  marker: { dateOn: string; markerKind: string; itemId: string },
  cursor: [string, string, string],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    const value = index === 0 ? marker.dateOn : index === 1 ? marker.markerKind : marker.itemId;
    if (value !== cursor[index]) return value > cursor[index]!;
  }
  return false;
}

const calendars = new WeakMap<WorkScope['state'], Map<string, Map<string, string>>>();

function sources(work: WorkScope) {
  let byUser = calendars.get(work.state);
  if (!byUser) calendars.set(work.state, byUser = new Map());
  let selected = byUser.get(work.caller.userId);
  if (!selected) byUser.set(work.caller.userId, selected = new Map());
  return selected;
}

export function calendarPreference(ctx: RequestContext, change?: boolean): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const kind = ctx.params.kind;
  const id = parseUuid(ctx.params.id ?? '');
  if (!id) return invalidField(ctx.requestId, '/id');
  if (kind !== 'product' && kind !== 'project' && kind !== 'item') return invalidField(ctx.requestId, '/kind');
  const selected = sources(work);
  const key = kind + ':' + id;
  if (change === false) selected.delete(key);
  else {
    if (!work.acl[kind](id)) return missing(ctx.requestId);
    if (change === undefined) return jsonResponse({ enabled: selected.has(key) }, 200, ctx.requestId);
    selected.set(key, id);
  }
  return noContentResponse(ctx.requestId);
}

export function handleWorkCalendarMarkers(ctx: RequestContext, personal = false): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const parsed = parsePageQuery(ctx, ['fromOn', 'toOn', 'focusKind', 'focusId']);
  if (!parsed.ok) return parsed.response;
  const singles = singleFilters(ctx, parsed.query.filters);
  if (!singles.ok) return singles.response;
  const fromOn = singles.values.get('fromOn');
  const toOn = singles.values.get('toOn');
  if (fromOn === undefined) return invalidField(ctx.requestId, '/fromOn');
  if (toOn === undefined) return invalidField(ctx.requestId, '/toOn');
  const focusRes = parseFocus(ctx, singles.values);
  if (!focusRes.ok) return focusRes.response;
  const fromCheck = validateDateValue(fromOn, '/fromOn');
  if (!fromCheck.ok) return invalidField(ctx.requestId, '/fromOn');
  const toCheck = validateDateValue(toOn, '/toOn');
  if (!toCheck.ok) return invalidField(ctx.requestId, '/toOn');
  if (fromOn > toOn) return invalidField(ctx.requestId, '/toOn');
  const focus = focusRes.focus;
  const focusError = requireFocusRead(work, focus);
  if (focusError) return focusError;

  const selected = personal ? sources(work) : null;
  const products = selected ? [...selected].filter(([key, id]) =>
    key.startsWith('product:') && work.acl.product(id) && !work.state.products.get(id)?.isArchived,
  ) : [];
  const markers: MarkerRow[] = [];
  for (const item of liveVisibleItems(work)) {
    if (focus !== null) {
      if (focus.kind === 'project') {
        if (item.projectId !== focus.id) continue;
      } else if (!itemContributesToProduct(work, item, focus.id)) {
        continue;
      }
    }
    if (selected && !selected.has('item:' + item.id) && !selected.has('project:' + item.projectId)
      && !products.some(([, id]) => itemContributesToProduct(work, item, id))) continue;
    const dueOn = item.dueOn ?? null;
    const publishOn = item.publishOn ?? null;
    if (
      dueOn !== null &&
      dueOn >= fromOn &&
      dueOn <= toOn &&
      item.category !== 'done' &&
      item.category !== 'declined'
    ) {
      markers.push({
        markerKind: 'deadline',
        itemId: item.id,
        itemKey: item.key,
        title: item.title,
        dateOn: dueOn,
      });
    }
    if (publishOn !== null && publishOn >= fromOn && publishOn <= toOn) {
      markers.push({
        markerKind: 'publication',
        itemId: item.id,
        itemKey: item.key,
        title: item.title,
        dateOn: publishOn,
      });
    }
  }
  markers.sort((a, b) => {
    const dateOrder = compareText(a.dateOn, b.dateOn);
    if (dateOrder !== 0) return dateOrder;
    const kindOrder = compareText(a.markerKind, b.markerKind);
    if (kindOrder !== 0) return kindOrder;
    return compareText(a.itemId, b.itemId);
  });
  const page = parsed.query.page;
  let after: [string, string, string] | null = null;
  if (page.cursor !== null) {
    const text = decodeHexText(page.cursor);
    if (text === null) return invalidField(ctx.requestId, '/cursor');
    const parts = text.split('\n');
    if (parts.length !== 3) return invalidField(ctx.requestId, '/cursor');
    const dateCheck = validateDateValue(parts[0]!, '/cursor');
    if (!dateCheck.ok) return invalidField(ctx.requestId, '/cursor');
    after = [parts[0]!, parts[1]!, parts[2]!];
  }
  const filtered = after === null ? markers : markers.filter((marker) => tupleAfter(marker, after!));
  const dataRows = filtered.slice(0, page.limit);
  const hasMore = filtered.length > page.limit;
  const nextCursor =
    hasMore && dataRows.length > 0
      ? encodeHexText(
          `${dataRows[dataRows.length - 1]!.dateOn}\n${dataRows[dataRows.length - 1]!.markerKind}\n${dataRows[dataRows.length - 1]!.itemId}`,
        )
      : null;
  const data: Schema['CalendarMarker'][] = dataRows.map((marker) => ({
    markerKind: marker.markerKind,
    itemId: marker.itemId,
    itemKey: marker.itemKey,
    title: marker.title,
    dateOn: marker.dateOn,
    hasOpenAccess: true,
  }));
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}
