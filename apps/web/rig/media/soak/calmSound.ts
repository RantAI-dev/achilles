/** How much of the judged time each way of the calm room was silent, minute by minute. */
import { median } from '../metrics/median.ts';
import type { CalmMinute, WaySound } from './types.ts';

/** A measured minute is bad for a way when more than this share of its judged time was silent. */
export const BAD_SOUND_SHARE = 0.1;
/** A way fails when it has more bad minutes than this in the whole run. */
export const MAX_BAD_MINUTES = 3;

/** A minute whose ways can be read, and who was out of the room in it. */
export interface ReadMinute {
  minute: CalmMinute;
  absent: ReadonlySet<string>;
}

/** One entry for each way that had a value in any minute. */
export function soundByWay(read: readonly ReadMinute[]): WaySound[] {
  const shares = new Map<string, { share: number; at: number }[]>();
  for (const { minute, absent } of read) {
    for (const w of minute.ways ?? []) {
      if (w.soundGoneMs === null || absent.has(w.viewer) || absent.has(w.from)) continue;
      const way = `${w.viewer}<-${w.from}`;
      if (!shares.has(way)) shares.set(way, []);
      shares.get(way)!.push({ share: w.soundGoneMs / (w.soundJudgedMs ?? minute.end - minute.start), at: minute.start });
    }
  }
  return [...shares].map(([way, values]) => {
    const bad = values.filter((v) => v.share > BAD_SOUND_SHARE);
    return {
      way,
      medianShare: median(values.map((v) => v.share))!,
      highestShare: Math.max(...values.map((v) => v.share)),
      badMinutes: bad.length,
      ...(bad.length > 0 ? { firstBadAt: bad[0]!.at } : {}),
    };
  });
}
