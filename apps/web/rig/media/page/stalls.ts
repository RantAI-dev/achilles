import type { Emit } from './emit.ts';

const TICK_MS = 20;
const LONG_MS = 50;

/** Reports when the main thread was blocked. `t` is the end of the stall. */
export function watchStalls(who: string, emit: Emit) {
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    const ms = Math.round(now - last - TICK_MS);
    last = now;
    if (ms > LONG_MS) emit({ k: 'stall', t: Date.now(), who, ms });
  }, TICK_MS);
}
