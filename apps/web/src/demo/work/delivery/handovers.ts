import { jsonResponse, readJsonObject, type FieldError } from '../../http';
import {
  audit,
  canManagePeople,
  checkIntField,
  checkStringField,
  cloneJson,
  conflict,
  deliveryExtras,
  denied,
  invalidBody,
  invalidField,
  lookupProject,
  lookupReceipt,
  newId,
  normalizeProject,
  notFound,
  nowIso,
  paginateRows,
  parseIdValue,
  parseListQuery,
  requireIdempotencyKey,
  saveReceipt,
  trimmedText,
  userCanReadProject,
  validDate,
  validateKeys,
  withDeliveryContext,
  type DeliveryContext,
  type ProjectHandoverRow,
  type WorkProjectRow,
} from './shared';
import type { RequestContext } from '../../handlers/auth';

interface NewHandoverInput {
  recipientId: string;
  summary: string;
  proof: string;
  riskAcceptanceNote: string | null;
  reviewOn: string | null;
}

interface DecideHandoverInput {
  expectedVersion: number;
  decision: string;
  reason: string | null;
}

interface ReopenInput {
  expectedVersion: number;
  reason: string;
}

function nullableString(obj: Record<string, unknown>, key: string): string | null {
  return (obj[key] as string | null | undefined) ?? null;
}

function parseNewHandover(
  obj: Record<string, unknown>
): { ok: true; value: NewHandoverInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['recipientId', 'summary', 'proof', 'riskAcceptanceNote', 'reviewOn']),
    errors
  );
  checkStringField(obj, 'recipientId', errors, { required: true });
  checkStringField(obj, 'summary', errors, { required: true });
  checkStringField(obj, 'proof', errors, { required: true });
  checkStringField(obj, 'riskAcceptanceNote', errors, { nullable: true });
  checkStringField(obj, 'reviewOn', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      recipientId: obj.recipientId as string,
      summary: obj.summary as string,
      proof: obj.proof as string,
      riskAcceptanceNote: nullableString(obj, 'riskAcceptanceNote'),
      reviewOn: nullableString(obj, 'reviewOn'),
    },
  };
}

function parseDecideHandover(
  obj: Record<string, unknown>
): { ok: true; value: DecideHandoverInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion', 'decision', 'reason']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'decision', errors, { required: true });
  checkStringField(obj, 'reason', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      decision: obj.decision as string,
      reason: nullableString(obj, 'reason'),
    },
  };
}

function parseProjectVersionAction(
  obj: Record<string, unknown>
): { ok: true; value: number } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: obj.expectedVersion as number };
}

function parseReopen(
  obj: Record<string, unknown>
): { ok: true; value: ReopenInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['expectedVersion', 'reason']), errors);
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  checkStringField(obj, 'reason', errors, { required: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      reason: obj.reason as string,
    },
  };
}

function verifyHandoverReady(
  d: DeliveryContext,
  projectId: string,
  riskAcceptanceNote: string | null
): boolean {
  const items = [...d.state.items.values()].filter(
    (item) => item.projectId === projectId
  );
  const total = items.filter((item) => (item.category ?? 'todo') !== 'declined').length;
  const open = items.filter((item) => {
    const category = item.category ?? 'todo';
    return category !== 'done' && category !== 'declined';
  }).length;
  if (total === 0 || open > 0) return false;
  const extras = deliveryExtras(d.state);
  const incompleteMilestones = [...extras.milestones.values()].some(
    (milestone) =>
      milestone.projectId === projectId &&
      milestone.isRequired &&
      milestone.status !== 'completed'
  );
  if (incompleteMilestones) return false;
  const openRisks = [...extras.risks.values()].some(
    (risk) => risk.projectId === projectId && risk.status === 'open'
  );
  if (openRisks && (riskAcceptanceNote === null || riskAcceptanceNote.trim() === '')) {
    return false;
  }
  return true;
}

function projectView(project: WorkProjectRow): WorkProjectRow {
  return {
    ...project,
    baselineTargetOn: project.baselineTargetOn ?? null,
    targetOn: project.targetOn ?? null,
    ownerTeamId: project.ownerTeamId ?? null,
    memberIds: [...project.memberIds],
  };
}

export function handleListHandovers(ctx: RequestContext): Promise<Response> {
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
    const rows = [...deliveryExtras(d.state).handovers.values()].filter(
      (handover) => handover.projectId === projectParsed.value
    );
    return jsonResponse(
      paginateRows(rows, query.page, (handover) => handover.id),
      200,
      ctx.requestId
    );
  });
}

