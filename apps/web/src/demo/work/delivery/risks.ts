import { jsonResponse, readJsonObject, type FieldError } from '../../http';
import {
  audit,
  checkIntField,
  checkStringField,
  cloneJson,
  conflict,
  denied,
  deliveryExtras,
  invalidBody,
  invalidField,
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
  userCanReadProject,
  validDate,
  validateKeys,
  withDeliveryContext,
  type ProjectRiskRow,
} from './shared';
import type { RequestContext } from '../../handlers/auth';

interface NewRiskInput {
  title: string;
  ownerId: string;
  severity: string;
  mitigation: string;
  targetOn: string | null;
}

interface PatchRiskInput {
  expectedVersion: number;
  title: string | null;
  ownerId: string | null;
  severity: string | null;
  mitigation: string | null;
  targetOn: string | null;
  status: string | null;
  resolutionNote: string | null;
}

function nullableString(obj: Record<string, unknown>, key: string): string | null {
  return (obj[key] as string | null | undefined) ?? null;
}

function parseNewRisk(
  obj: Record<string, unknown>
): { ok: true; value: NewRiskInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set(['title', 'ownerId', 'severity', 'mitigation', 'targetOn']),
    errors
  );
  checkStringField(obj, 'title', errors, { required: true });
  checkStringField(obj, 'ownerId', errors, { required: true });
  checkStringField(obj, 'severity', errors, { required: true });
  checkStringField(obj, 'mitigation', errors);
  checkStringField(obj, 'targetOn', errors, { nullable: true });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title: obj.title as string,
      ownerId: obj.ownerId as string,
      severity: obj.severity as string,
      mitigation: typeof obj.mitigation === 'string' ? obj.mitigation : '',
      targetOn: nullableString(obj, 'targetOn'),
    },
  };
}

function parsePatchRisk(
  obj: Record<string, unknown>
): { ok: true; value: PatchRiskInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set([
      'expectedVersion',
      'title',
      'ownerId',
      'severity',
      'mitigation',
      'targetOn',
      'status',
      'resolutionNote',
    ]),
    errors
  );
  checkIntField(obj, 'expectedVersion', errors, { required: true });
  for (const key of [
    'title',
    'ownerId',
    'severity',
    'mitigation',
    'targetOn',
    'status',
    'resolutionNote',
  ]) {
    checkStringField(obj, key, errors, { nullable: true });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      expectedVersion: obj.expectedVersion as number,
      title: nullableString(obj, 'title'),
      ownerId: nullableString(obj, 'ownerId'),
      severity: nullableString(obj, 'severity'),
      mitigation: nullableString(obj, 'mitigation'),
      targetOn: nullableString(obj, 'targetOn'),
      status: nullableString(obj, 'status'),
      resolutionNote: nullableString(obj, 'resolutionNote'),
    },
  };
}

export function handleListRisks(ctx: RequestContext): Promise<Response> {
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
    const rows = [...deliveryExtras(d.state).risks.values()].filter(
      (risk) => risk.projectId === projectParsed.value
    );
    return jsonResponse(
      paginateRows(rows, query.page, (risk) => risk.id),
      200,
      ctx.requestId
    );
  });
}

export function handleCreateRisk(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseNewRisk(obj);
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
    const route = `/projects/${projectId}/risks`;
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
    if (!['low', 'medium', 'high'].includes(input.severity)) {
      return invalidField(ctx, '/severity');
    }
    if (input.targetOn !== null && !validDate(input.targetOn)) {
      return invalidField(ctx, '/targetOn');
    }
    const mitigation = trimmedText(input.mitigation, 0, 2000);
    if (mitigation === null) return invalidField(ctx, '/mitigation');
    const now = nowIso();
    const id = newId();
    const row: ProjectRiskRow = {
      id,
      projectId,
      title,
      ownerId: owner.value,
      severity: input.severity,
      mitigation,
      targetOn: input.targetOn,
      status: 'open',
      resolutionNote: '',
      resolvedBy: null,
      resolvedAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    deliveryExtras(d.state).risks.set(id, row);
    audit(d, 'work.project_risk_created', 'project_risk', id, {
      projectId,
      severity: input.severity,
    });
    saveReceipt(d, 'POST', route, keyResult.key, input, 201, row);
    return jsonResponse(row, 201, ctx.requestId);
  });
}

export function handleUpdateRisk(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parsePatchRisk(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const riskParsed = parseIdValue(ctx, ctx.params.riskId ?? '', 'riskId');
    if (!riskParsed.ok) return riskParsed.response;
    const projectId = projectParsed.value;
    const access = lookupProject(d, projectId, false);
    if (!access.ok) return access.response;
    if ((access.value.project.state ?? 'active') !== 'active') {
      return conflict(ctx);
    }
    const extras = deliveryExtras(d.state);
    const current = extras.risks.get(riskParsed.value);
    if (!current || current.projectId !== projectId) return notFound(ctx);
    if (!access.value.isManager && current.ownerId !== d.caller.userId) {
      return denied(ctx);
    }
    if (d.acl.guest) return denied(ctx);
    const input = shape.value;
    if (current.version !== input.expectedVersion) return conflict(ctx);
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
    let severity = current.severity;
    if (input.severity !== null) {
      if (!['low', 'medium', 'high'].includes(input.severity)) {
        return invalidField(ctx, '/severity');
      }
      severity = input.severity;
    }
    let mitigation = current.mitigation;
    if (input.mitigation !== null) {
      const value = trimmedText(input.mitigation, 0, 2000);
      if (value === null) return invalidField(ctx, '/mitigation');
      mitigation = value;
    }
    let targetOn = current.targetOn;
    if (input.targetOn !== null) {
      if (!validDate(input.targetOn)) return invalidField(ctx, '/targetOn');
      targetOn = input.targetOn;
    }
    let status = current.status;
    if (input.status !== null) {
      if (!['open', 'mitigated', 'accepted', 'resolved'].includes(input.status)) {
        return invalidField(ctx, '/status');
      }
      status = input.status;
    }
    let resolutionNote = current.resolutionNote;
    if (input.resolutionNote !== null) {
      const value = trimmedText(input.resolutionNote, 0, 2000);
      if (value === null) return invalidField(ctx, '/resolutionNote');
      resolutionNote = value;
    }
    if (
      (status === 'resolved' || status === 'accepted') &&
      resolutionNote === ''
    ) {
      return invalidField(ctx, '/resolutionNote');
    }
    const now = nowIso();
    const resolved = status === 'resolved' || status === 'accepted';
    const updated: ProjectRiskRow = {
      ...current,
      title,
      ownerId,
      severity,
      mitigation,
      targetOn,
      status,
      resolutionNote,
      resolvedBy: resolved ? d.caller.userId : null,
      resolvedAt: resolved ? (current.resolvedAt ?? now) : null,
      version: current.version + 1,
      updatedAt: now,
    };
    extras.risks.set(updated.id, updated);
    audit(d, 'work.project_risk_updated', 'project_risk', updated.id, {
      projectId,
      status,
    });
    return jsonResponse(updated, 200, ctx.requestId);
  });
}
