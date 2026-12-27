import { canReadProjectless } from '../connectedWork/itemRules';
import { useCallback, useMemo } from 'react';
import { canViewProject } from '../../../lib/permissions';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import type { WorkSurface } from '../workSurface';
import type { ContextKey } from '../workTeams/contract';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import { useProductMembership } from '../productWork/useProductMembership';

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

/** Builds the real WorkSurface from the visible rows and the shared WorkTeams/store hooks. */
export function useWorkSurface(open: WorkSurface['open']): WorkSurface {
  const app = useAchilles();
  const teams = useWorkTeams();
  const membership = useProductMembership(teams);
  const projects = useMemo(
    () => visibleWorkProjects(app.currentUser, app.projects, app.teams),
    [app.currentUser, app.projects, app.teams],
  );
  const surfaceTeams = useMemo(() => {
    if (teams.enabled) return teams;
    const scoped =
      app.activeProjectScope &&
      projects.some((project) => project.id === app.activeProjectScope && project.status !== 'archived')
        ? (`project:${app.activeProjectScope}` as ContextKey)
        : null;
    return {
      ...teams,
      focus: scoped,
      setFocus(key: ContextKey | null) {
        const nextProjectId = key?.startsWith('project:') ? key.slice('project:'.length) : null;
        app.setActiveProjectScope(nextProjectId);
      },
    };
  }, [teams, app.activeProjectScope, app.setActiveProjectScope, projects]);
  const items = useMemo(
    () => visibleWorkItems(app.currentUser, app.tasks, app.projects, app.teams),
    [app.currentUser, app.tasks, app.projects, app.teams],
  );
  const productContexts = useMemo(
    () => surfaceTeams.contexts.filter((context) => context.key.startsWith('product:')),
    [surfaceTeams.contexts],
  );

  const inContext = useCallback(
    (task: TaskItem, key: ContextKey): boolean => {
      if (key.startsWith('project:')) {
        const projectId = key.slice('project:'.length);
        return projects.some((project) => project.id === projectId) && task.projectId === projectId;
      }
      if (!productContexts.some((context) => context.key === key)) return false;
      return membership(task, key);
    },
    [projects, productContexts, membership],
  );

  return useMemo(
    () => ({ teams: surfaceTeams, items, projects, open, inContext }),
    [surfaceTeams, items, projects, open, inContext],
  );
}
