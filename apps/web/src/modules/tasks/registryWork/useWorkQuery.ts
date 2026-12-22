import { useMemo } from 'react';
import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem } from '../../../types/achilles';
import { createSeedProductState } from '../productWork/model/seed';
import { isProductKey, type ProductKey, type ProductWorkspaceState } from '../productWork/model/types';
import { useProductWorkStore, workspaceKey } from '../productWork/store';
import type { WorkSurface } from '../workSurface';
import { type WorkContext } from '../workTeams/contract';
import type { CustomWorkType } from './types';
import { buildWorkQuery, type WorkQueryModel } from './workQueryAdapter';

/** Resolve viewer-scoped product workspaces, seeding readable products before first open. */
export function useWorkQueryModel(
  surface: WorkSurface,
  items: TaskItem[],
  customTypes: CustomWorkType[],
): WorkQueryModel {
  const app = useAchilles();
  const storedWorkspaces = useProductWorkStore((state) => state.workspaces);
  return useMemo(() => {
    const workspaces: Record<string, ProductWorkspaceState> = {};
    const contexts = surface.teams.contexts;
    for (const context of contexts) {
      if (!isProductKey(context.key)) continue;
      const key = workspaceKey(app.currentUser.id, context.key);
      const stored = storedWorkspaces[key];
      workspaces[context.key] =
        stored ??
        createSeedProductState({
          viewerId: app.currentUser.id,
          context: {
            ...context,
            key: context.key as ProductKey,
            name: context.name,
            canManage: context.canManage,
            archived: context.archived,
          } satisfies WorkContext & { key: ProductKey },
          users: app.users,
          items,
          projects: surface.projects,
        });
    }
    return buildWorkQuery({
      items,
      projects: surface.projects,
      teams: app.teams,
      users: app.users,
      sprints: app.sprints,
      customTypes,
      contexts,
      workspaces,
      inContext: surface.inContext,
      productProjects: surface.teams.productProjects,
      currentUserId: app.currentUser.id,
      today: WORKSPACE_TODAY_ISO,
    });
  }, [
    app.currentUser.id,
    app.sprints,
    app.teams,
    app.users,
    customTypes,
    items,
    storedWorkspaces,
    surface.inContext,
    surface.projects,
    surface.teams.contexts,
    surface.teams.productProjects,
  ]);
}