export function handleSubmitHandover(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseNewHandover(obj);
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
    const route = `/projects/${projectId}/handovers`;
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
    const recipient = parseIdValue(ctx, input.recipientId, '/recipientId');
    if (!recipient.ok) return recipient.response;
    if (recipient.value === d.caller.userId) return denied(ctx);
    if (
      !canManagePeople(d, recipient.value) ||
      !userCanReadProject(d, recipient.value, projectId)
    ) {
      return invalidField(ctx, '/recipientId');
    }
    const summary = trimmedText(input.summary, 1, 1000);
    if (summary === null) return invalidField(ctx, '/summary');
    const proof = trimmedText(input.proof, 1, 2000);
    if (proof === null) return invalidField(ctx, '/proof');
    let riskAcceptanceNote: string | null = null;
    if (input.riskAcceptanceNote !== null) {
      riskAcceptanceNote = trimmedText(input.riskAcceptanceNote, 1, 1000);
      if (riskAcceptanceNote === null) {
        return invalidField(ctx, '/riskAcceptanceNote');
      }
    }
    if (input.reviewOn !== null && !validDate(input.reviewOn)) {
      return invalidField(ctx, '/reviewOn');
    }
    if (!verifyHandoverReady(d, projectId, riskAcceptanceNote)) {
      return conflict(ctx);
    }
    const now = nowIso();
    const id = newId();
    const row: ProjectHandoverRow = {
      id,
      projectId,
      submittedBy: d.caller.userId,
      recipientId: recipient.value,
      summary,
      proof,
      riskAcceptanceNote,
      reviewOn: input.reviewOn,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    deliveryExtras(d.state).handovers.set(id, row);
    audit(d, 'work.project_handover_submitted', 'project_handover', id, {
      projectId,
      recipientId: recipient.value,
    });
    saveReceipt(d, 'POST', route, keyResult.key, input, 201, row);
    return jsonResponse(row, 201, ctx.requestId);
  });
}

export function handleDecideHandover(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseDecideHandover(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const handoverParsed = parseIdValue(
      ctx,
      ctx.params.handoverId ?? '',
      'handoverId'
    );
    if (!handoverParsed.ok) return handoverParsed.response;
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    const extras = deliveryExtras(d.state);
    const current = extras.handovers.get(handoverParsed.value);
    if (!current) return notFound(ctx);
    const lookup = lookupProject(d, current.projectId, false);
    if (!lookup.ok) return lookup.response;
    if (
      d.acl.guest ||
      d.caller.userId !== current.recipientId ||
      d.caller.userId === current.submittedBy
    ) {
      return denied(ctx);
    }
    const input = shape.value;
    const route = `/handovers/${handoverParsed.value}/decide`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, input);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      return jsonResponse(
        cloneJson(replay.receipt.response),
        replay.receipt.status,
        ctx.requestId
      );
    }
    const project = lookup.value.project;
    if (
      current.status !== 'pending' ||
      current.version !== input.expectedVersion ||
      (project.state ?? 'active') !== 'active'
    ) {
      return conflict(ctx);
    }
    let nextStatus: string;
    let note: string | null;
    switch (input.decision) {
      case 'accept': {
        if (!verifyHandoverReady(d, current.projectId, current.riskAcceptanceNote)) {
          return conflict(ctx);
        }
        if (input.reason !== null) {
          const reason = trimmedText(input.reason, 1, 500);
          if (reason === null) return invalidField(ctx, '/reason');
          note = reason;
        } else {
          note = null;
        }
        nextStatus = 'accepted';
        d.state.projects.set(current.projectId, {
          ...project,
          state: 'closed',
          version: (project.version ?? 1) + 1,
        });
        break;
      }
      case 'return': {
        const reason = trimmedText(input.reason ?? '', 1, 500);
        if (reason === null) return invalidField(ctx, '/reason');
        note = reason;
        nextStatus = 'returned';
        break;
      }
      default:
        return invalidField(ctx, '/decision');
    }
    const now = nowIso();
    const updated: ProjectHandoverRow = {
      ...current,
      status: nextStatus,
      decidedBy: d.caller.userId,
      decidedAt: now,
      decisionNote: note,
      version: current.version + 1,
      updatedAt: now,
    };
    extras.handovers.set(updated.id, updated);
    audit(
      d,
      nextStatus === 'accepted'
        ? 'work.project_handover_accepted'
        : 'work.project_handover_returned',
      'project_handover',
      updated.id,
      { projectId: current.projectId }
    );
    saveReceipt(d, 'POST', route, keyResult.key, input, 200, updated);
    return jsonResponse(updated, 200, ctx.requestId);
  });
}

