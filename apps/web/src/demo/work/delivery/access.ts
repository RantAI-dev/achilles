import type { CallerContext, RequestContext } from '../../handlers/auth';
import { workAccess, workContext, type WorkItem, type WorkState } from '../state';
import { conflict, denied, notFound } from './validation';
import {
  deliveryExtras,
  type Money,
  type ProjectBudgetRow,
  type Schema,
  type WorkProjectRow,
} from './models';

export interface DeliveryContext {
  ctx: RequestContext;
  caller: CallerContext;
  state: WorkState;
  acl: ReturnType<typeof workAccess>;
}

export type DeliveryContextResult =
  | { ok: true; d: DeliveryContext }
  | { ok: false; response: Response };

export function deliveryContext(ctx: RequestContext): DeliveryContextResult {
  const auth = workContext(ctx);
  if (!auth.ok) return { ok: false, response: auth.response };
  return {
    ok: true,
    d: { ctx, caller: auth.caller, state: auth.state, acl: auth.acl },
  };
}

export async function withDeliveryContext(
  ctx: RequestContext,
  fn: (d: DeliveryContext) => Response | Promise<Response>
): Promise<Response> {
  const resolved = deliveryContext(ctx);
  if (!resolved.ok) return resolved.response;
  return fn(resolved.d);
}

export function isActiveMember(d: DeliveryContext, userId: string): boolean {
  const user = d.ctx.store.users.get(userId);
  const membership = d.ctx.store.findMembership(d.caller.orgId, userId);
  return (
    !!user &&
    user.status === 'active' &&
    !!membership &&
    membership.deactivatedAt === null
  );
}

export function canManagePeople(d: DeliveryContext, userId: string): boolean {
  const user = d.ctx.store.users.get(userId);
  const membership = d.ctx.store.findMembership(d.caller.orgId, userId);
  return (
    !!user &&
    user.status === 'active' &&
    !!membership &&
    membership.deactivatedAt === null &&
    membership.role !== 'guest'
  );
}

export function teamExists(d: DeliveryContext, teamId: string): boolean {
  const team = d.ctx.store.teams.get(teamId);
  return !!team && team.orgId === d.caller.orgId;
}

export function isTeamLead(d: DeliveryContext, teamId: string, userId: string): boolean {
  const team = d.ctx.store.teams.get(teamId);
  return !!team && team.orgId === d.caller.orgId && team.leadId === userId;
}

export function isTeamMemberOrLead(
  d: DeliveryContext,
  teamId: string,
  userId: string
): boolean {
  const team = d.ctx.store.teams.get(teamId);
  if (!team || team.orgId !== d.caller.orgId) return false;
  if (team.leadId === userId) return true;
  return d.ctx.store.teamMembers.some(
    (m) => m.orgId === d.caller.orgId && m.teamId === teamId && m.userId === userId
  );
}

export function leadsAnyTeam(d: DeliveryContext, userId: string): boolean {
  for (const team of d.ctx.store.teams.values()) {
    if (team.orgId === d.caller.orgId && team.leadId === userId) return true;
  }
  return false;
}

export function userCanReadProject(
  d: DeliveryContext,
  userId: string,
  projectId: string
): boolean {
  const user = d.ctx.store.users.get(userId);
  const membership = d.ctx.store.findMembership(d.caller.orgId, userId);
  if (!user || user.status !== 'active' || !membership || membership.deactivatedAt !== null) {
    return false;
  }
  const project = d.state.projects.get(projectId);
  if (!project) return false;
  const admin = membership.role === 'admin' || membership.role === 'owner';
  const guest = membership.role === 'guest';
  if ((project.visibility ?? 'company') === 'company') return !guest;
  if (project.memberIds.includes(userId) || project.leadId === userId) return true;
  if (project.visibility === 'team') {
    if (admin) return true;
    if (project.ownerTeamId && isTeamLead(d, project.ownerTeamId, userId)) return true;
    if (
      project.ownerTeamId &&
      d.ctx.store.teamMembers.some(
        (m) =>
          m.orgId === d.caller.orgId &&
          m.teamId === project.ownerTeamId &&
          m.userId === userId
      )
    ) {
      return true;
    }
  }
  return false;
}

