import type { RequestContext } from '../../handlers/auth';
import { errorResponse, jsonResponse, parseUuid } from '../../http';
import {
  conflictResponse,
  deniedResponse,
  isActiveInternal,
  notFoundResponse,
  readProject,
  readProduct,
  type WorkCtx,
} from './access';
import { canReadGoal, canReadInitiative, hydrateGoal, hydrateInitiative } from './hydrate';
import { getExtras, newId, nowIso, type GoalRecord, type KeyResultRecord, type Schema } from './model';
import { peekReceipt, requireIdempotencyKey, saveReceipt } from './receipt';
import { workContext, type WorkRoutes } from '../state';
import {
  defKeyResults,
  defStr,
  defStrList,
  invalidFieldResponse,
  isIsoDate,
  lengthOk,
  optKeyResults,
  optStr,
  pageOf,
  parsePage,
  parseQuery,
  pathUuid,
  readBody,
  reqInt,
  reqStr,
  textWithin,
  uniqueIds,
  updStr,
} from './validate';
import type { FieldSpec } from './validate';

const NEW_GOAL_FIELDS: Record<string, FieldSpec> = {
  title: reqStr,
  description: defStr(''),
  periodLabel: reqStr,
  startsOn: reqStr,
  endsOn: reqStr,
  ownerId: optStr,
  status: defStr('draft'),
  keyResults: defKeyResults,
  productIds: defStrList,
  projectIds: defStrList,
};
const UPDATE_GOAL_FIELDS: Record<string, FieldSpec> = {
  expectedVersion: reqInt,
  title: updStr,
  description: updStr,
  status: updStr,
  addKeyResults: optKeyResults,
};
const NEW_INITIATIVE_FIELDS: Record<string, FieldSpec> = {
  title: reqStr,
  description: defStr(''),
  ownerId: optStr,
  status: defStr('planned'),
  goalIds: defStrList,
  productIds: defStrList,
  projectIds: defStrList,
};

interface KeyResultInput {
  title: string;
  ownerId?: string | null;
}

interface NewGoalBody extends Record<string, unknown> {
  title: string;
  description: string;
  periodLabel: string;
  startsOn: string;
  endsOn: string;
  ownerId?: string | null;
  status: string;
  keyResults: KeyResultInput[];
  productIds: string[];
  projectIds: string[];
}

interface UpdateGoalBody extends Record<string, unknown> {
  expectedVersion: number;
  title?: string;
  description?: string;
  status?: string;
  addKeyResults?: KeyResultInput[];
}

interface NewInitiativeBody extends Record<string, unknown> {
  title: string;
  description: string;
  ownerId?: string | null;
  status: string;
  goalIds: string[];
  productIds: string[];
  projectIds: string[];
}

function resolveOwner(
  wc: WorkCtx,
  ctx: RequestContext,
  raw: string | null | undefined,
  fallback: string,
  field = '/ownerId',
): { ok: true; value: string } | { ok: false; response: Response } {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  const ownerId = parseUuid(raw);
  if (!ownerId || !isActiveInternal(wc, ctx, ownerId)) {
    return { ok: false, response: invalidFieldResponse(ctx, field) };
  }
  return { ok: true, value: ownerId };
}

function validateKeyResults(
  wc: WorkCtx,
  ctx: RequestContext,
  inputs: readonly KeyResultInput[],
  goalId: string,
  fallbackOwner: string,
  titleField: string,
  ownerField: string,
): { ok: true; value: KeyResultRecord[] } | { ok: false; response: Response } {
  const out: KeyResultRecord[] = [];
  for (const input of inputs) {
    const title = textWithin(input.title, 200);
    if (title === null) {
      return { ok: false, response: invalidFieldResponse(ctx, titleField, 'Use 1 to 200 characters.') };
    }
    const owner = resolveOwner(wc, ctx, input.ownerId, fallbackOwner, ownerField);
    if (!owner.ok) return owner;
    out.push({ id: newId(), goalId, title, ownerId: owner.value, version: 1 });
  }
  return { ok: true, value: out };
}

