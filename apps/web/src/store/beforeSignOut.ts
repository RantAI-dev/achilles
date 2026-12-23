// What a store must still send while the session stands. `resetAllStores` runs after the logout,
// when the server already refuses the caller.

/** Answers null when there is nothing to send. */
type BeforeSignOut = () => Promise<unknown> | null;

const registry = new Set<BeforeSignOut>();
/** Sign-out waits no longer than this, for all stores together. */
export const BEFORE_SIGN_OUT_LIMIT_MS = 2000;

export function registerBeforeSignOut(fn: BeforeSignOut): () => void {
  registry.add(fn);
  return () => {
    registry.delete(fn);
  };
}

/** Null when no store has anything to send: sign-out must then not wait at all. */
export function runBeforeSignOut(): Promise<void> | null {
  const waits: Promise<unknown>[] = [];
  for (const fn of [...registry]) {
    try {
      const wait = fn();
      if (wait) waits.push(wait);
    } catch {
      // One store's fault keeps nobody signed in.
    }
  }
  if (waits.length === 0) return null;
  return new Promise((resolve) => {
    const limit = setTimeout(resolve, BEFORE_SIGN_OUT_LIMIT_MS);
    void Promise.allSettled(waits).then(() => {
      clearTimeout(limit);
      resolve();
    });
  });
}
