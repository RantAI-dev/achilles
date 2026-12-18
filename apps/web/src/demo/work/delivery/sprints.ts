import { jsonResponse, readJsonObject, type FieldError } from '../../http';
import {
  audit,
  checkIntField,
  checkStringArrayField,
  checkStringField,
  cloneJson,
  conflict,
  deliveryExtras,
  denied,
  invalidBody,
  invalidField,
  itemAccess,
  lookupProject,
  lookupReceipt,
  newId,
  notFound,
  nowIso,
  paginateRows,
  parseIdValue,
  parseListQuery,
  requireIdempotencyKey,
  saveReceipt,
  trimmedText,
  validDate,
  validateKeys,
  withDeliveryContext,
  type DeliveryContext,
  type SprintSnapshotRow,
  type WorkSprintRow,
} from './shared';
import type { RequestContext } from '../../handlers/auth';

interface NewSprintInput {
  name: string;
  goal: string;
  startsOn: string;
  endsOn: string;
  itemIds: string[];
}

interface ReplaceSprintItemsInput {
  expectedVersion: number;
  itemIds: string[];
}

interface StartSprintInput {
  expectedVersion: number;
}

interface FinishSprintInput {
  expectedVersion: number;
  nextSprintId: string | null;
}

function parseNewSprint(
  obj: Record<string, unknown>
): { ok: true; value: NewSprintInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['name', 'goal', 'startsOn', 'endsOn', 'itemIds']),
    errors
  );
  checkStringField(obj, 'name', errors, { required: true });
  checkStringField(obj, 'goal', errors);
  checkStringField(obj, 'startsOn', errors, { required: true });
  checkStringField(obj, 'endsOn', errors, { required: true });
  checkStringArrayField(obj, 'itemIds', errors);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name: obj.name as string,
      goal: typeof obj.goal === 'string' ? obj.goal : '',
      startsOn: obj.startsOn as string,
      endsOn: obj.endsOn as string,
      itemIds: Array.isArray(obj.itemIds)
        ? [...(obj.itemIds as string[])]
        : [],
    },
  };
}

function parseReplaceSprintItems(
  obj: Record<string, unknown>
): { ok: true; value: ReplaceSprintItemsInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion', 'itemIds']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringArrayField(obj, 'itemIds', errors, { required: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      itemIds: [...(obj.itemIds as string[])],
    },
  };
}

function parseStartSprint(
  obj: Record<string, unknown>
): { ok: true; value: StartSprintInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { expectedVersion: obj.expectedVersion as number } };
}

function parseFinishSprint(
  obj: Record<string, unknown>
): { ok: true; value: FinishSprintInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion', 'nextSprintId']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'nextSprintId', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      nextSprintId:
        obj.nextSprintId === undefined || obj.nextSprintId === null
          ? null
          : (obj.nextSprintId as string),
    },
  };
}

function sprintView(sprint: WorkSprintRow): WorkSprintRow {
  return { ...sprint, itemIds: [...sprint.itemIds].sort() };
}

function loadSprintDetail(
  d: DeliveryContext,
  sprint: WorkSprintRow
): {
  sprint: WorkSprintRow;
  startSnapshots: SprintSnapshotRow[];
  finishSnapshots: SprintSnapshotRow[];
  carriedItemIds: string[];
  completedItemIds: string[];
} {
  const snaps = deliveryExtras(d.state).snapshots.get(sprint.id) ?? {
    startSnapshots: [],
    finishSnapshots: [],
  };
  const startSnapshots = [...snaps.startSnapshots].sort((a, b) =>
    a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0
  );
  const finishSnapshots = [...snaps.finishSnapshots].sort((a, b) =>
    a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0
  );
  return {
    sprint: sprintView(sprint),
    startSnapshots,
    finishSnapshots,
    carriedItemIds: finishSnapshots
      .filter((snap) => snap.completedAt === null)
      .map((snap) => snap.itemId),
    completedItemIds: finishSnapshots
      .filter((snap) => snap.completedAt !== null)
      .map((snap) => snap.itemId),
  };
}

