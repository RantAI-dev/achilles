export interface SeenEventIds {
  /** True when `id` was already recorded (a resent frame); false records it as new. */
  seen(id: string): boolean;
}

const DEFAULT_CAPACITY = 1_000;

/**
 * The last `capacity` event ids, oldest forgotten first. The server claims at most one batch of
 * `DISPATCH_BATCH_LIMIT = 100` rows per transaction (crates/achilles-db/src/outbox/dispatch.rs),
 * so a crash resends at most one batch; 1,000 remembered ids cover it.
 */
export function createSeenEventIds(capacity: number = DEFAULT_CAPACITY): SeenEventIds {
  const remembered = new Set<string>();
  const order: string[] = [];
  return {
    seen(id: string): boolean {
      if (remembered.has(id)) return true;
      remembered.add(id);
      order.push(id);
      while (order.length > capacity) {
        const oldest = order.shift();
        if (oldest !== undefined) remembered.delete(oldest);
      }
      return false;
    },
  };
}
