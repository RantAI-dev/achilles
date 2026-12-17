import { useMemo } from 'react';
import { canViewAsset, canViewProject } from '../../../lib/permissions';
import type {
  DriveSection,
  Team,
  TaskProject,
  UserProfile,
  WorkspaceAsset,
  WorkspaceAssetType,
  WorkspaceSpace,
} from '../../../types/achilles';

interface DriveFilterInput {
  currentUser: UserProfile;
  assets: WorkspaceAsset[];
  spaces: WorkspaceSpace[];
  teams: Team[];
  projects: TaskProject[];
  activeProjectScope: string | null;
  selectedSpaceId: string | null;
  driveSection: DriveSection;
  workspaceTypeFilter: WorkspaceAssetType | 'all';
  searchQuery: string;
}

/** The project lookup and the visible, filtered file list the Drive page renders. */
export function useDriveFilters({
  currentUser,
  assets,
  spaces,
  teams,
  projects,
  activeProjectScope,
  selectedSpaceId,
  driveSection,
  workspaceTypeFilter,
  searchQuery,
}: DriveFilterInput) {
  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  const projectMap = useMemo(() => {
    const map = new Map<string, TaskProject>();
    for (const p of viewableProjects) {
      map.set(p.id, p);
    }
    return map;
  }, [viewableProjects]);

  const scopedProject = activeProjectScope ? projectMap.get(activeProjectScope) ?? null : null;

  const spaceNameMap = useMemo(() => {
    const map = new Map<string, (typeof spaces)[number]>();
    for (const s of spaces) {
      map.set(s.id, s);
    }
    return map;
  }, [spaces]);

  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return assets.filter((a) => {
      if (!canViewAsset(currentUser, a, spaces, teams)) return false;
      if (scopedProject && !a.projectIds?.includes(scopedProject.id)) return false;
      if (workspaceTypeFilter !== 'all' && a.type !== workspaceTypeFilter) return false;
      if (selectedSpaceId && a.spaceId !== selectedSpaceId) return false;
      if (driveSection === 'starred' && !a.starred) return false;
      if (driveSection === 'my-drive' && (a.driveSection !== 'my-drive' || a.ownerId !== currentUser.id)) return false;
      if (driveSection === 'shared-with-me') {
        if (a.ownerId === currentUser.id) return false;
        const isSharedWithCurrentUser = a.guests.some(
          (g) => g.email.toLowerCase() === currentUser.email.toLowerCase()
        );
        const isUnownedSharedWithMe = a.driveSection === 'shared-with-me';
        if (!isSharedWithCurrentUser && !isUnownedSharedWithMe) return false;
      }
      if (driveSection === 'shared-drives' && a.driveSection !== 'shared-drives') return false;
      if (q) {
        const spaceName = a.spaceId ? spaceNameMap.get(a.spaceId)?.name.toLowerCase() ?? '' : '';
        const projectMatch = (a.projectIds ?? []).some((pid) => {
          const p = projectMap.get(pid);
          return p ? p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q) : false;
        });
        if (
          !a.title.toLowerCase().includes(q) &&
          !a.folder.toLowerCase().includes(q) &&
          !spaceName.includes(q) &&
          !projectMatch
        ) {
          return false;
        }
      }
      return true;
    });
  }, [
    assets,
    currentUser,
    spaces,
    teams,
    scopedProject,
    workspaceTypeFilter,
    driveSection,
    selectedSpaceId,
    searchQuery,
    spaceNameMap,
    projectMap,
  ]);

  return { projectMap, scopedProject, filteredAssets };
}