function planSprintItems(
  ctx: RequestContext,
  d: DeliveryContext,
  projectId: string,
  sprintId: string,
  rawIds: readonly string[]
): { ok: true; ids: string[] } | { ok: false; response: Response } {
  if (rawIds.length > 500) return { ok: false, response: invalidField(ctx, '/itemIds') };
  const parsed: string[] = [];
  for (const raw of rawIds) {
    const id = parseIdValue(ctx, raw, '/itemIds');
    if (!id.ok) return { ok: false, response: id.response };
    if (parsed.includes(id.value)) {
      return { ok: false, response: invalidField(ctx, '/itemIds') };
    }
    parsed.push(id.value);
  }
  for (const itemId of parsed) {
    const access = itemAccess(d, itemId, true);
    if (!access.ok) return { ok: false, response: access.response };
    if (access.item.projectId !== projectId) {
      return { ok: false, response: conflict(ctx) };
    }
    for (const sprint of d.state.sprints.values()) {
      if (
        sprint.id !== sprintId &&
        sprint.itemIds.includes(itemId) &&
        sprint.status !== 'planned'
      ) {
        return { ok: false, response: conflict(ctx) };
      }
    }
  }
  return { ok: true, ids: parsed };
}

function moveItemsToSprint(
  d: DeliveryContext,
  sprintId: string,
  ids: readonly string[]
): void {
  const moving = new Set(ids);
  for (const [otherId, other] of d.state.sprints) {
    if (otherId === sprintId) continue;
    if (other.itemIds.some((itemId) => moving.has(itemId))) {
      d.state.sprints.set(otherId, {
        ...other,
        itemIds: other.itemIds.filter((itemId) => !moving.has(itemId)),
      });
    }
  }
  const target = d.state.sprints.get(sprintId) as WorkSprintRow | undefined;
  if (target) {
    d.state.sprints.set(sprintId, {
      ...target,
      itemIds: [...ids].sort(),
    });
  }
}

export function handleListSprints(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const query = parseListQuery(ctx, []);
    if (!query.ok) return query.response;
    const lookup = lookupProject(d, projectParsed.value, false);
    if (!lookup.ok) return lookup.response;
    const rows = [...d.state.sprints.values()]
      .map((sprint) => sprint as WorkSprintRow)
      .filter((sprint) => sprint.projectId === projectParsed.value)
      .map(sprintView);
    return jsonResponse(
      paginateRows(rows, query.page, (sprint) => sprint.id),
      200,
      ctx.requestId
    );
  });
}

export function handleCreateSprint(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseNewSprint(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const projectId = projectParsed.value;
    const lookup = lookupProject(d, projectId, false);
    if (!lookup.ok) return lookup.response;
    if (!lookup.value.isManager) return denied(ctx);
    const input = shape.value;
    const route = `/projects/${projectId}/sprints`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(
        cloneJson(replay.receipt.response),
        replay.receipt.status,
        ctx.requestId
      );
    }
    if ((lookup.value.project.state ?? 'active') !== 'active') {
      return conflict(ctx);
    }
    const name = trimmedText(input.name, 1, 120);
    if (name === null) return invalidField(ctx, '/name');
    const goal = trimmedText(input.goal, 0, 2000);
    if (goal === null) return invalidField(ctx, '/goal');
    if (!validDate(input.startsOn)) return invalidField(ctx, '/startsOn');
    if (!validDate(input.endsOn)) return invalidField(ctx, '/endsOn');
    if (input.endsOn < input.startsOn) return invalidField(ctx, '/endsOn');
    const sprintId = newId();
    const plan = planSprintItems(ctx, d, projectId, sprintId, input.itemIds);
    if (!plan.ok) return plan.response;
    const now = nowIso();
    const row: WorkSprintRow = {
      id: sprintId,
      projectId,
      name,
      goal,
      status: 'planned',
      startsOn: input.startsOn,
      endsOn: input.endsOn,
      startedAt: null,
      finishedAt: null,
      itemIds: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    d.state.sprints.set(sprintId, row);
    deliveryExtras(d.state).snapshots.set(sprintId, {
      startSnapshots: [],
      finishSnapshots: [],
    });
    moveItemsToSprint(d, sprintId, plan.ids);
    const result = sprintView(d.state.sprints.get(sprintId) as WorkSprintRow);
    audit(d, 'work.sprint_created', 'work_sprint', sprintId, { projectId });
    saveReceipt(d, 'POST', route, keyResult.key, input, 201, result);
    return jsonResponse(result, 201, ctx.requestId);
  });
}