export function handleArchiveProject(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseProjectVersionAction(obj);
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
    const route = `/projects/${projectId}/archive`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, shape.value);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      const current = d.state.projects.get(projectId);
      if (!current) return notFound(ctx);
      return jsonResponse(projectView(normalizeProject(current)), 200, ctx.requestId);
    }
    const project = lookup.value.project;
    const state = project.state;
    if (
      !['active', 'closed'].includes(state) ||
      (project.version ?? 1) !== shape.value
    ) {
      return conflict(ctx);
    }
    const extras = deliveryExtras(d.state);
    const previous = extras.lifecycle.get(projectId) ?? {};
    extras.lifecycle.set(projectId, {
      ...previous,
      archivedFromState: state,
      lastActorId: d.caller.userId,
    });
    const updated: WorkProjectRow = {
      ...project,
      state: 'archived',
      version: (project.version ?? 1) + 1,
    };
    d.state.projects.set(projectId, updated);
    audit(d, 'work.project_archived', 'project', projectId, {
      fromState: state,
    });
    const result = projectView(updated);
    saveReceipt(d, 'POST', route, keyResult.key, shape.value, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleRestoreProject(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseProjectVersionAction(obj);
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
    const route = `/projects/${projectId}/restore`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, shape.value);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      const current = d.state.projects.get(projectId);
      if (!current) return notFound(ctx);
      return jsonResponse(projectView(normalizeProject(current)), 200, ctx.requestId);
    }
    const project = lookup.value.project;
    if (
      project.state !== 'archived' ||
      project.version !== shape.value
    ) {
      return conflict(ctx);
    }
    const extras = deliveryExtras(d.state);
    const storedFrom = extras.lifecycle.get(projectId)?.archivedFromState ?? null;
    let targetState: string;
    if (storedFrom === 'active' || storedFrom === 'closed') {
      targetState = storedFrom;
    } else {
      const hasAccepted = [...extras.handovers.values()].some(
        (handover) =>
          handover.projectId === projectId && handover.status === 'accepted'
      );
      targetState = hasAccepted ? 'closed' : 'active';
    }
    const updated: WorkProjectRow = {
      ...project,
      state: targetState,
      version: (project.version ?? 1) + 1,
    };
    d.state.projects.set(projectId, updated);
    audit(d, 'work.project_restored', 'project', projectId, {
      toState: targetState,
    });
    const result = projectView(updated);
    saveReceipt(d, 'POST', route, keyResult.key, shape.value, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}

export function handleReopenProject(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseReopen(obj);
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
    if (
      d.acl.guest ||
      (!lookup.value.isLead && !d.acl.admin)
    ) {
      return denied(ctx);
    }
    const route = `/projects/${projectId}/reopen`;
    const replay = lookupReceipt(d, 'POST', route, keyResult.key, shape.value);
    if (replay.kind === 'conflict') return conflict(ctx);
    if (replay.kind === 'replay') {
      const current = d.state.projects.get(projectId);
      if (!current) return notFound(ctx);
      return jsonResponse(projectView(normalizeProject(current)), 200, ctx.requestId);
    }
    const project = lookup.value.project;
    if (
      project.state !== 'closed' ||
      project.version !== shape.value.expectedVersion
    ) {
      return conflict(ctx);
    }
    const reason = trimmedText(shape.value.reason, 1, 500);
    if (reason === null) return invalidField(ctx, '/reason');
    const extras = deliveryExtras(d.state);
    const previous = extras.lifecycle.get(projectId) ?? {};
    extras.lifecycle.set(projectId, {
      ...previous,
      lastReason: reason,
      lastActorId: d.caller.userId,
    });
    const updated: WorkProjectRow = {
      ...project,
      state: 'active',
      version: (project.version ?? 1) + 1,
    };
    d.state.projects.set(projectId, updated);
    audit(d, 'work.project_reopened', 'project', projectId);
    const result = projectView(updated);
    saveReceipt(d, 'POST', route, keyResult.key, shape.value, 200, result);
    return jsonResponse(result, 200, ctx.requestId);
  });
}
