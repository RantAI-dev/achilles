import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { isOrgAdmin, canManageProject, canViewProject, isTeamMember } from '../../../lib/permissions';
import type { WorkContext, WorkTeams } from '../workTeams/contract';

export interface ProjectAccess {
  canView: boolean;
  canManage: boolean;
  canManageBudget: boolean;
  canReadBudget: boolean;
  canEditDelivery: boolean;
  canEditItem: (item: TaskItem) => boolean;
}

export function isFinanceMember(user: UserProfile, teams: Team[]): boolean {
  return teams.some((team) => {
    const finance = /finance/i.test(team.name) || /finance/i.test(team.handle);
    return finance && isTeamMember(user.id, team);
  });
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
  const canView = context ? true : canViewProject(user, project, orgTeams);
  const internal = user.orgRole !== 'guest';
  const canManage =
    internal &&
    canView &&
    (canManageProject(user, project, orgTeams) || Boolean(context?.canManage));
  const canReadBudget =
    canManage || (internal && canView && (isOrgAdmin(user) || isFinanceMember(user, orgTeams)));
  const archived = project.status === 'archived';
  const canEditDelivery = canManage && !archived;
  return {
    canView,
    canManage,
    canManageBudget: canManage && !archived,
    canReadBudget,
    canEditDelivery,
    canEditItem: (item: TaskItem) => {
      if (archived) return false;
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
