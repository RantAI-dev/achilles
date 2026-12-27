import { canViewProject } from '../../../lib/permissions';
import { isIsoDate } from '../../../lib/taskDates';
import type { ModuleId, TaskItem, TaskPriority, TaskProject, TaskSourceType, Team, UserProfile } from '../../../types/achilles';
import { canCreateInProjects } from '../connectedWork/itemRules';
import type { ResourceRef } from '../connectedWork/types';
import type { WorkCommandDraft, WorkCommandEnv, WorkTaskDraft } from './types';

export const WORK_PRIORITIES: readonly TaskPriority[] = ['urgent', 'high', 'medium', 'low'];
export const TITLE_MAX = 160;

export function availableProjects(
  user: UserProfile,
  projects: readonly TaskProject[],
  teams: readonly Team[]
): TaskProject[] {
  return projects.filter(
    (project) =>
      project.status !== 'archived' && canViewProject(user, project, [...teams])
  );
}

/** Projects the user may put new work in. */
export function creatableProjects(
  user: UserProfile,
  projects: readonly TaskProject[],
  teams: readonly Team[]
): TaskProject[] {
  return canCreateInProjects(user) ? availableProjects(user, projects, teams) : [];
}

export function eligibleAssignees(
  env: Pick<WorkCommandEnv, 'actor' | 'projects' | 'teams' | 'users'>,
  projectId: string | null
): UserProfile[] {
  const project = projectId
    ? env.projects.find((row) => row.id === projectId && row.status !== 'archived')
    : undefined;
  if (projectId && !project) return [];
  return env.users
    .filter((candidate) => {
      if (!candidate.id?.trim()) return false;
      if (!project) return true;
      return canViewProject(candidate, project, [...env.teams]);
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function validateTaskDraft(
  env: Pick<WorkCommandEnv, 'actor' | 'projects' | 'teams' | 'users'>,
  draft: Pick<WorkTaskDraft, 'title' | 'projectId' | 'assigneeId' | 'dueDate'>
): string | null {
  const title = draft.title.trim();
  if (!title) return 'Add a title for the task.';
  if (title.length > TITLE_MAX) return `Use a title of 1 to ${TITLE_MAX} characters.`;
  if (draft.projectId) {
    const project = env.projects.find((row) => row.id === draft.projectId);
    if (!project || project.status === 'archived') return 'Choose an active project you can read, or No project.';
    if (!canCreateInProjects(env.actor) || !canViewProject(env.actor, project, [...env.teams])) {
      return 'Choose an active project you can read, or No project.';
    }
  }
  if (draft.assigneeId && !env.users.some((user) => user.id === draft.assigneeId)) {
    return 'Choose an active assignee.';
  }
  if (draft.projectId && draft.assigneeId) {
    const project = env.projects.find((row) => row.id === draft.projectId);
    const assignee = env.users.find((user) => user.id === draft.assigneeId);
    if (
      !project ||
      !assignee ||
      !canViewProject(assignee, project, [...env.teams])
    ) {
      return 'The assignee cannot access that project. Choose another assignee or No project.';
    }
  }
  if (draft.dueDate !== null && draft.dueDate !== '' && !isIsoDate(draft.dueDate)) {
    return 'Choose a valid due date.';
  }
  return null;
}

export function validateCommandDraft(
  env: WorkCommandEnv,
  draft: WorkCommandDraft
): string | null {
  if (!['task', 'bug', 'story'].includes(draft.issueType)) return 'Choose a valid work type.';
  if (!WORK_PRIORITIES.includes(draft.priority)) return 'Choose a valid priority.';
  return validateTaskDraft(env, draft);
}

export function audienceNote(
  env: Pick<WorkCommandEnv, 'actor' | 'projects' | 'users'>,
  projectId: string | null,
  assigneeId: string | null
): string {
  const assignee = assigneeId ? env.users.find((user) => user.id === assigneeId) : undefined;
  const assigneePart = !assigneeId
    ? ' Unassigned.'
    : assignee && assignee.id !== env.actor.id
      ? ` Assigned to ${assignee.name}.`
      : '';
  if (!projectId) {
    return assigneeId
      ? `Personal work · visible to the assignee, reporter and admins.${assigneePart}`
      : `Personal work · visible to the reporter and admins.${assigneePart}`;
  }
  const project = env.projects.find((row) => row.id === projectId);
  if (!project) return `Project work · project members can see it.${assigneePart}`;
  const visibility =
    project.visibility === 'private'
      ? 'Private project · only the lead and explicit members can see it.'
      : project.visibility === 'team'
        ? 'Team project · lead, members and the owner team can see it.'
        : 'Company project · internal organization members can see it.';
  return `${project.name} · ${visibility}${assigneePart}`;
}

export function isScopeChanging(
  env: Pick<WorkCommandEnv, 'actor' | 'projects' | 'users'>,
  projectId: string | null,
  assigneeId: string | null
): boolean {
  return Boolean(projectId) || (Boolean(assigneeId) && assigneeId !== env.actor.id);
}

export function taskSourceFieldsForRef(source: ResourceRef): {
  sourceType: TaskSourceType;
  sourceModule: ModuleId;
  sourceEntityId: string;
} {
  if (source.sourceModule === 'chat') {
    return { sourceType: 'chat', sourceModule: 'chat', sourceEntityId: source.resourceId };
  }
  if (source.sourceModule === 'meetings') {
    return {
      sourceType: 'meetings',
      sourceModule: 'meetings',
      sourceEntityId: source.resourceId,
    };
  }
  if (source.sourceModule === 'mail') {
    return { sourceType: 'mail', sourceModule: 'mail', sourceEntityId: source.resourceId };
  }
  return { sourceType: 'docs', sourceModule: 'workspace', sourceEntityId: source.resourceId };
}

export function draftToPreviewFields(
  env: Pick<WorkCommandEnv, 'projects' | 'users'>,
  draft: WorkTaskDraft
): Array<{ label: string; value: string }> {
  const project = draft.projectId
    ? env.projects.find((row) => row.id === draft.projectId)
    : undefined;
  const assignee = env.users.find((row) => row.id === draft.assigneeId);
  return [
    { label: 'Title', value: draft.title.trim() },
    { label: 'Project', value: project ? project.name : 'No project' },
    { label: 'Assignee', value: assignee?.name ?? 'Unassigned' },
    { label: 'Due', value: draft.dueDate || 'No due date' },
    { label: 'Priority', value: draft.priority },
  ];
}

export function taskStatusLabel(task: Pick<TaskItem, 'status' | 'completed'>): string {
  if (task.completed || task.status === 'done') return 'Done';
  if (task.status === 'in_progress') return 'In progress';
  if (task.status === 'in_review') return 'In review';
  if (task.status === 'backlog') return 'Backlog';
  if (task.status === 'declined') return 'Declined';
  if (task.status === 'triage') return 'Triage';
  return 'To do';
}
