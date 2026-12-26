/** What a log of this run has to hold. Only a folder with a run id is asked for it. */
import type { RunTimes } from './runClock.ts';
import type { Act, Sample, SoakConfig } from './types.ts';

/** The calm room joins before `startedAt`. */
export const WARMUP_MS = 5 * 60_000;
const OFFICE_JOIN_MS = 60_000;

export interface Expected {
  room: string;
  /** The address its connections come from, as the acts name it. */
  address: string | undefined;
  need: number;
  from: number;
  to: number;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

export function expectedConnections(config: SoakConfig, acts: readonly Act[], samples: readonly Sample[]): Expected[] {
  const end = Math.max(config.startedAt, samples.at(-1)?.t ?? 0, acts.at(-1)?.t ?? 0);
  const ips = acts.find((a) => a.kind === 'start')?.detail?.ips as Record<string, unknown> | undefined;
  const failed = new Set(acts.filter((a) => a.kind === 'office-failed').map((a) => a.room));
  const offices = acts.filter((a) => a.kind === 'office-start' && a.room && !failed.has(a.room));
  return [
    { room: 'calm', address: text(ips?.calm), need: config.calmPeople.length, from: config.startedAt - WARMUP_MS, to: end },
    ...offices.map((a) => ({
      room: a.room!,
      address: text(a.detail?.ip),
      need: a.people ?? config.officeSize,
      from: a.t,
      to: a.t + OFFICE_JOIN_MS,
    })),
  ];
}

export const isWithin = (times: RunTimes, expected: Expected): boolean =>
  times.some((t) => t >= expected.from && t <= expected.to);

/** Names every room with too few, with the numbers, or null when all are there. */
export function shortfall(expected: readonly Expected[], found: (room: Expected) => number): string | null {
  const short = expected.flatMap((room) => {
    const count = found(room);
    return count < room.need ? [`${room.room} ${count} of ${room.need}`] : [];
  });
  return short.length > 0 ? short.join(', ') : null;
}
