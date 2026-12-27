/** Finds a calm minute for a reload that should not meet a change of load. */
import type { PlannedOffice, SoakConfig, Span } from './types.ts';

const SECOND = 1000;
const HOUR = 3_600_000;
/** The session has to be older than this when it is taken up again. */
export const SESSION_MS = 6 * HOUR;
const AWAY_MS = 120 * SECOND;
const AWAY_REHEARSAL_MS = 30 * SECOND;

const gap = (a: Span, b: Span): number => Math.max(b.start - a.end, a.start - b.end, 0);
const touches = (a: Span, b: Span): boolean => a.start < b.end && a.end > b.start;

export const noPlace = (config: SoakConfig): Error => {
  const away = (config.rehearsal ? AWAY_REHEARSAL_MS : AWAY_MS) / SECOND;
  return new Error(`the plan has no place where the signalling can be lost, ${away} s away from every change of load`);
};

/**
 * The first minute from `from` to `until` that is far enough from every change of load, so that a slow return
 * is the server's own. A rehearsal is too short for that at times and takes the farthest minute.
 */
export function placeApart(
  config: SoakConfig,
  from: number,
  rests: readonly Span[],
  overloads: readonly Span[],
  offices: readonly PlannedOffice[],
  until = Infinity,
): { startMs: number; distanceMs: number } {
  const wanted = config.rehearsal ? AWAY_REHEARSAL_MS : AWAY_MS;
  const moments = offices.flatMap((o) => [o.joinMs, o.cutMs, ...(o.returns ? [o.cutMs + o.returnAfterMs] : []), o.endMs]);
  const avoid = [...rests, ...overloads, ...moments.map((t) => ({ start: t, end: t }))];
  let farthest: { startMs: number; distanceMs: number } | null = null;
  let farthestRank = -Infinity;
  const last = Math.min(until, config.durationMs - config.reloadWindowMs);
  for (let startMs = from; startMs <= last; startMs += SECOND) {
    if (!config.rehearsal && startMs <= SESSION_MS) continue;
    const window = { start: startMs, end: startMs + config.reloadWindowMs };
    const loaded = [...rests, ...overloads].some((s) => touches(window, s));
    const distanceMs = Math.min(...avoid.map((s) => gap(window, s)));
    if (!loaded && distanceMs >= wanted) return { startMs, distanceMs };
    // A minute that touches an overload or a rest only counts when there is no other.
    const rank = loaded ? -1 : distanceMs;
    if (rank > farthestRank) {
      farthestRank = rank;
      farthest = { startMs, distanceMs };
    }
  }
  if (config.rehearsal && farthest) return farthest;
  throw noPlace(config);
}
