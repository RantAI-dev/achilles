/** Monotonic soak clock anchored once to wall time so NTP steps cannot break intervals or gaps. */
export interface SoakClock {
  now(): number;
  wallNow(): number;
  /** `wall - monotonic`; subtract from page-stamped `Date.now()` events. */
  wallOffset(): number;
  /** Converts a monotonic timestamp to wall-clock ISO time for `docker logs --since`. */
  toWallIso(t: number): string;
}

export function createSoakClock(deps?: {
  nowWall?: () => number;
  nowMono?: () => number;
}): SoakClock {
  const nowWall = deps?.nowWall ?? (() => Date.now());
  const nowMono = deps?.nowMono ?? (() => performance.now());
  const originWall = nowWall();
  const originMono = nowMono();
  const now = () => Math.round(originWall + (nowMono() - originMono));
  const wallOffset = () => nowWall() - now();
  return {
    now,
    wallNow: nowWall,
    wallOffset,
    toWallIso: (t) => new Date(t + wallOffset()).toISOString(),
  };
}
