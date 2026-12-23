import { useCallback } from 'react';
import { useAchilles } from '../../../store/AchillesContext';
import type { ContextKey, WorkTeams } from '../workTeams/contract';
import type { TaskItem } from '../../../types/achilles';
import { hasMembershipReasons, reasonsForTask } from './model/membership';
import { isProductKey, projectIdOf } from './model/types';
import { useProductWorkStore, workspaceKey } from './store';

/**
 * Reactive product/project membership for visible work items. The union keeps direct, feature and
 * project reasons independent and deduplicates by item ID through the predicate's boolean result.
 */
export function useProductMembership(teams: WorkTeams): (task: TaskItem, key: ContextKey) => boolean {
  const { currentUser } = useAchilles();
  const workspaces = useProductWorkStore((state) => state.workspaces);
  const viewerId = currentUser.id;
  return useCallback(
    (task: TaskItem, key: ContextKey): boolean => {
      if (isProductKey(key)) {
        const state = workspaces[workspaceKey(viewerId, key)];
        return hasMembershipReasons(reasonsForTask(state, teams, key, task));
      }
      return task.projectId === projectIdOf(key);
    },
    [workspaces, viewerId, teams]
  );
}
