import { canTriageProject, canViewProject, isOrgAdmin } from '../../../lib/permissions';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import type { ContextKey } from '../workTeams/contract';

export function isEpic(item: TaskItem): boolean {
  return item.issueType === 'epic';
}

/** Final categories are Done and Declined, plus the legacy completed flag. */
export function isDone(item: TaskItem): boolean {
  return item.completed || item.status === 'done' || item.status === 'declined';
}

export function isOpen(item: TaskItem): boolean {
  return !isDone(item);
}

export function contextKind(context: ContextKey): 'product' | 'project' {
  return context.startsWith('product:') ? 'product' : 'project';
}

export function contextId(context: ContextKey): string {
  return context.slice(context.indexOf(':') + 1);
}

export function isArchivedProjectItem(item: TaskItem, projects: readonly TaskProject[]): boolean {
  if (!item.projectId) return false;
  return projects.find((project) => project.id === item.projectId)?.status === 'archived';
}

export function findBlocker(
  item: TaskItem,
  items: readonly TaskItem[]
): TaskItem | undefined {
  if (!item.blockedByKey) return undefined;
  return items.find(
    (candidate) => candidate.key === item.blockedByKey || candidate.id === item.blockedByKey
  );
}

/**
 * A blocker that is not visible in the readable rows is conservatively still blocking: the viewer
 * has not been shown that the prerequisite completed.
 */
export function isBlocked(item: TaskItem, items: readonly TaskItem[]): boolean {
  if (!item.blockedByKey || isDone(item)) return false;
  const blocker = findBlocker(item, items);
  return !blocker || !isDone(blocker);
}

export function canReadProjectless(user: UserProfile, item: TaskItem, teams: readonly Team[]): boolean {
  if (item.projectId) return false;
  if (item.assigneeId === user.id || item.reporterId === user.id || isOrgAdmin(user)) return true;
  if (user.orgRole === 'guest') return false;
  if (item.teamId) return teams.some(team => team.id === item.teamId && team.leadId === user.id);
  return item.status === 'triage' && canTriageProject(user, undefined, [...teams]);
}

export function canViewWorkItem(
  user: UserProfile,
  item: TaskItem,
  projects: readonly TaskProject[],
  teams: readonly Team[]
): boolean {
  if (item.projectId) {
    const project = projects.find((p) => p.id === item.projectId);
    return Boolean(project && canViewProject(user, project, [...teams]));
  }
  return canReadProjectless(user, item, teams);
}

/** The server refuses every create by a guest; the demo leaves them work of their own, in no project. */
export function canCreateInProjects(user: UserProfile): boolean {
  return user.orgRole !== 'guest';
}

/** A child is created in the project of its parent. */
export function canAddChildTo(parent: TaskItem, user: UserProfile): boolean {
  return !parent.projectId || canCreateInProjects(user);
}

/** Mirrors the Tasks edit rule: active readable project (guest only own item), or own personal item. */
export function canChangeWorkItem(
  user: UserProfile,
  item: TaskItem,
  projects: readonly TaskProject[],
  teams: readonly Team[]
): boolean {
  if (!canViewWorkItem(user, item, projects, teams) || isArchivedProjectItem(item, projects)) return false;
  return user.orgRole !== 'guest' || item.assigneeId === user.id;
}
