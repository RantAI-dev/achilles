import { canViewProject } from '../../../lib/permissions';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { canReadProjectless } from '../connectedWork/itemRules';

/** Projects the viewer may read. Archived projects stay available for history; guests never see private ones. */
export function visibleWorkProjects(
  actor: UserProfile,
  projects: readonly TaskProject[],
  teams: readonly Team[],
): TaskProject[] {
  return projects.filter(
    (project) =>
      canViewProject(actor, project, [...teams]) &&
      !(actor.orgRole === 'guest' && project.visibility === 'private'),
  );
}

/**
 * The ACL boundary for Work rows. Project work follows canViewProject (archives included).
 * Projectless work is limited to the assignee, reporter, admins, the responsible team lead and
 * general triage rights. No count or row from a hidden project or private guest project is kept.
 */
export function visibleWorkItems(
  actor: UserProfile,
  tasks: readonly TaskItem[],
  projects: readonly TaskProject[],
  teams: readonly Team[],
): TaskItem[] {
  const visibleProjects = visibleWorkProjects(actor, projects, teams);
  const projectIds = new Set(visibleProjects.map((project) => project.id));
  const seen = new Set<string>();
  const rows: TaskItem[] = [];
  for (const task of tasks) {
    if (seen.has(task.id)) continue;
    let visible: boolean;
    if (task.projectId) {
      const project = visibleProjects.find((row) => row.id === task.projectId);
      visible =
        projectIds.has(task.projectId) &&
        !!project &&
        !(actor.orgRole === 'guest' && project.visibility === 'private');
    } else {
      visible = canReadProjectless(actor, task, teams);
    }
    if (!visible) continue;
    seen.add(task.id);
    rows.push(task);
  }
  return rows;
}
