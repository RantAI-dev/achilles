import { useEffect, useState } from 'react';

export interface PanelNowClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

const defaultClock: PanelNowClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export function msUntilNextLocalMidnight(now: Date): number {
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    0,
    0
  );
  return Math.max(1, nextMidnight.getTime() - now.getTime() + 1);
}

/**
 * Keeps a `Date` snapshot moving forward while the notification panel is open: updates when the
 * panel opens, whenever data is refetched (`refetchVersion`), and at each local midnight so
 * "Today" and "Yesterday" groups never go stale.
 */
export function usePanelNow(
  open: boolean,
  refetchVersion: number,
  clock: PanelNowClock = defaultClock
): Date {
  const [now, setNow] = useState<Date>(() => new Date(clock.now()));

  useEffect(() => {
    if (!open) return;
    setNow(new Date(clock.now()));
  }, [open, refetchVersion, clock]);

  useEffect(() => {
    if (!open) return;
    const current = new Date(clock.now());
    const delayMs = msUntilNextLocalMidnight(current);
    const timer = clock.setTimeout(() => {
      setNow(new Date(clock.now()));
    }, delayMs);
    return () => {
      clock.clearTimeout(timer);
    };
  }, [open, now, clock]);

  return now;
}
