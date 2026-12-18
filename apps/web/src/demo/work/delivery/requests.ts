import {
  charLength,
  jsonResponse,
  parseUuid,
  readJsonObject,
  type FieldError,
} from '../../http';
import {
  audit,
  checkIntField,
  checkStringField,
  cloneJson,
  conflict,
  denied,
  invalidBody,
  invalidField,
  isPlainObject,
  isActiveMember,
  lookupProject,
  newId,
  notFound,
  nowIso,
  paginateRows,
  parseIdValue,
  parseListQuery,
  parseOptionalInputId,
  requireIdempotencyKey,
  saveReceipt,
  lookupReceipt,
  teamExists,
  trimmedText,
  validPriority,
  userCanReadProject,
  validateKeys,
  withDeliveryContext,
  type DeliveryContext,
  type RequestStepRow,
  type WorkRequestRow,
} from './shared';
import type { RequestContext } from '../../handlers/auth';
import {
  recordFeedbackDiscovery,
  resolveFeedbackProduct,
} from './productFeedback';
import {
  canDecideStep,
  canReadRequest,
  canTriageRequest,
  findRequest,
  hydrateRequest,
  replayRequest,
  requireReadRequest,
  serviceSpec,
  shapeApprovalList,
  type ServiceRequestInput,
} from './requestState';

function parseNewWorkRequestBody(
  obj: Record<string, unknown>
): { ok: true; value: ServiceRequestInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set([
      'title',
      'description',
      'projectId',
      'destinationTeamId',
      'priority',
      'sourceKind',
      'sourceId',
    ]),
    errors
  );
  checkStringField(obj, 'title', errors, { required: true });
  checkStringField(obj, 'description', errors);
  for (const key of [
    'projectId',
    'destinationTeamId',
    'priority',
    'sourceKind',
    'sourceId',
  ]) {
    checkStringField(obj, key, errors, { nullable: true });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      serviceId: 'work_request',
      formVersion: 1,
      title: obj.title as string,
      description: typeof obj.description === 'string' ? obj.description : '',
      answers: {},
      projectId: (obj.projectId as string | null | undefined) ?? null,
      destinationTeamId:
        (obj.destinationTeamId as string | null | undefined) ?? null,
      priority: (obj.priority as string | null | undefined) ?? null,
      sourceKind: (obj.sourceKind as string | null | undefined) ?? null,
      sourceId: (obj.sourceId as string | null | undefined) ?? null,
      approvers: null,
    },
  };
}

function parseNewServiceRequestBody(
  obj: Record<string, unknown>
): { ok: true; value: ServiceRequestInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(
    obj,
    new Set([
      'serviceId',
      'formVersion',
      'title',
      'description',
      'answers',
      'projectId',
      'destinationTeamId',
      'priority',
      'sourceKind',
      'sourceId',
      'approvers',
    ]),
    errors
  );
  checkStringField(obj, 'serviceId', errors, { required: true });
  checkIntField(obj, 'formVersion', errors, { nullable: true });
  checkStringField(obj, 'title', errors, { required: true });
  checkStringField(obj, 'description', errors, { nullable: true });
  for (const key of [
    'projectId',
    'destinationTeamId',
    'priority',
    'sourceKind',
    'sourceId',
  ]) {
    checkStringField(obj, key, errors, { nullable: true });
  }
  const approvers = shapeApprovalList(obj, errors);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      serviceId: obj.serviceId as string,
      formVersion:
        obj.formVersion === undefined || obj.formVersion === null
          ? null
          : (obj.formVersion as number),
      title: obj.title as string,
      description:
        obj.description === undefined || obj.description === null
          ? null
          : (obj.description as string),
      answers:
        obj.answers === undefined || obj.answers === null ? null : obj.answers,
      projectId: (obj.projectId as string | null | undefined) ?? null,
      destinationTeamId:
        (obj.destinationTeamId as string | null | undefined) ?? null,
      priority: (obj.priority as string | null | undefined) ?? null,
      sourceKind: (obj.sourceKind as string | null | undefined) ?? null,
      sourceId: (obj.sourceId as string | null | undefined) ?? null,
      approvers,
    },
  };
}

