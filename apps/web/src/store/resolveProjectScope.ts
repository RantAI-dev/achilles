import { canViewProject } from '../lib/permissions';
import type { TaskProject, Team, UserProfile } from '../types/achilles';

/** Returns `scopeId` only while it names an active project the user may view; otherwise null. */
export function resolveVisibleProjectScope(
  scopeId: string | null,
  projects: readonly TaskProject[],
  user: UserProfile | undefined,
  teams: Team[],
): string | null {
  if (!scopeId || !user) return null;
  const project = projects.find((p) => p.id === scopeId);
  if (!project || project.status === 'archived' || !canViewProject(user, project, teams)) {
    return null;
  }
  return project.id;
}
