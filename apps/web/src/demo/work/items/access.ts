import { errorResponse, parseUuid, type FieldError, fieldError } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { DemoStore, OrgRole } from '../../store';
import { type WorkState, type WorkItem, workContext } from '../state';
import { getExtras, type WorkExtras } from './extras';
import { activeBlockers } from './graph';

type WorkContextPass = Extract<ReturnType<typeof workContext>, { ok: true }>;
export type WorkAcl = WorkContextPass['acl'];
export type WorkCaller = WorkContextPass['caller'];

export interface WorkScope {
  ctx: RequestContext;
  caller: WorkCaller;
  state: WorkState;
  acl: WorkAcl;
  extras: WorkExtras;
}

export type Opened = { ok: true; work: WorkScope } | { ok: false; response: Response };

export function openWork(ctx: RequestContext): Opened {
  const auth = workContext(ctx);
  if (!auth.ok) return { ok: false, response: auth.response };
  return {
    ok: true,
    work: {
      ctx,
      caller: auth.caller,
      state: auth.state,
      acl: auth.acl,
      extras: getExtras(auth.state),
    },
  };
}

export function missing(requestId: string): Response {
  return errorResponse('not_found', requestId);
}

export function denied(requestId: string): Response {
  return errorResponse('permission_denied', requestId);
}

export function conflict(requestId: string): Response {
  return errorResponse('conflict', requestId);
}

export function invalidField(requestId: string, field: string): Response {
  return errorResponse('invalid_request', requestId, {
    errors: [fieldError(field, 'invalid_value', 'Check the value of this field.')],
  });
}

export function invalidFields(requestId: string, errors: FieldError[]): Response {
  return errorResponse('invalid_request', requestId, { errors });
}

export function parsePathId(ctx: RequestContext, key: string): { ok: true; id: string } | { ok: false; response: Response } {
  const id = parseUuid(ctx.params[key] ?? '');
  if (!id) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError(key, 'invalid_uuid', 'Use a valid UUID.')],
      }),
    };
  }
  return { ok: true, id };
}

export function requireItemRead(
  work: WorkScope,
  id: string,
): { ok: true; item: WorkItem } | { ok: false; response: Response } {
  const item = work.state.items.get(id);
  if (!item || !work.acl.item(id)) {
    return { ok: false, response: missing(work.ctx.requestId) };
  }
  return { ok: true, item };
}

/** Mirrors `achilles_tasks::access::item(edit)`: read first, guest gate, then active project. */
export function requireItemEdit(
  work: WorkScope,
  id: string,
): { ok: true; item: WorkItem } | { ok: false; response: Response } {
  const item = work.state.items.get(id);
  if (!item || !work.acl.item(id)) {
    return { ok: false, response: missing(work.ctx.requestId) };
  }
  if (work.caller.role === 'guest' && item.assigneeId !== work.caller.userId) {
    return { ok: false, response: denied(work.ctx.requestId) };
  }
  if (item.projectId) {
    const project = work.state.projects.get(item.projectId);
    if (project && project.state !== 'active') {
      return { ok: false, response: conflict(work.ctx.requestId) };
    }
  }
  return { ok: true, item };
}

export function isProjectVisible(
  store: DemoStore,
  state: WorkState,
  orgId: string,
  projectId: string,
  userId: string,
  role: OrgRole,
): boolean {
  const project = state.projects.get(projectId);
  if (!project) return false;
  const admin = role === 'admin' || role === 'owner';
  const guest = role === 'guest';
  const member = project.memberIds.includes(userId) || project.leadId === userId;
  const ownerTeam = project.ownerTeamId ? store.teams.get(project.ownerTeamId) : undefined;
  const validTeam = ownerTeam?.orgId === orgId;
  const isLead = validTeam && ownerTeam.leadId === userId;
  const teamMember =
    project.visibility === 'team' &&
    store.teamMembers.some(
      (m) => m.orgId === orgId && m.teamId === project.ownerTeamId && m.userId === userId,
    );
  const team = project.visibility === 'team' && (admin || isLead || teamMember);
  if (project.visibility === 'company') return !guest;
  return member || team;
}

