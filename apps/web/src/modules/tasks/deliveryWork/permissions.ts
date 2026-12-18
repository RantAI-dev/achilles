import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { isOrgAdmin, canManageProject, canViewProject } from '../../../lib/permissions';
import type { WorkContext, WorkTeams } from '../workTeams/contract';

export interface ProjectAccess {
  canView: boolean;
  canManage: boolean;
  canManageBudget: boolean;
  canReadBudget: boolean;
  canEditDelivery: boolean;
  canEditItem: (item: TaskItem) => boolean;
}

export function projectContextKey(projectId: string): `project:${string}` {
  return `project:${projectId}`;
}

export function getProjectAccess(
  user: UserProfile,
  project: TaskProject,
  orgTeams: Team[],
  context?: WorkContext
): ProjectAccess {
  const canView = canViewProject(user, project, orgTeams);
  const scope = context?.key === projectContextKey(project.id) ? context : undefined;
  const internal = user.orgRole !== 'guest';
  const canManage =
    internal &&
    canView &&
    (canManageProject(user, project, orgTeams) || Boolean(scope?.canManage));
  const budgetManager = internal && canView &&
    (project.leadId === user.id || isOrgAdmin(user) || scope?.budgetAccess === 'manage');
  const canReadBudget = budgetManager || (internal && canView && scope?.budgetAccess === 'read');
  const archived = project.status === 'archived';
  const canEditDelivery = canManage && !archived;
  return {
    canView,
    canManage,
    canManageBudget: budgetManager && !archived,
    canReadBudget,
    canEditDelivery,
    canEditItem: (item: TaskItem) => {
      if (!canView || archived || item.projectId !== project.id) return false;
      if (internal) return true;
      return item.assigneeId === user.id;
    },
  };
}

export function linkedProductKeys(
  teams: Pick<WorkTeams, 'productProjects' | 'contexts'>,
  projectId: string
): `product:${string}`[] {
  const seen = new Set<string>();
  const keys: `product:${string}`[] = [];
  for (const context of teams.contexts) {
    if (!context.key.startsWith('product:')) continue;
    if (!teams.productProjects(context.key as `product:${string}`).includes(projectId)) continue;
    if (seen.has(context.key)) continue;
    seen.add(context.key);
    keys.push(context.key as `product:${string}`);
  }
  return keys;
}

export function canViewAnyProject(
  user: UserProfile,
  project: TaskProject,
  orgTeams: Team[]
): boolean {
  return canViewProject(user, project, orgTeams);
}
