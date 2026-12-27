export type StoreResetReason = 'workspace' | 'persona';

const registry = new Set<() => void>();
const workspaceRegistry = new Set<() => void>();

/** Register a store reset callback (runs on persona switch, demo reset, logout, and org change). */
export function registerStoreReset(fn: () => void): () => void {
  registry.add(fn);
  return () => {
    registry.delete(fn);
  };
}

/**
 * Register a workspace-scoped reset callback: preserved when switching demo personas, cleared on
 * demo reset, logout, organization change, and default `resetAllStores()`.
 */
export function registerWorkspaceReset(fn: () => void): () => void {
  workspaceRegistry.add(fn);
  return () => {
    workspaceRegistry.delete(fn);
  };
}

/** Run every registered reset once; `'persona'` preserves workspace-scoped state. */
export function resetAllStores(reason: StoreResetReason = 'workspace'): void {
  for (const fn of [...registry]) {
    fn();
  }
  if (reason !== 'persona') {
    for (const fn of [...workspaceRegistry]) {
      fn();
    }
  }
}
