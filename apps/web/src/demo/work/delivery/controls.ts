import { jsonResponse, readJsonObject, type FieldError } from '../../http';
import {
  audit,
  checkBoolField,
  checkIntField,
  checkStringField,
  cloneJson,
  conflict,
  deliveryExtras,
  hasBudgetAccess,
  invalidBody,
  invalidField,
  loadBudget,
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
  todayIso,
  trimmedText,
  userCanReadProject,
  validDate,
  validateKeys,
  withDeliveryContext,
  type ProjectControls,
  type ProjectMilestoneRow,
  type ProjectTargetChangeRow,
  type WorkProjectRow,
} from './shared';
import type { RequestContext } from '../../handlers/auth';

interface NewMilestoneInput {
  title: string;
  ownerId: string;
  targetOn: string;
  isRequired: boolean | null;
  notes: string;
}

interface PatchMilestoneInput {
  expectedVersion: number;
  title: string | null;
  ownerId: string | null;
  targetOn: string | null;
  isRequired: boolean | null;
  status: string | null;
  notes: string | null;
}

interface NewTargetChangeInput {
  expectedVersion: number;
  newTargetOn: string;
  reason: string;
}

function nullableString(obj: Record<string, unknown>, key: string): string | null {
  return (obj[key] as string | null | undefined) ?? null;
}

function parseNewMilestone(
  obj: Record<string, unknown>
): { ok: true; value: NewMilestoneInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['title', 'ownerId', 'targetOn', 'isRequired', 'notes']),
    errors
  );
  checkStringField(obj, 'title', errors, { required: true });
  checkStringField(obj, 'ownerId', errors, { required: true });
  checkStringField(obj, 'targetOn', errors, { required: true });
  checkBoolField(obj, 'isRequired', errors, { nullable: true });
  checkStringField(obj, 'notes', errors);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title: obj.title as string,
      ownerId: obj.ownerId as string,
      targetOn: obj.targetOn as string,
      isRequired:
        obj.isRequired === undefined || obj.isRequired === null
          ? null
          : (obj.isRequired as boolean),
      notes: typeof obj.notes === 'string' ? obj.notes : '',
    },
  };
}

function parsePatchMilestone(
  obj: Record<string, unknown>
): { ok: true; value: PatchMilestoneInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set([
      'expectedVersion',
      'title',
      'ownerId',
      'targetOn',
      'isRequired',
      'status',
      'notes',
    ]),
    errors
  );
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  for (const key of ['title', 'ownerId', 'targetOn', 'status', 'notes']) {
    checkStringField(obj, key, errors, { nullable: true });
  }
  checkBoolField(obj, 'isRequired', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      title: nullableString(obj, 'title'),
      ownerId: nullableString(obj, 'ownerId'),
      targetOn: nullableString(obj, 'targetOn'),
      isRequired:
        obj.isRequired === undefined || obj.isRequired === null
          ? null
          : (obj.isRequired as boolean),
      status: nullableString(obj, 'status'),
      notes: nullableString(obj, 'notes'),
    },
  };
}

function parseNewTargetChange(
  obj: Record<string, unknown>
): { ok: true; value: NewTargetChangeInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion', 'newTargetOn', 'reason']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'newTargetOn', errors, { required: true });
  checkStringField(obj, 'reason', errors, { required: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      newTargetOn: obj.newTargetOn as string,
      reason: obj.reason as string,
    },
  };
}

function highestDate(values: readonly (string | null | undefined)[]): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (value !== null && value !== undefined && (result === null || value > result)) {
      result = value;
    }
  }
  return result;
}

function isActiveCategory(category: string): boolean {
  return category !== 'done' && category !== 'declined';
}