/** Evaluates `achilles_tasks::access::item_read_for` for any org member. */
export function canUserReadItem(
  store: DemoStore,
  state: WorkState,
  orgId: string,
  item: WorkItem,
  userId: string,
  role: OrgRole,
): boolean {
  if (item.projectId) {
    return isProjectVisible(store, state, orgId, item.projectId, userId, role);
  }
  const admin = role === 'admin' || role === 'owner';
  const guest = role === 'guest';
  if (item.assigneeId !== null && item.assigneeId === userId) return true;
  if (item.reporterId === userId) return true;
  if (admin) return true;
  if (guest) return false;
  if (item.teamId) {
    const team = store.teams.get(item.teamId);
    if (team && team.orgId === orgId && team.leadId === userId) return true;
  }
  if (!item.teamId && item.category === 'triage') {
    for (const team of store.teams.values()) {
      if (team.orgId === orgId && team.leadId === userId) return true;
    }
  }
  return false;
}

export function requireProjectRead(
  work: WorkScope,
  projectId: string,
  requireActive: boolean,
): Response | null {
  if (
    !isProjectVisible(
      work.ctx.store,
      work.state,
      work.caller.orgId,
      projectId,
      work.caller.userId,
      work.caller.role,
    )
  ) {
    return missing(work.ctx.requestId);
  }
  const project = work.state.projects.get(projectId);
  if (requireActive && project && project.state !== 'active') {
    return conflict(work.ctx.requestId);
  }
  return null;
}

export function requireProductRead(
  work: WorkScope,
  productId: string,
  allowArchived: boolean,
): Response | null {
  const product = work.state.products.get(productId);
  if (!product || !work.acl.product(productId)) return missing(work.ctx.requestId);
  if (product.isArchived && !allowArchived) return conflict(work.ctx.requestId);
  return null;
}

export function requireFeatureRead(
  work: WorkScope,
  featureId: string,
  allowArchived: boolean,
): Response | null {
  const feature = work.state.features.get(featureId);
  if (!feature) return missing(work.ctx.requestId);
  const product = work.state.products.get(feature.productId);
  if (!product || !work.acl.product(feature.productId)) return missing(work.ctx.requestId);
  if (product.isArchived && !allowArchived) return conflict(work.ctx.requestId);
  return null;
}

export function isActiveMember(store: DemoStore, orgId: string, userId: string): boolean {
  const membership = store.findMembership(orgId, userId);
  if (!membership || membership.deactivatedAt !== null) return false;
  const user = store.users.get(userId);
  return user !== undefined && user.status === 'active';
}

export function requireTeamExists(work: WorkScope, teamId: string): Response | null {
  const team = work.ctx.store.teams.get(teamId);
  if (!team || team.orgId !== work.caller.orgId) return missing(work.ctx.requestId);
  return null;
}

/** Mirrors `assignee_checked`: active membership is 400; unreadable project is 409. */
export function validateAssignee(
  work: WorkScope,
  assigneeId: string,
  projectId: string | null,
  field: string,
): Response | null {
  if (!isActiveMember(work.ctx.store, work.caller.orgId, assigneeId)) {
    return invalidField(work.ctx.requestId, field);
  }
  if (projectId !== null) {
    const membership = work.ctx.store.findMembership(work.caller.orgId, assigneeId);
    const role = membership?.role ?? 'guest';
    if (
      !isProjectVisible(
        work.ctx.store,
        work.state,
        work.caller.orgId,
        projectId,
        assigneeId,
        role,
      )
    ) {
      return conflict(work.ctx.requestId);
    }
  }
  return null;
}

export function hasActiveBlocker(work: WorkScope, item: WorkItem): boolean {
  return activeBlockers(work.state, item).length > 0;
}