export function handleGetSprint(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const sprintParsed = parseIdValue(
      ctx,
      ctx.params.sprintId ?? '',
      'sprintId'
    );
    if (!sprintParsed.ok) return sprintParsed.response;
    const sprint = d.state.sprints.get(sprintParsed.value) as WorkSprintRow | undefined;
    if (!sprint) return notFound(ctx);
    const lookup = lookupProject(d, sprint.projectId, false);
    if (!lookup.ok) return lookup.response;
    return jsonResponse(loadSprintDetail(d, sprint), 200, ctx.requestId);
  });
}

export function handleReplaceSprintItems(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseReplaceSprintItems(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const sprintParsed = parseIdValue(
      ctx,
      ctx.params.sprintId ?? '',
      'sprintId'
    );
    if (!sprintParsed.ok) return sprintParsed.response;
    const sprint = d.state.sprints.get(sprintParsed.value) as WorkSprintRow | undefined;
    if (!sprint) return notFound(ctx);
    const lookup = lookupProject(d, sprint.projectId, true);
    if (!lookup.ok) return lookup.response;
    const input = shape.value;
    if (sprint.status === 'finished' || sprint.version !== input.expectedVersion) {
      return conflict(ctx);
    }
    const plan = planSprintItems(
      ctx,
      d,
      sprint.projectId,
      sprint.id,
      input.itemIds
    );
    if (!plan.ok) return plan.response;
    moveItemsToSprint(d, sprint.id, plan.ids);
    const updated: WorkSprintRow = {
      ...sprint,
      itemIds: [...plan.ids].sort(),
      version: sprint.version + 1,
      updatedAt: nowIso(),
    };
    d.state.sprints.set(sprint.id, updated);
    audit(d, 'work.sprint_items_updated', 'work_sprint', sprint.id, {
      projectId: sprint.projectId,
    });
    return jsonResponse(loadSprintDetail(d, updated), 200, ctx.requestId);
  });
}