export function handleGetControls(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const lookup = lookupProject(d, projectParsed.value, false);
    if (!lookup.ok) return lookup.response;
    const project = lookup.value.project;
    const projectId = project.id;
    const today = todayIso();
    const items = [...d.state.items.values()]
      .filter((item) => item.projectId === projectId)
      .map((item) => ({ ...item, categoryValue: item.category ?? 'todo' }));
    const deliverableTotal = items.filter(
      (item) => item.categoryValue !== 'declined'
    ).length;
    const deliverableDone = items.filter(
      (item) => item.categoryValue === 'done'
    ).length;
    const overdueTasks = items.filter(
      (item) =>
        isActiveCategory(item.categoryValue) &&
        item.dueOn != null &&
        item.dueOn < today
    ).length;
    const targetOn = project.targetOn ?? null;
    const targetExceeded =
      targetOn === null
        ? 0
        : items.filter((item) => {
            if (!isActiveCategory(item.categoryValue)) return false;
            const effective = highestDate([item.dueOn, item.publishOn]);
            return effective !== null && effective > targetOn;
          }).length;
    const dueAfterPublish = items.filter(
      (item) =>
        isActiveCategory(item.categoryValue) &&
        item.dueOn != null &&
        item.publishOn != null &&
        item.dueOn > item.publishOn
    ).length;
    const blockedTasks = items.filter((item) => {
      if (!isActiveCategory(item.categoryValue)) return false;
      return (item.blockedByIds ?? []).some((blockerId) => {
        const blocker = d.state.items.get(blockerId);
        return (
          blocker !== undefined &&
          isActiveCategory(blocker.category ?? 'todo')
        );
      });
    }).length;
    const extras = deliveryExtras(d.state);
    const overdueMilestones = [...extras.milestones.values()].filter(
      (milestone) =>
        milestone.projectId === projectId &&
        milestone.isRequired &&
        milestone.status !== 'completed' &&
        milestone.targetOn < today
    ).length;
    const openHighRiskCount = [...extras.risks.values()].filter(
      (risk) =>
        risk.projectId === projectId &&
        risk.status === 'open' &&
        risk.severity === 'high'
    ).length;
    const pendingHandover = [...extras.handovers.values()]
      .filter(
        (handover) =>
          handover.projectId === projectId && handover.status === 'pending'
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
    const pendingHandoverId = pendingHandover?.id ?? null;
    const budget = hasBudgetAccess(
      d,
      projectId,
      lookup.value.isLead,
      false
    )
      ? loadBudget(d, projectId)
      : null;
    const healthReasons: string[] = [];
    if (overdueTasks > 0) healthReasons.push('overdue_task');
    if (blockedTasks > 0) healthReasons.push('blocked_task');
    if (overdueMilestones > 0) healthReasons.push('overdue_milestone');
    if (targetExceeded > 0) healthReasons.push('target_exceeded');
    if (dueAfterPublish > 0) healthReasons.push('due_after_publish');
    if (openHighRiskCount > 0) healthReasons.push('high_risk');
    if (budget?.isOverrun) healthReasons.push('budget_overrun');
    const state = project.state ?? 'active';
    const health =
      state === 'archived'
        ? 'archived'
        : state === 'closed'
          ? 'accepted'
          : healthReasons.length > 0
            ? 'at_risk'
            : deliverableTotal === 0
              ? 'planning'
              : deliverableTotal === deliverableDone
                ? 'complete'
                : 'on_track';
    const result: ProjectControls = {
      projectId,
      state,
      version: project.version ?? 1,
      health,
      healthReasons,
      baselineTargetOn: project.baselineTargetOn ?? null,
      targetOn,
      deliverableTotal,
      deliverableDone,
      openHighRiskCount,
      pendingHandoverId,
      budget,
    };
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleListMilestones(ctx: RequestContext): Promise<Response> {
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
    const rows = [...deliveryExtras(d.state).milestones.values()].filter(
      (milestone) => milestone.projectId === projectParsed.value
    );
    return jsonResponse(
      paginateRows(rows, query.page, (milestone) => milestone.id),
      200,
      ctx.requestId
    );
  });
}

export function handleCreateMilestone(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseNewMilestone(obj);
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
    const access = lookupProject(d, projectId, true);
    if (!access.ok) return access.response;
    const input = shape.value;
    const route = `/projects/${projectId}/milestones`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(
        cloneJson(replay.receipt.response),
        replay.receipt.status,
        ctx.requestId
      );
    }
    const title = trimmedText(input.title, 1, 160);
    if (title === null) return invalidField(ctx, '/title');
    const owner = parseIdValue(ctx, input.ownerId, '/ownerId');
    if (!owner.ok) return owner.response;
    if (!userCanReadProject(d, owner.value, projectId)) {
      return invalidField(ctx, '/ownerId');
    }
    if (!validDate(input.targetOn)) return invalidField(ctx, '/targetOn');
    const isRequired = input.isRequired ?? true;
    const notes = trimmedText(input.notes, 0, 2000);
    if (notes === null) return invalidField(ctx, '/notes');
    const now = nowIso();
    const id = newId();
    const row: ProjectMilestoneRow = {
      id,
      projectId,
      title,
      ownerId: owner.value,
      targetOn: input.targetOn,
      baselineTargetOn: input.targetOn,
      isRequired,
      status: 'planned',
      completedAt: null,
      notes,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    deliveryExtras(d.state).milestones.set(id, row);
    audit(d, 'work.project_milestone_created', 'project_milestone', id, {
      projectId,
    });
    saveReceipt(d, 'POST', route, keyResult.key, input, 201, row);
    return jsonResponse(row, 201, ctx.requestId);
  });
}

