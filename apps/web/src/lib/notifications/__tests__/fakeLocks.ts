import type { LockManagerLike } from '../osAlertLeader';

interface Waiter {
  callback: (lock: unknown) => Promise<void> | void;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
}

/**
 * Exclusive lock manager with the contract of `navigator.locks.request` for what the leader uses:
 * `ifAvailable` answers at once with `null` when another holder has the lock. A plain request
 * queues behind the holder, is granted in order when the lock is released, and rejects with an
 * AbortError if its signal aborts while it waits. A granted lock is held until the callback's
 * promise settles.
 */
export class FakeLockManager implements LockManagerLike {
  private readonly held = new Set<string>();
  private readonly queues = new Map<string, Waiter[]>();

  isHeld(name: string): boolean {
    return this.held.has(name);
  }

  /** Requests still waiting in the queue for `name`. */
  waiting(name: string): number {
    return this.queues.get(name)?.length ?? 0;
  }

  request(
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void> | void
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(abortError());
        return;
      }
      if (this.held.has(name)) {
        if (options.ifAvailable) {
          Promise.resolve()
            .then(() => callback(null))
            .then(resolve, reject);
          return;
        }
        this.enqueue(name, { callback, resolve, reject, signal: options.signal });
        return;
      }
      this.grant(name, callback, resolve, reject);
    });
  }

  private enqueue(name: string, waiter: Waiter): void {
    const queue = this.queues.get(name) ?? [];
    queue.push(waiter);
    this.queues.set(name, queue);
    waiter.signal?.addEventListener('abort', () => {
      const current = this.queues.get(name) ?? [];
      const index = current.indexOf(waiter);
      if (index === -1) return;
      current.splice(index, 1);
      waiter.reject(abortError());
    });
  }

  private grant(
    name: string,
    callback: (lock: unknown) => Promise<void> | void,
    resolve: (value: unknown) => void,
    reject: (reason: unknown) => void
  ): void {
    this.held.add(name);
    Promise.resolve()
      .then(() => callback({ name }))
      .then(resolve, reject)
      .finally(() => {
        this.held.delete(name);
        this.grantNext(name);
      });
  }

  private grantNext(name: string): void {
    const next = this.queues.get(name)?.shift();
    if (next) this.grant(name, next.callback, next.resolve, next.reject);
  }
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}
