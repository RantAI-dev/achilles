import { jsonResponse, noContentResponse } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { randomUuid } from '../../../lib/randomUuid';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  missing,
  openWork,
  parsePathId,
  type WorkScope,
} from './access';
import {
  parseNewWorkView,
  parsePatchWorkView,
  readJsonBody,
  type NewWorkViewInput,
  type PatchWorkViewInput,
} from './bodies';
import {
  lookupReceipt,
  nextSeq,
  pageSeqRows,
  parseExpectedVersionQuery,
  parsePageQuery,
  readIdempotencyKey,
  replayResponse,
  storeReceipt,
  type SavedWorkView,
} from './extras';
import {
  parseSortValue,
  validateViewColumns,
  validateViewFilters,
  validateViewGroupBy,
  validateViewLayout,
  validateViewName,
} from './validation';

interface ValidNewView {
  name: string;
  filters: Record<string, unknown>;
  sort: string;
  layout: string;
  groupBy: string | null;
  columns: string[];
}

function validateNewView(
  work: WorkScope,
  input: NewWorkViewInput,
): { ok: true; value: ValidNewView } | { ok: false; response: Response } {
  const { ctx } = work;
  const name = validateViewName(input.name, '/name');
  if (!name.ok) return { ok: false, response: invalidField(ctx.requestId, '/name') };
  const filtersError = validateViewFilters(input.filters, '/filters');
  if (filtersError) return { ok: false, response: invalidField(ctx.requestId, '/filters') };
  if (!parseSortValue(input.sort, '/sort').ok) {
    return { ok: false, response: invalidField(ctx.requestId, '/sort') };
  }
  const layoutError = validateViewLayout(input.layout, '/layout');
  if (layoutError) return { ok: false, response: invalidField(ctx.requestId, '/layout') };
  const groupByError = validateViewGroupBy(input.groupBy, '/groupBy');
  if (groupByError) return { ok: false, response: invalidField(ctx.requestId, '/groupBy') };
  const columns = validateViewColumns(input.columns, '/columns');
  if (!columns.ok) return { ok: false, response: invalidField(ctx.requestId, '/columns') };
  return {
    ok: true,
    value: {
      name: name.value,
      filters: { ...input.filters },
      sort: input.sort,
      layout: input.layout,
      groupBy: input.groupBy,
      columns: columns.value,
    },
  };
}

interface ValidPatchView {
  name?: string;
  filters?: Record<string, unknown>;
  sort?: string;
  layout?: string;
  groupByPresent: boolean;
  groupBy?: string | null;
  columns?: string[];
}

function validatePatchView(
  work: WorkScope,
  input: PatchWorkViewInput,
): { ok: true; value: ValidPatchView } | { ok: false; response: Response } {
  const { ctx } = work;
  if (
    input.name === undefined &&
    input.filters === undefined &&
    input.sort === undefined &&
    input.layout === undefined &&
    !input.groupByPresent &&
    input.columns === undefined
  ) {
    return { ok: false, response: invalidField(ctx.requestId, '/') };
  }
  const out: ValidPatchView = { groupByPresent: input.groupByPresent };
  if (input.name !== undefined) {
    const checked = validateViewName(input.name, '/name');
    if (!checked.ok) return { ok: false, response: invalidField(ctx.requestId, '/name') };
    out.name = checked.value;
  }
  if (input.filters !== undefined) {
    const error = validateViewFilters(input.filters, '/filters');
    if (error) return { ok: false, response: invalidField(ctx.requestId, '/filters') };
    out.filters = { ...input.filters };
  }
  if (input.sort !== undefined) {
    if (!parseSortValue(input.sort, '/sort').ok) {
      return { ok: false, response: invalidField(ctx.requestId, '/sort') };
    }
    out.sort = input.sort;
  }
  if (input.layout !== undefined) {
    const error = validateViewLayout(input.layout, '/layout');
    if (error) return { ok: false, response: invalidField(ctx.requestId, '/layout') };
    out.layout = input.layout;
  }
  if (input.groupByPresent) {
    const error = validateViewGroupBy(input.groupBy ?? null, '/groupBy');
    if (error) return { ok: false, response: invalidField(ctx.requestId, '/groupBy') };
    out.groupBy = input.groupBy ?? null;
  }
  if (input.columns !== undefined) {
    const checked = validateViewColumns(input.columns, '/columns');
    if (!checked.ok) return { ok: false, response: invalidField(ctx.requestId, '/columns') };
    out.columns = checked.value;
  }
  return { ok: true, value: out };
}