export function handleUpdateMilestone(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parsePatchMilestone(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const milestoneParsed = parseIdValue(
      ctx,
      ctx.params.milestoneId ?? '',
      'milestoneId'
    );
    if (!milestoneParsed.ok) return milestoneParsed.response;
    const projectId = projectParsed.value;
    const access = lookupProject(d, projectId, true);
    if (!access.ok) return access.response;
    const extras = deliveryExtras(d.state);
    const current = extras.milestones.get(milestoneParsed.value);
    if (!current || current.projectId !== projectId) return notFound(ctx);
    if (current.version !== shape.value.expectedVersion) return conflict(ctx);
    const input = shape.value;
    let title = current.title;
    if (input.title !== null) {
      const value = trimmedText(input.title, 1, 160);
      if (value === null) return invalidField(ctx, '/title');
      title = value;
    }
    let ownerId = current.ownerId;
    if (input.ownerId !== null) {
      const owner = parseIdValue(ctx, input.ownerId, '/ownerId');
      if (!owner.ok) return owner.response;
      if (!userCanReadProject(d, owner.value, projectId)) {
        return invalidField(ctx, '/ownerId');
      }
      ownerId = owner.value;
    }
    let targetOn = current.targetOn;
    if (input.targetOn !== null) {
      if (!validDate(input.targetOn)) return invalidField(ctx, '/targetOn');
      targetOn = input.targetOn;
    }
    const isRequired = input.isRequired ?? current.isRequired;
    let status = current.status;
    if (input.status !== null) {
      if (!['planned', 'completed', 'missed'].includes(input.status)) {
        return invalidField(ctx, '/status');
      }
      status = input.status;
    }
    let notes = current.notes;
    if (input.notes !== null) {
      const value = trimmedText(input.notes, 0, 2000);
      if (value === null) return invalidField(ctx, '/notes');
      notes = value;
    }
    const now = nowIso();
    const completedAt =
      status === 'completed' ? (current.completedAt ?? now) : null;
    const updated: ProjectMilestoneRow = {
      ...current,
      title,
      ownerId,
      targetOn,
      isRequired,
      status,
      completedAt,
      notes,
      version: current.version + 1,
      updatedAt: now,
    };
    extras.milestones.set(updated.id, updated);
    audit(d, 'work.project_milestone_updated', 'project_milestone', updated.id, {
      projectId,
      status,
    });
    return jsonResponse(updated, 200, ctx.requestId);
  });
}

export function handleListTargetChanges(ctx: RequestContext): Promise<Response> {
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
    const version = lookup.value.project.version ?? 1;
    const rows = [...deliveryExtras(d.state).targetChanges.values()]
      .filter((change) => change.projectId === projectParsed.value)
      .map((change) => ({ ...change, projectVersion: version }));
    return jsonResponse(
      paginateRows(rows, query.page, (change) => change.id),
      200,
      ctx.requestId
    );
  });
}

export function handleRecordTargetChange(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseNewTargetChange(obj);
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
    const access = lookupProject(d, projectId, true);
    if (!access.ok) return access.response;
    const input = shape.value;
    const route = `/projects/${projectId}/target-changes`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(
        cloneJson(replay.receipt.response),
        replay.receipt.status,
        ctx.requestId
      );
    }
    const project: WorkProjectRow = access.value.project;
    if ((project.version ?? 1) !== input.expectedVersion) return conflict(ctx);
    if (!validDate(input.newTargetOn)) {
      return invalidField(ctx, '/newTargetOn');
    }
    const reason = trimmedText(input.reason, 1, 500);
    if (reason === null) return invalidField(ctx, '/reason');
    const previousTargetOn = project.targetOn ?? null;
    const baselineTargetOn =
      project.baselineTargetOn ?? project.targetOn ?? input.newTargetOn;
    const nextProject: WorkProjectRow = {
      ...project,
      baselineTargetOn,
      targetOn: input.newTargetOn,
      version: (project.version ?? 1) + 1,
    };
    d.state.projects.set(projectId, nextProject);
    const impactedTaskCount = [...d.state.items.values()].filter((item) => {
      if (item.projectId !== projectId) return false;
      if (!isActiveCategory(item.category ?? 'todo')) return false;
      const effective = highestDate([item.dueOn, item.publishOn]);
      return effective !== null && effective > input.newTargetOn;
    }).length;
    const impactedMilestoneCount = [
      ...deliveryExtras(d.state).milestones.values(),
    ].filter(
      (milestone) =>
        milestone.projectId === projectId &&
        milestone.status !== 'completed' &&
        milestone.targetOn > input.newTargetOn
    ).length;
    const now = nowIso();
    const id = newId();
    const result: ProjectTargetChangeRow = {
      id,
      projectId,
      actorId: d.caller.userId,
      baselineTargetOn,
      previousTargetOn,
      newTargetOn: input.newTargetOn,
      reason,
      impactedTaskCount,
      impactedMilestoneCount,
      projectVersion: nextProject.version,
      createdAt: now,
    };
    deliveryExtras(d.state).targetChanges.set(id, result);
    audit(d, 'work.project_target_changed', 'project', projectId, {
      changeId: id,
    });
    saveReceipt(d, 'POST', route, keyResult.key, input, 201, result);
    return jsonResponse(result, 201, ctx.requestId);
  });
}
