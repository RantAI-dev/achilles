import type { LockManagerLike } from '../osAlertLeader';

/**
 * Exclusive lock manager with the same contract as `navigator.locks.request`: a lock is granted
 * to one waiter at a time, held until the callback's promise settles, and an aborted waiter
 * is dropped from the queue.
 */
export class FakeLockManager implements LockManagerLike {
  private readonly held = new Set<string>();
  private readonly waiting = new Map<string, Array<{ run: () => void; cancel: () => void }>>();

  request(
    name: string,
    options: { signal?: AbortSignal },
    callback: () => Promise<void>
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const run = () => {
        this.held.add(name);
        Promise.resolve()
          .then(callback)
          .then(resolve, reject)
          .finally(() => {
            this.held.delete(name);
            this.grantNext(name);
          });
      };
      const cancel = () => {
        const queue = this.waiting.get(name) ?? [];
        this.waiting.set(
          name,
          queue.filter((entry) => entry.run !== run)
        );
        reject(new DOMException('aborted', 'AbortError'));
      };
      if (options.signal?.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (this.held.has(name)) {
        const queue = this.waiting.get(name) ?? [];
        queue.push({ run, cancel });
        this.waiting.set(name, queue);
      } else {
        run();
      }
    });
  }

  private grantNext(name: string): void {
    const queue = this.waiting.get(name) ?? [];
    const next = queue.shift();
    this.waiting.set(name, queue);
    next?.run();
  }
}
