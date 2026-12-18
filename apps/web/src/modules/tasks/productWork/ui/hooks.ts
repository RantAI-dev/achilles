import { useEffect, useMemo } from 'react';
import { useAchilles } from '../../../../store/AchillesContext';
import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import type { WorkContext } from '../../workTeams/contract';
import { createSeedProductState } from '../model/seed';
import type { ProductKey, ProductWorkspaceState } from '../model/types';
import { useProductWorkStore, workspaceKey } from '../store';

export function useViewer() {
  const { currentUser, users, addTask } = useAchilles();
  const getUser = useMemo(
    () => (id: string): UserProfile =>
      users.find((user) => user.id === id) ?? {
        id,
        name: 'Unassigned',
        initials: '?',
        role: '',
        orgRole: 'guest',
        departmentId: '',
        departmentName: '',
        email: '',
        timezone: 'UTC',
        workingHours: '',
        status: 'available',
        avatarColor: '',
      },
    [users]
  );
  return { currentUser, users, addTask, getUser };
}

export function useEnsureAllProducts(
  viewerId: string,
  contexts: WorkContext[],
  users: UserProfile[],
  items: TaskItem[],
  projects: TaskProject[]
): void {
  const ensureAll = useProductWorkStore((state) => state.ensureAll);
  useEffect(() => {
    ensureAll(viewerId, contexts, users, items, projects);
  }, [ensureAll, viewerId, contexts, users, items, projects]);
}

export function useProductWorkspace(
  viewerId: string,
  context: { key: ProductKey; name: string; canManage: boolean; archived: boolean },
  users: UserProfile[],
  items: TaskItem[],
  projects: TaskProject[]
): ProductWorkspaceState {
  const workspaces = useProductWorkStore((state) => state.workspaces);
  const ensure = useProductWorkStore((state) => state.ensure);
  useEffect(() => {
    ensure(viewerId, context, users, items, projects);
  }, [ensure, viewerId, context.key, context.name, context.canManage, context.archived, users, items, projects]);
  const fallback = useMemo(
    () =>
      createSeedProductState({
        viewerId,
        context,
        users,
        items,
        projects,
      }),
    [viewerId, context.key, context.name, context.canManage, context.archived, users, items, projects]
  );
  return workspaces[workspaceKey(viewerId, context.key)] ?? fallback;
}

export function useWorkspacesMap() {
  return useProductWorkStore((state) => state.workspaces);
}

export function useProductStoreActions() {
  return useProductWorkStore.getState();
}

export function nowIso(): string {
  return new Date().toISOString();
}
