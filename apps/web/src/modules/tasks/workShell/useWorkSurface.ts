import { useCallback, useMemo } from 'react';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem } from '../../../types/achilles';
import type { WorkSurface } from '../workSurface';
import type { ContextKey } from '../workTeams/contract';
import { useWorkTeams } from '../workTeams/useWorkTeams';
import { useProductMembership } from '../productWork/useProductMembership';
import { visibleWorkItems, visibleWorkProjects } from './workVisibility';

export { visibleWorkItems, visibleWorkProjects } from './workVisibility';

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
