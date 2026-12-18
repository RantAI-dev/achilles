import type { ProductKey, ProductWorkspaceState } from './model/types';
import type { ProductWorkStore } from './store';

export type StoreSet = (
  partial:
    | Partial<ProductWorkStore>
    | ((state: ProductWorkStore) => Partial<ProductWorkStore>)
) => void;
export type StoreGet = () => ProductWorkStore;

export function workspaceKey(viewerId: string, key: ProductKey): string {
  return `${viewerId}::${key}`;
}

export function nextRevision(state: { revision: number }): number {
  return state.revision + 1;
}

export function updateWorkspace(
  state: ProductWorkStore,
  viewerId: string,
  key: ProductKey,
  updater: (workspace: ProductWorkspaceState) => ProductWorkspaceState
): Partial<ProductWorkStore> {
  const wsKey = workspaceKey(viewerId, key);
  const current = state.workspaces[wsKey];
  if (!current) return {};
  const next = updater(current);
  if (next === current) return {};
  return { workspaces: { ...state.workspaces, [wsKey]: next }, revision: nextRevision(state) };
}
