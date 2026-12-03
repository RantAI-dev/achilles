const registry = new Set<() => void>();

/** Register a store reset callback; returns an unregister function. */
export function registerStoreReset(fn: () => void): () => void {
  registry.add(fn);
  return () => {
    registry.delete(fn);
  };
}

/** Run every currently registered store reset once. */
export function resetAllStores(): void {
  for (const fn of [...registry]) {
    fn();
  }
}