export function handleStartSprint(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseStartSprint(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const sprintParsed = parseIdValue(
      ctx,
      ctx.params.sprintId ?? '',
      'sprintId'
    );
    if (!sprintParsed.ok) return sprintParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const sprint = d.state.sprints.get(sprintParsed.value) as WorkSprintRow | undefined;
    if (!sprint) return notFound(ctx);
    const lookup = lookupProject(d, sprint.projectId, false);
    if (!lookup.ok) return lookup.response;
    if (!lookup.value.isManager) return denied(ctx);
    const route = `/sprints/${sprint.id}/start`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, shape.value);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(
        cloneJson(replay.receipt.response),
        replay.receipt.status,
        ctx.requestId
      );
    }
    if (
      (lookup.value.project.state ?? 'active') !== 'active' ||
      sprint.status !== 'planned' ||
      sprint.version !== shape.value.expectedVersion
    ) {
      return conflict(ctx);
    }
    const hasActive = [...d.state.sprints.values()].some(
      (candidate) =>
        candidate.projectId === sprint.projectId && candidate.status === 'active'
    );
    if (hasActive) return conflict(ctx);
    const now = nowIso();
    const updated: WorkSprintRow = {
      ...sprint,
      status: 'active',
      startedAt: now,
      version: sprint.version + 1,
      updatedAt: now,
    };
    d.state.sprints.set(sprint.id, updated);
    const startSnapshots: SprintSnapshotRow[] = [];
    for (const itemId of [...sprint.itemIds].sort()) {
      const item = d.state.items.get(itemId);
      if (!item) continue;
      startSnapshots.push({
        itemId,
        itemKey: item.key,
        itemCategory: item.category ?? 'todo',
        carriedToSprintId: null,
        completedAt: null,
      });
    }
    const extras = deliveryExtras(d.state);
    const existing = extras.snapshots.get(sprint.id);
    extras.snapshots.set(sprint.id, {
      startSnapshots,
      finishSnapshots: existing?.finishSnapshots ?? [],
    });
    audit(d, 'work.sprint_started', 'work_sprint', sprint.id, {
      projectId: sprint.projectId,
    });
    const result = loadSprintDetail(d, updated);
    saveReceipt(d, 'POST', route, keyResult.key, shape.value, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleFinishSprint(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseFinishSprint(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const sprintParsed = parseIdValue(
      ctx,
      ctx.params.sprintId ?? '',
      'sprintId'
    );
    if (!sprintParsed.ok) return sprintParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const sprint = d.state.sprints.get(sprintParsed.value) as WorkSprintRow | undefined;
    if (!sprint) return notFound(ctx);
    const lookup = lookupProject(d, sprint.projectId, false);
    if (!lookup.ok) return lookup.response;
    if (!lookup.value.isManager) return denied(ctx);
    const route = `/sprints/${sprint.id}/finish`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, shape.value);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(
        cloneJson(replay.receipt.response),
        replay.receipt.status,
        ctx.requestId
      );
    }
    if (
      (lookup.value.project.state ?? 'active') !== 'active' ||
      sprint.status !== 'active' ||
      sprint.version !== shape.value.expectedVersion
    ) {
      return conflict(ctx);
    }
    let nextSprintId: string | null = null;
    let nextSprint: WorkSprintRow | null = null;
    if (shape.value.nextSprintId !== null) {
      const nextParsed = parseIdValue(
        ctx,
        shape.value.nextSprintId,
        '/nextSprintId'
      );
      if (!nextParsed.ok) return nextParsed.response;
      nextSprintId = nextParsed.value;
      if (nextSprintId === sprint.id) return conflict(ctx);
      const candidate = d.state.sprints.get(nextSprintId) as WorkSprintRow | undefined;
      if (!candidate) return notFound(ctx);
      if (
        candidate.projectId !== sprint.projectId ||
        candidate.status !== 'planned'
      ) {
        return conflict(ctx);
      }
      nextSprint = candidate;
    }
    const now = nowIso();
    const finishSnapshots: SprintSnapshotRow[] = [];
    const carriedIds: string[] = [];
    const remainingIds: string[] = [];
    let carriedAny = false;
    for (const itemId of [...sprint.itemIds].sort()) {
      const item = d.state.items.get(itemId);
      if (!item) {
        remainingIds.push(itemId);
        continue;
      }
      const category = item.category ?? 'todo';
      const isDone = category === 'done' || category === 'declined';
      if (isDone) {
        remainingIds.push(itemId);
        finishSnapshots.push({
          itemId,
          itemKey: item.key,
          itemCategory: category,
          carriedToSprintId: null,
          completedAt: now,
        });
      } else {
        carriedAny = true;
        carriedIds.push(itemId);
        finishSnapshots.push({
          itemId,
          itemKey: item.key,
          itemCategory: category,
          carriedToSprintId: nextSprintId,
          completedAt: null,
        });
      }
    }
    const updated: WorkSprintRow = {
      ...sprint,
      status: 'finished',
      finishedAt: now,
      itemIds: remainingIds.sort(),
      version: sprint.version + 1,
      updatedAt: now,
    };
    if (nextSprint !== null && carriedAny) {
      d.state.sprints.set(nextSprint.id, {
        ...nextSprint,
        itemIds: [...new Set([...nextSprint.itemIds, ...carriedIds])].sort(),
        version: nextSprint.version + 1,
        updatedAt: now,
      });
    }
    d.state.sprints.set(sprint.id, updated);
    const extras = deliveryExtras(d.state);
    const existing = extras.snapshots.get(sprint.id);
    extras.snapshots.set(sprint.id, {
      startSnapshots: existing?.startSnapshots ?? [],
      finishSnapshots,
    });
    audit(d, 'work.sprint_finished', 'work_sprint', sprint.id, {
      projectId: sprint.projectId,
      nextSprintId,
    });
    const result = loadSprintDetail(d, updated);
    saveReceipt(d, 'POST', route, keyResult.key, shape.value, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}
