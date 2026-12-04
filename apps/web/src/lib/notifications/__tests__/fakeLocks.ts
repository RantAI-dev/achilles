import type { LockManagerLike } from '../osAlertLeader';

/**
 * Exclusive lock manager with the contract of `navigator.locks.request` for what the leader uses:
 * `ifAvailable` answers at once with `null` when another holder has the lock; otherwise the
 * callback gets a lock object, holds it until its promise settles, and the lock is then free.
 */
export class FakeLockManager implements LockManagerLike {
  private readonly held = new Set<string>();

  isHeld(name: string): boolean {
    return this.held.has(name);
  }

  request(
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void> | void
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.held.has(name)) {
        if (!options.ifAvailable) throw new Error('queued requests are not modelled');
        Promise.resolve()
          .then(() => callback(null))
          .then(resolve, reject);
        return;
      }
      this.held.add(name);
      Promise.resolve()
        .then(() => callback({ name }))
        .then(resolve, reject)
        .finally(() => {
          this.held.delete(name);
        });
    });
  }
}
