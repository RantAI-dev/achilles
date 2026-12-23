// What a store must still send while the session stands. `resetAllStores` runs after the logout,
// when the server already refuses the caller.

/** Answers null when there is nothing to send. `signal` gives up its requests at the limit. */
type BeforeSignOut = (signal: AbortSignal) => Promise<unknown> | null;

const registry = new Set<BeforeSignOut>();
/** Sign-out waits no longer than this, for all stores together. */
export const BEFORE_SIGN_OUT_LIMIT_MS = 2000;
let running: Promise<void> | null = null;

export function registerBeforeSignOut(fn: BeforeSignOut): () => void {
  registry.add(fn);
  return () => {
    registry.delete(fn);
  };
}

/** Null when no store has anything to send: sign-out must then not wait at all. */
export function runBeforeSignOut(): Promise<void> | null {
  // A second press finds nothing left to send, and must still wait for what the first one sent.
  if (running) return running;
  const limitReached = new AbortController();
  const waits: Promise<unknown>[] = [];
  for (const fn of [...registry]) {
    try {
      const wait = fn(limitReached.signal);
      if (wait) waits.push(wait);
    } catch {
      // One store's fault keeps nobody signed in.
    }
  }
  if (waits.length === 0) return null;
  const wait = new Promise<void>((resolve) => {
    const limit = setTimeout(() => {
      // A request answered later would be answered to whoever signs in next.
      limitReached.abort();
      resolve();
    }, BEFORE_SIGN_OUT_LIMIT_MS);
    void Promise.allSettled(waits).then(() => {
      clearTimeout(limit);
      resolve();
    });
  });
  running = wait;
  void wait.then(() => (running = null));
  return wait;
}