export interface ProjectLookup {
  project: WorkProjectRow;
  isLead: boolean;
  isManager: boolean;
}

export function normalizeProject(project: Schema['WorkProject']): WorkProjectRow {
  return {
    id: project.id,
    budgetAccess: null,
    key: project.key,
    name: project.name,
    description: project.description,
    color: project.color,
    leadId: project.leadId,
    ownerTeamId: project.ownerTeamId ?? null,
    visibility: project.visibility,
    memberIds: project.memberIds ?? [],
    state: project.state ?? 'active',
    version: project.version ?? 1,
    targetOn: project.targetOn ?? null,
    baselineTargetOn: project.baselineTargetOn ?? null,
  };
}

export function lookupProject(
  d: DeliveryContext,
  projectId: string,
  manage = false
): { ok: true; value: ProjectLookup } | { ok: false; response: Response } {
  const rawProject = d.state.projects.get(projectId);
  if (!rawProject || !d.acl.project(projectId, false)) {
    return { ok: false, response: notFound(d.ctx) };
  }
  const project = normalizeProject(rawProject);
  const isLead = project.leadId === d.caller.userId;
  const isManager = d.acl.project(projectId, true);
  if (manage && (d.acl.guest || !isManager)) {
    return { ok: false, response: denied(d.ctx) };
  }
  if (manage && project.state !== 'active') {
    return { ok: false, response: conflict(d.ctx) };
  }
  return { ok: true, value: { project, isLead, isManager } };
}

export function itemAccess(
  d: DeliveryContext,
  itemId: string,
  edit: boolean
): { ok: true; item: WorkItem } | { ok: false; response: Response } {
  const item = d.state.items.get(itemId);
  if (!item || !d.acl.item(itemId)) return { ok: false, response: notFound(d.ctx) };
  if (edit && d.acl.guest && item.assigneeId !== d.caller.userId) {
    return { ok: false, response: denied(d.ctx) };
  }
  const projectId = item.projectId ?? null;
  if (edit && projectId !== null) {
    const project = d.state.projects.get(projectId);
    if (!project || (project.state ?? 'active') !== 'active') {
      return { ok: false, response: conflict(d.ctx) };
    }
  }
  return { ok: true, item };
}

export function hasBudgetAccess(
  d: DeliveryContext,
  projectId: string,
  isLead: boolean,
  manage: boolean
): boolean {
  if (d.acl.guest) return false;
  if (isLead || d.acl.admin) return true;
  const explicit = d.state.budgetGrants.get(projectId)?.get(d.caller.userId);
  if (explicit === undefined) return false;
  return !manage || explicit === 'manage';
}

export function requireBudgetAccess(
  d: DeliveryContext,
  projectId: string,
  manage: boolean
): { ok: true; value: ProjectLookup } | { ok: false; response: Response } {
  const result = lookupProject(d, projectId, false);
  if (!result.ok) return result;
  if (!hasBudgetAccess(d, projectId, result.value.isLead, manage)) {
    return { ok: false, response: denied(d.ctx) };
  }
  if (manage && (result.value.project.state ?? 'active') !== 'active') {
    return { ok: false, response: conflict(d.ctx) };
  }
  return result;
}

export function loadBudget(
  d: DeliveryContext,
  projectId: string
): ProjectBudgetRow | null {
  const record = deliveryExtras(d.state).budgets.get(projectId);
  if (!record) return null;
  const remaining =
    record.budgetMinor - record.spentMinor - record.committedMinor;
  const money = (amount: number): Money => ({ amount, currency: record.currency });
  return {
    projectId,
    budget: money(record.budgetMinor),
    spent: money(record.spentMinor),
    committed: money(record.committedMinor),
    remaining: money(remaining),
    isOverrun: remaining < 0,
    version: record.version,
    updatedAt: record.updatedAt,
  };
}

export function audit(
  d: DeliveryContext,
  action: string,
  objectType: string,
  objectId: string,
  metadata?: Record<string, unknown>
): void {
  d.ctx.store.audit(d.caller.orgId, action, objectType, objectId, metadata);
}