async function createServiceRequest(
  d: DeliveryContext,
  ctx: RequestContext,
  route: string,
  key: string,
  input: ServiceRequestInput
): Promise<Response> {
  if (d.acl.guest) return denied(ctx);
  if (input.serviceId === 'work_approval') {
    return invalidField(ctx, '/serviceId');
  }

  const feedback =
    input.serviceId === 'product_feedback'
      ? resolveFeedbackProduct(d, ctx, input)
      : null;
  if (feedback && !feedback.ok) return feedback.response;

  const replay = lookupReceipt(d, 'POST', route, key, input);
  if (replay.kind === 'conflict') return conflict(ctx);
  if (replay.kind === 'replay') {
    const saved = replay.receipt.response as WorkRequestRow;
    const raw = d.state.requests.get(saved.id) as WorkRequestRow | undefined;
    if (!raw) return notFound(ctx);
    const steps = raw.steps ?? [];
    if (!canReadRequest(d, raw, steps)) return notFound(ctx);
    return jsonResponse(replayRequest(d, saved, raw), 201, ctx.requestId);
  }

  const spec = serviceSpec(input.serviceId);
  if (!spec) return invalidField(ctx, '/serviceId');
  const formVersion = input.formVersion ?? 1;
  if (formVersion < 1 || formVersion > 2147483647) {
    return invalidField(ctx, '/formVersion');
  }
  const title = trimmedText(input.title, 1, 160);
  if (title === null) return invalidField(ctx, '/title');
  const description = input.description ?? '';
  if (charLength(description) > 4000) {
    return invalidField(ctx, '/description');
  }
  const priority = input.priority ?? 'medium';
  if (!validPriority(priority)) return invalidField(ctx, '/priority');
  let answers: unknown = {};
  if (input.answers !== null) {
    if (!isPlainObject(input.answers)) return invalidField(ctx, '/answers');
    answers = cloneJson(input.answers);
  }
  if (
    input.sourceKind !== null &&
    !['work', 'chat', 'meeting', 'docs', 'mail', 'form'].includes(
      input.sourceKind
    )
  ) {
    return invalidField(ctx, '/sourceKind');
  }
  let sourceId: string | null = null;
  if (input.sourceId !== null) {
    sourceId = trimmedText(input.sourceId, 1, 160);
    if (sourceId === null) return invalidField(ctx, '/sourceId');
  }
  if ((input.sourceKind !== null) !== (sourceId !== null)) {
    return invalidField(ctx, '/sourceId');
  }
  if (input.serviceId === 'product_feedback') {
    if (input.projectId !== null) return invalidField(ctx, '/projectId');
    if (input.destinationTeamId !== null) return invalidField(ctx, '/destinationTeamId');
    if (input.approvers !== null && input.approvers.length > 0) {
      return invalidField(ctx, '/approvers');
    }
  }

  const projectParsed = parseOptionalInputId(ctx, input.projectId, '/projectId');
  if (!projectParsed.ok) return projectParsed.response;
  const projectId = projectParsed.value;
  if (projectId !== null) {
    const project = lookupProject(d, projectId, false);
    if (!project.ok) return project.response;
    if ((project.value.project.state ?? 'active') !== 'active') {
      return conflict(ctx);
    }
  }

  const teamParsed = parseOptionalInputId(
    ctx,
    input.destinationTeamId,
    '/destinationTeamId'
  );
  if (!teamParsed.ok) return teamParsed.response;
  const destinationTeamId = teamParsed.value;
  if (destinationTeamId !== null && !teamExists(d, destinationTeamId)) {
    return notFound(ctx);
  }

  const validatedSteps: {
    name: string;
    approverId: string | null;
    teamId: string | null;
  }[] = [];
  if (input.approvers !== null) {
    if (input.approvers.length > 20) return invalidField(ctx, '/approvers');
    for (const step of input.approvers) {
      const stepName = trimmedText(step.name, 1, 120);
      if (stepName === null) return invalidField(ctx, '/approvers/name');
      const approverParsed = parseOptionalInputId(
        ctx,
        step.approverId,
        '/approvers/approverId'
      );
      if (!approverParsed.ok) return approverParsed.response;
      const approverId = approverParsed.value;
      if (approverId !== null) {
        if (!isActiveMember(d, approverId)) {
          return invalidField(ctx, '/approvers/approverId');
        }
        if (
          projectId !== null &&
          !userCanReadProject(d, approverId, projectId)
        ) {
          return invalidField(ctx, '/approvers/approverId');
        }
      }
      const stepTeamParsed = parseOptionalInputId(
        ctx,
        step.teamId,
        '/approvers/teamId'
      );
      if (!stepTeamParsed.ok) return stepTeamParsed.response;
      const stepTeamId = stepTeamParsed.value;
      if (stepTeamId !== null && !teamExists(d, stepTeamId)) {
        return notFound(ctx);
      }
      validatedSteps.push({
        name: stepName,
        approverId,
        teamId: stepTeamId,
      });
    }
  } else if (spec.defaultStep !== null) {
    validatedSteps.push({
      name: spec.defaultStep,
      approverId: null,
      teamId: destinationTeamId,
    });
  }

  const now = nowIso();
  const id = newId();
  const requestNumber = d.state.nextKey('REQ');
  const steps: RequestStepRow[] = validatedSteps.map((step) => ({
    id: newId(),
    revision: 1,
    name: step.name,
    approverId: step.approverId,
    teamId: step.teamId,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    reason: null,
  }));
  const isFeedback = input.serviceId === 'product_feedback';
  const row: WorkRequestRow = {
    id,
    requestNumber,
    serviceId: input.serviceId,
    formVersion,
    title,
    description,
    reporterId: d.caller.userId,
    projectId,
    destinationTeamId,
    priority,
    answers,
    sourceKind: input.sourceKind,
    sourceId,
    decisionStatus: isFeedback ? 'approved' : 'pending',
    decisionReason: null,
    reviewerId: null,
    fulfillmentMode: spec.mode,
    fulfillmentStatus: isFeedback ? 'resolved' : 'not_started',
    fulfillmentStepId: null,
    resultItemId: null,
    resultItemKey: null,
    hasResultAccess: false,
    revision: 1,
    version: 1,
    steps: isFeedback ? [] : steps,
    createdAt: now,
    updatedAt: now,
  };
  let opportunityId: string | null = null;
  if (isFeedback && feedback?.ok) {
    const discovery = recordFeedbackDiscovery(d, ctx, {
      requestId: id,
      requestNumber,
      title,
      description,
      priority,
      sourceKind: input.sourceKind,
      sourceId,
      productId: feedback.value.productId,
      opportunityId: feedback.value.opportunityId,
    });
    if (!discovery.ok) return discovery.response;
    opportunityId = discovery.opportunityId;
  }
  d.state.requests.set(id, row);
  const result = hydrateRequest(d, row);
  audit(d, 'work.request_created', 'work_request', id, {
    serviceId: input.serviceId,
    ...(opportunityId !== null ? { opportunityId } : {}),
  });
  saveReceipt(d, 'POST', route, key, input, 201, result);
  return jsonResponse(result, 201, ctx.requestId);
}

