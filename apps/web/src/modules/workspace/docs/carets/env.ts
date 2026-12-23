// What the carets take from the browser, so a test can hold the time and the frames.
import type { DocClock } from '../../../../lib/docSync/types';

export interface CaretEnv {
  clock: DocClock;
  visible(): boolean;
  onVisibility(run: () => void): () => void;
  /** Runs `run` before the next paint; the answer takes it back. */
  frame(run: () => void): () => void;
}

export const browserEnv: CaretEnv = {
  clock: {
    now: () => Date.now(),
    setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
  },
  visible: () => document.visibilityState !== 'hidden',
  onVisibility(run) {
    document.addEventListener('visibilitychange', run);
    return () => document.removeEventListener('visibilitychange', run);
  },
  frame(run) {
    const id = requestAnimationFrame(() => run());
    return () => cancelAnimationFrame(id);
  },
};
