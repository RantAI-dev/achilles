import { SILENT_MS } from './protocol.ts';

/** A page that loads again has to fetch and start everything first. */
const RELOAD_MS = 15_000;

/** Knows when each page spoke last. A page is watched from its first word on. */
export function silenceWatch() {
  const deadline = new Map<string, number>();
  return {
    heard(who: string, now: number) {
      deadline.set(who, now + SILENT_MS);
    },
    reloading(who: string, now: number) {
      deadline.set(who, now + RELOAD_MS);
    },
    /** The first page that said nothing for too long. */
    silent(now: number): string | undefined {
      for (const [who, until] of deadline) if (now > until) return who;
      return undefined;
    },
  };
}