function ownedView(work: WorkScope, id: string): SavedWorkView | null {
  const row = work.extras.views.get(id);
  return row && row.data.ownerId === work.caller.userId ? row.data : null;
}

export async function handleCreateWorkView(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseNewWorkView(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const key = readIdempotencyKey(ctx, false);
  if (!key.ok) return key.response;
  const validated = validateNewView(work, parsed.value);
  if (!validated.ok) return validated.response;

  const route = '/work-views';
  if (key.key !== null) {
    const existing = lookupReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value);
    if (existing.kind === 'conflict') return conflict(ctx.requestId);
    if (existing.kind === 'replay') {
      const saved = JSON.parse(existing.record.bodyJson) as { id: string };
      if (!ownedView(work, saved.id)) return missing(ctx.requestId);
      return replayResponse(existing.record, ctx.requestId);
    }
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);

  const now = ctx.store.nowIso();
  const view: SavedWorkView = {
    id: randomUuid(),
    ownerId: work.caller.userId,
    name: validated.value.name,
    filters: validated.value.filters,
    sort: validated.value.sort,
    layout: validated.value.layout,
    groupBy: validated.value.groupBy,
    columns: validated.value.columns,
    schemaVersion: 1,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  work.extras.views.set(view.id, { seq: nextSeq(work.extras), data: view });
  ctx.store.audit(work.caller.orgId, 'work.view_created', 'work_view', view.id);
  if (key.key !== null) {
    storeReceipt(work.extras, work.caller.userId, 'POST', route, key.key, parsed.value, 201, view);
  }
  return jsonResponse(view, 201, ctx.requestId);
}

export function handleListWorkViews(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const page = parsePageQuery(ctx);
  if (!page.ok) return page.response;
  const rows = [...work.extras.views.values()]
    .filter((row) => row.data.ownerId === work.caller.userId)
    .sort((a, b) => a.seq - b.seq);
  const result = pageSeqRows(rows, page.cursor, page.limit);
  if (!result) return invalidField(ctx.requestId, 'cursor');
  return jsonResponse(result, 200, ctx.requestId);
}

export function handleGetWorkView(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const viewId = parsePathId(ctx, 'viewId');
  if (!viewId.ok) return viewId.response;
  const view = ownedView(work, viewId.id);
  if (!view) return missing(ctx.requestId);
  return jsonResponse(view, 200, ctx.requestId);
}

export async function handlePatchWorkView(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parsePatchWorkView(body.body);
  if (!parsed.ok) return invalidFields(ctx.requestId, parsed.errors);
  const viewId = parsePathId(ctx, 'viewId');
  if (!viewId.ok) return viewId.response;
  if (parsed.value.expectedVersion <= 0) return invalidField(ctx.requestId, '/expectedVersion');
  const validated = validatePatchView(work, parsed.value);
  if (!validated.ok) return validated.response;
  if (work.caller.role === 'guest') return denied(ctx.requestId);

  const existing = ownedView(work, viewId.id);
  if (!existing) return missing(ctx.requestId);
  if (existing.version !== parsed.value.expectedVersion) return conflict(ctx.requestId);
  const now = ctx.store.nowIso();
  const updated: SavedWorkView = {
    ...existing,
    name: validated.value.name ?? existing.name,
    filters: validated.value.filters ?? existing.filters,
    sort: validated.value.sort ?? existing.sort,
    layout: validated.value.layout ?? existing.layout,
    groupBy: validated.value.groupByPresent ? validated.value.groupBy ?? null : existing.groupBy,
    columns: validated.value.columns ?? existing.columns,
    version: existing.version + 1,
    updatedAt: now,
  };
  const row = work.extras.views.get(existing.id);
  if (row) row.data = updated;
  ctx.store.audit(work.caller.orgId, 'work.view_updated', 'work_view', updated.id);
  return jsonResponse(updated, 200, ctx.requestId);
}

export function handleDeleteWorkView(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const viewId = parsePathId(ctx, 'viewId');
  if (!viewId.ok) return viewId.response;
  const query = parseExpectedVersionQuery(ctx, false);
  if (!query.ok) return query.response;
  if (work.caller.role === 'guest') return denied(ctx.requestId);
  const existing = ownedView(work, viewId.id);
  if (!existing) return missing(ctx.requestId);
  if (query.value !== null && existing.version !== query.value) return conflict(ctx.requestId);
  work.extras.views.delete(existing.id);
  ctx.store.audit(work.caller.orgId, 'work.view_deleted', 'work_view', existing.id);
  return noContentResponse(ctx.requestId);
}