async function handleListGoals(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['limit', 'cursor']);
  if (!query.ok) return query.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  if (wc.acl.guest) return jsonResponse({ data: [], nextCursor: null }, 200, ctx.requestId);
  const rows = [...getExtras(wc.state).goals.values()]
    .filter((goal) => canReadGoal(wc, goal))
    .map((goal) => hydrateGoal(wc, goal));
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleCreateGoal(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewGoalBody>(ctx, NEW_GOAL_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  if (wc.acl.guest) return deniedResponse(ctx);
  const extras = getExtras(wc.state);
  const route = '/goals';
  const replay = peekReceipt<Schema['GoalDetail']>(wc, route, parsed.raw, key.value);
  if (replay.status === 'conflict') return errorResponse('conflict', ctx.requestId);
  if (replay.status === 'hit') {
    const record = extras.goals.get(replay.response.id);
    if (!record || !canReadGoal(wc, record)) return notFoundResponse(ctx);
    return jsonResponse(replay.response, 201, ctx.requestId);
  }

  const title = textWithin(body.title, 200);
  if (title === null) return invalidFieldResponse(ctx, '/title', 'Use 1 to 200 characters.');
  if (!lengthOk(body.description, 4000)) return invalidFieldResponse(ctx, '/description');
  const periodLabel = textWithin(body.periodLabel, 60);
  if (periodLabel === null) return invalidFieldResponse(ctx, '/periodLabel', 'Use 1 to 60 characters.');
  if (!isIsoDate(body.startsOn)) return invalidFieldResponse(ctx, '/startsOn');
  if (!isIsoDate(body.endsOn)) return invalidFieldResponse(ctx, '/endsOn');
  if (body.startsOn > body.endsOn) return invalidFieldResponse(ctx, '/endsOn');
  if (body.status !== 'draft' && body.status !== 'active') return invalidFieldResponse(ctx, '/status');
  if (body.status === 'active' && body.keyResults.length === 0) return conflictResponse(ctx);
  const owner = resolveOwner(wc, ctx, body.ownerId, wc.caller.userId);
  if (!owner.ok) return owner.response;
  const productIds = uniqueIds(ctx, body.productIds, '/productIds', 50);
  if (!productIds.ok) return productIds.response;
  const projectIds = uniqueIds(ctx, body.projectIds, '/projectIds', 50);
  if (!projectIds.ok) return projectIds.response;
  for (const productId of productIds.value) {
    const product = readProduct(wc, ctx, productId);
    if (!product.ok) return product.response;
  }
  for (const projectId of projectIds.value) {
    const project = readProject(wc, ctx, projectId);
    if (!project.ok) return project.response;
  }
  const id = newId();
  const keyResults = validateKeyResults(
    wc,
    ctx,
    body.keyResults,
    id,
    owner.value,
    '/keyResults/title',
    '/keyResults/ownerId',
  );
  if (!keyResults.ok) return keyResults.response;
  const now = nowIso();
  const goal: GoalRecord = {
    id,
    title,
    description: body.description.trim(),
    periodLabel,
    startsOn: body.startsOn,
    endsOn: body.endsOn,
    ownerId: owner.value,
    status: body.status,
    keyResults: keyResults.value,
    productIds: productIds.value,
    projectIds: projectIds.value,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  extras.goals.set(id, goal);
  ctx.store.audit(wc.caller.orgId, 'work.goal_created', 'goal', id);
  const result = hydrateGoal(wc, goal);
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 201, ctx.requestId);
}

async function handleGetGoal(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const path = pathUuid(ctx, 'goalId');
  if (!path.ok) return path.response;
  const goal = getExtras(wc.state).goals.get(path.value);
  if (!goal || !canReadGoal(wc, goal)) return notFoundResponse(ctx);
  return jsonResponse(hydrateGoal(wc, goal), 200, ctx.requestId);
}

async function handleUpdateGoal(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<UpdateGoalBody>(ctx, UPDATE_GOAL_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const path = pathUuid(ctx, 'goalId');
  if (!path.ok) return path.response;
  if (body.expectedVersion < 1) return invalidFieldResponse(ctx, '/expectedVersion');
  const goal = getExtras(wc.state).goals.get(path.value);
  if (!goal || !canReadGoal(wc, goal)) return notFoundResponse(ctx);
  if (wc.acl.guest || (goal.ownerId !== wc.caller.userId && !wc.acl.admin)) {
    return deniedResponse(ctx);
  }
  if (goal.status === 'closed') return conflictResponse(ctx);
  if (goal.version !== body.expectedVersion) return conflictResponse(ctx);
  let newKeyResults: KeyResultRecord[] = [];
  if (body.addKeyResults !== undefined) {
    const validated = validateKeyResults(
      wc,
      ctx,
      body.addKeyResults,
      goal.id,
      goal.ownerId,
      '/addKeyResults/title',
      '/addKeyResults/ownerId',
    );
    if (!validated.ok) return validated.response;
    newKeyResults = validated.value;
  }
  const nextStatus = body.status !== undefined ? body.status : goal.status;
  if (!['draft', 'active', 'closed'].includes(nextStatus)) {
    return invalidFieldResponse(ctx, '/status');
  }
  if (nextStatus === 'active' && goal.keyResults.length + newKeyResults.length === 0) {
    return conflictResponse(ctx);
  }
  const nextTitle = body.title !== undefined ? textWithin(body.title, 200) : goal.title;
  if (nextTitle === null) return invalidFieldResponse(ctx, '/title', 'Use 1 to 200 characters.');
  let nextDescription = goal.description;
  if (body.description !== undefined) {
    if (!lengthOk(body.description, 4000)) return invalidFieldResponse(ctx, '/description');
    nextDescription = body.description.trim();
  }
  goal.title = nextTitle;
  goal.description = nextDescription;
  goal.status = nextStatus;
  goal.keyResults.push(...newKeyResults);
  goal.version += 1;
  goal.updatedAt = nowIso();
  const result = hydrateGoal(wc, goal);
  ctx.store.audit(wc.caller.orgId, 'work.goal_updated', 'goal', goal.id);
  return jsonResponse(result, 200, ctx.requestId);
}

async function handleListInitiatives(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const query = parseQuery(ctx, ['limit', 'cursor']);
  if (!query.ok) return query.response;
  const page = parsePage(ctx, query.values);
  if (!page.ok) return page.response;
  if (wc.acl.guest) return jsonResponse({ data: [], nextCursor: null }, 200, ctx.requestId);
  const rows = [...getExtras(wc.state).initiatives.values()]
    .filter((initiative) => canReadInitiative(wc, initiative))
    .map((initiative) => hydrateInitiative(wc, initiative));
  return jsonResponse(pageOf(rows, (row) => row.id, page.page), 200, ctx.requestId);
}

async function handleCreateInitiative(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const parsed = await readBody<NewInitiativeBody>(ctx, NEW_INITIATIVE_FIELDS);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const key = requireIdempotencyKey(ctx);
  if (!key.ok) return key.response;
  if (wc.acl.guest) return deniedResponse(ctx);
  const extras = getExtras(wc.state);
  const route = '/initiatives';
  const replay = peekReceipt<Schema['InitiativeDetail']>(wc, route, parsed.raw, key.value);
  if (replay.status === 'conflict') return errorResponse('conflict', ctx.requestId);
  if (replay.status === 'hit') {
    const record = extras.initiatives.get(replay.response.id);
    if (!record || !canReadInitiative(wc, record)) return notFoundResponse(ctx);
    return jsonResponse(hydrateInitiative(wc, record), 201, ctx.requestId);
  }
  const title = textWithin(body.title, 200);
  if (title === null) return invalidFieldResponse(ctx, '/title', 'Use 1 to 200 characters.');
  if (!lengthOk(body.description, 4000)) return invalidFieldResponse(ctx, '/description');
  if (!['planned', 'active', 'completed', 'archived'].includes(body.status)) {
    return invalidFieldResponse(ctx, '/status');
  }
  const owner = resolveOwner(wc, ctx, body.ownerId, wc.caller.userId);
  if (!owner.ok) return owner.response;
  const goalIds = uniqueIds(ctx, body.goalIds, '/goalIds', 50);
  if (!goalIds.ok) return goalIds.response;
  const productIds = uniqueIds(ctx, body.productIds, '/productIds', 50);
  if (!productIds.ok) return productIds.response;
  const projectIds = uniqueIds(ctx, body.projectIds, '/projectIds', 50);
  if (!projectIds.ok) return projectIds.response;
  for (const goalId of goalIds.value) {
    const goal = extras.goals.get(goalId);
    if (!goal || !canReadGoal(wc, goal)) return notFoundResponse(ctx);
  }
  for (const productId of productIds.value) {
    const product = readProduct(wc, ctx, productId);
    if (!product.ok) return product.response;
  }
  for (const projectId of projectIds.value) {
    const project = readProject(wc, ctx, projectId);
    if (!project.ok) return project.response;
  }
  const now = nowIso();
  const id = newId();
  extras.initiatives.set(id, {
    id,
    title,
    description: body.description.trim(),
    ownerId: owner.value,
    status: body.status,
    goalIds: goalIds.value,
    productIds: productIds.value,
    projectIds: projectIds.value,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  ctx.store.audit(wc.caller.orgId, 'work.initiative_created', 'initiative', id);
  const record = extras.initiatives.get(id)!;
  const result = hydrateInitiative(wc, record);
  saveReceipt(wc, route, parsed.raw, key.value, result);
  return jsonResponse(result, 201, ctx.requestId);
}

async function handleGetInitiative(ctx: RequestContext): Promise<Response> {
  const wc = workContext(ctx);
  if (!wc.ok) return wc.response;
  const path = pathUuid(ctx, 'initiativeId');
  if (!path.ok) return path.response;
  if (wc.acl.guest) return notFoundResponse(ctx);
  const initiative = getExtras(wc.state).initiatives.get(path.value);
  if (!initiative || !canReadInitiative(wc, initiative)) return notFoundResponse(ctx);
  return jsonResponse(hydrateInitiative(wc, initiative), 200, ctx.requestId);
}

export const GOAL_ROUTES: WorkRoutes = [
  ['/v1/goals', true, { GET: handleListGoals, POST: [handleCreateGoal, 'json'] }],
  ['/v1/goals/:goalId', true, { GET: handleGetGoal, PATCH: [handleUpdateGoal, 'json'] }],
  ['/v1/initiatives', true, { GET: handleListInitiatives, POST: [handleCreateInitiative, 'json'] }],
  ['/v1/initiatives/:initiativeId', true, { GET: handleGetInitiative }],
];
