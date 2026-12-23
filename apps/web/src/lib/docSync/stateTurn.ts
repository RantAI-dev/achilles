// State reads run one at a time: across tabs with Web Locks, else within this tab.
import type { DocSyncDeps } from './types';

const LOCK_NAME = 'achilles.docSync.stateRead';

export function createStateTurn(locks: LockManager | null): DocSyncDeps['stateTurn'] {
  if (locks !== null) {
    return <T>(read: () => Promise<T>): Promise<T> => locks.request(LOCK_NAME, () => read());
  }
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(read: () => Promise<T>): Promise<T> => {
    const next = tail.then(read);
    tail = next.catch(() => {});
    return next;
  };
}