export function handleCreateWorkRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseNewWorkRequestBody(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    return createServiceRequest(d, ctx, '/work-requests', keyResult.key, shape.value);
  });
}

export function handleCreateRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseNewServiceRequestBody(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const keyResult = requireIdempotencyKey(ctx);
    if (!keyResult.ok) return keyResult.response;
    return createServiceRequest(d, ctx, '/requests', keyResult.key, shape.value);
  });
}

async function listRequests(
  ctx: RequestContext,
  forceWorkOnly: boolean
): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const parsed = parseListQuery(ctx, [
      'queue',
      'serviceId',
      'projectId',
      'teamId',
    ]);
    if (!parsed.ok) return parsed.response;
    const queue = parsed.values.get('queue') ?? null;
    if (
      queue !== null &&
      !['inbox', 'team', 'approvals', 'submitted'].includes(queue)
    ) {
      return invalidField(ctx, 'queue');
    }
    let serviceFilter: string | null = null;
    if (forceWorkOnly) {
      serviceFilter = 'work_request';
    } else {
      const serviceId = parsed.values.get('serviceId');
      if (serviceId !== undefined) {
        if (!serviceSpec(serviceId)) return invalidField(ctx, 'serviceId');
        serviceFilter = serviceId;
      }
    }
    let projectFilter: string | null = null;
    const rawProject = parsed.values.get('projectId');
    if (rawProject !== undefined) {
      const projectId = parseUuid(rawProject);
      if (!projectId) return invalidField(ctx, 'projectId');
      projectFilter = projectId;
    }
    let teamFilter: string | null = null;
    const rawTeam = parsed.values.get('teamId');
    if (rawTeam !== undefined) {
      const teamId = parseUuid(rawTeam);
      if (!teamId) return invalidField(ctx, 'teamId');
      teamFilter = teamId;
    }
    if (projectFilter !== null) {
      const project = lookupProject(d, projectFilter, false);
      if (!project.ok) return project.response;
    }

    const rows = [...d.state.requests.values()]
      .map((row) => row as WorkRequestRow)
      .filter(
        (row) =>
          (serviceFilter === null || row.serviceId === serviceFilter) &&
          (projectFilter === null || row.projectId === projectFilter) &&
          (teamFilter === null || row.destinationTeamId === teamFilter)
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const visible: WorkRequestRow[] = [];
    for (const row of rows) {
      const steps = row.steps ?? [];
      if (!canReadRequest(d, row, steps)) continue;
      let matches = true;
      if (queue === 'submitted') {
        matches = row.reporterId === d.caller.userId;
      } else if (queue === 'team') {
        matches =
          row.serviceId === 'work_request' && row.decisionStatus === 'pending';
      } else if (queue === 'approvals') {
        matches = steps.some(
          (step) =>
            step.revision === row.revision &&
            step.status === 'pending' &&
            canDecideStep(d, row, steps, step)
        );
      } else if (queue === 'inbox') {
        let actionable =
          row.serviceId === 'work_request' &&
          row.decisionStatus === 'pending' &&
          canTriageRequest(d, row, steps);
        if (!actionable) {
          actionable = steps.some(
            (step) =>
              step.revision === row.revision &&
              step.status === 'pending' &&
              canDecideStep(d, row, steps, step)
          );
        }
        matches = actionable;
      }
      if (matches) visible.push(hydrateRequest(d, row));
    }
    return jsonResponse(
      paginateRows(visible, parsed.page, (row) => row.id),
      200,
      ctx.requestId
    );
  });
}

export function handleListWorkRequests(ctx: RequestContext): Promise<Response> {
  return listRequests(ctx, true);
}

export function handleListRequests(ctx: RequestContext): Promise<Response> {
  return listRequests(ctx, false);
}

export function handleGetRequest(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const idParsed = parseIdValue(ctx, ctx.params.requestId ?? '', 'requestId');
    if (!idParsed.ok) return idParsed.response;
    const found = findRequest(d, idParsed.value);
    if (!found.ok) return found.response;
    const deniedResponse = requireReadRequest(d, found.raw, found.steps);
    if (deniedResponse) return deniedResponse;
    return jsonResponse(
      hydrateRequest(d, found.raw),
      200,
      ctx.requestId
    );
  });
}

export const handleGetWorkRequest = handleGetRequest;
