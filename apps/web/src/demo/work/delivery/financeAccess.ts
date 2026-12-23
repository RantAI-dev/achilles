import { jsonResponse, noContentResponse, readJsonObject, type FieldError } from '../../http';
import {
  audit,
  checkStringField,
  denied,
  invalidBody,
  invalidField,
  lookupProject,
  notFound,
  paginateRows,
  parseIdValue,
  parseListQuery,
  userCanReadProject,
  validateKeys,
  withDeliveryContext,
  type DeliveryContext,
} from './shared';
import { isActiveInternalMember } from '../contexts/access';
import type { RequestContext } from '../../handlers/auth';

interface GrantAccessInput {
  access: string;
}

function parseGrantAccess(
  obj: Record<string, unknown>
): { ok: true; value: GrantAccessInput } | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  validateKeys(obj, new Set(['access']), errors);
  checkStringField(obj, 'access', errors, { required: true });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { access: obj.access as string } };
}

function requireFinanceAdmin(
  d: DeliveryContext,
  projectId: string
): { ok: true } | { ok: false; response: Response } {
  const lookup = lookupProject(d, projectId, false);
  if (!lookup.ok) return lookup;
  if (d.acl.guest || !d.acl.admin) {
    return { ok: false, response: denied(d.ctx) };
  }
  return { ok: true };
}

export function handleListFinanceAccess(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const query = parseListQuery(ctx, []);
    if (!query.ok) return query.response;
    const auth = requireFinanceAdmin(d, projectParsed.value);
    if (!auth.ok) return auth.response;
    const grants = d.state.budgetGrants.get(projectParsed.value) ?? new Map();
    const rows = [...grants.entries()].map(([userId, access]) => ({
      projectId: projectParsed.value,
      userId,
      access,
    }));
    return jsonResponse(
      paginateRows(rows, query.page, (row) => row.userId),
      200,
      ctx.requestId
    );
  });
}

export function handleUpsertFinanceAccess(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, async (d) => {
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const userParsed = parseIdValue(ctx, ctx.params.userId ?? '', 'userId');
    if (!userParsed.ok) return userParsed.response;
    const obj = await readJsonObject(ctx.init.body);
    if (!obj) return invalidBody(ctx);
    const shape = parseGrantAccess(obj);
    if (!shape.ok) return invalidBody(ctx, shape.errors);
    const auth = requireFinanceAdmin(d, projectParsed.value);
    if (!auth.ok) return auth.response;
    if (d.caller.userId === userParsed.value) return denied(ctx);
    const access = shape.value.access;
    if (access !== 'read' && access !== 'manage') {
      return invalidField(ctx, '/access');
    }
    if (
      !isActiveInternalMember(d.ctx.store, d.caller.orgId, userParsed.value) ||
      !userCanReadProject(d, userParsed.value, projectParsed.value)
    ) {
      return invalidField(ctx, 'userId');
    }
    let project = d.state.budgetGrants.get(projectParsed.value);
    if (!project) {
      project = new Map();
      d.state.budgetGrants.set(projectParsed.value, project);
    }
    project.set(userParsed.value, access);
    audit(d, 'work.project_finance_access_granted', 'project', projectParsed.value, {
      userId: userParsed.value,
      access,
    });
    return jsonResponse(
      { projectId: projectParsed.value, userId: userParsed.value, access },
      200,
      ctx.requestId
    );
  });
}

export function handleRevokeFinanceAccess(ctx: RequestContext): Promise<Response> {
  return withDeliveryContext(ctx, (d) => {
    const projectParsed = parseIdValue(
      ctx,
      ctx.params.projectId ?? '',
      'projectId'
    );
    if (!projectParsed.ok) return projectParsed.response;
    const userParsed = parseIdValue(ctx, ctx.params.userId ?? '', 'userId');
    if (!userParsed.ok) return userParsed.response;
    const auth = requireFinanceAdmin(d, projectParsed.value);
    if (!auth.ok) return auth.response;
    const project = d.state.budgetGrants.get(projectParsed.value);
    if (!project?.has(userParsed.value)) return notFound(ctx);
    project.delete(userParsed.value);
    if (project.size === 0) d.state.budgetGrants.delete(projectParsed.value);
    audit(d, 'work.project_finance_access_revoked', 'project', projectParsed.value, {
      userId: userParsed.value,
    });
    return noContentResponse(ctx.requestId);
  });
}
