import { useMemo } from 'react';
import { canViewProject } from '../../../lib/permissions';
import type { TaskProject, Team, UserProfile } from '../../../types/achilles';

interface DriveProjectInput {
  currentUser: UserProfile;
  teams: Team[];
  projects: TaskProject[];
  /** The active project scope, already gated on the tasks door by the caller. */
  activeProjectScope: string | null;
}

/** The viewable-project lookup the Drive badges draw from, and the scoped project itself. */
export function useDriveFilters({
  currentUser,
  teams,
  projects,
  activeProjectScope,
}: DriveProjectInput) {
  const projectMap = useMemo(() => {
    const map = new Map<string, TaskProject>();
    for (const p of projects) {
      if (p.status !== 'archived' && canViewProject(currentUser, p, teams)) {
        map.set(p.id, p);
      }
    }
    return map;
  }, [projects, currentUser, teams]);

  const scopedProject = activeProjectScope
    ? projectMap.get(activeProjectScope) ?? null
    : null;

  return { projectMap, scopedProject };
}
