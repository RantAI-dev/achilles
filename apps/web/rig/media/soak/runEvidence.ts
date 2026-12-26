/** What a log of this run has to hold. Only a folder with a run id is asked for it. */
import type { RunTimes, ToRunClock } from './runClock.ts';
import type { SessionLine } from './sessions.ts';
import type { Act, SoakConfig } from './types.ts';

/** The calm room joins before `startedAt`. Only those first connections count: a later one is of a reload. */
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

/** The calm room first, then each office that started. */
export function expectedConnections(config: SoakConfig, acts: readonly Act[]): [Expected, ...Expected[]] {
  const ips = acts.find((a) => a.kind === 'start')?.detail?.ips as Record<string, unknown> | undefined;
  const failed = new Set(acts.filter((a) => a.kind === 'office-failed').map((a) => a.room));
  const offices = acts.filter((a) => a.kind === 'office-start' && a.room && !failed.has(a.room));
  return [
    { room: 'calm', address: text(ips?.calm), need: config.calmPeople.length, from: config.startedAt - WARMUP_MS, to: config.startedAt },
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

/**
 * What `server.log` misses, or null. It names the participant of each `joined` line, so in the calm room every
 * person has to have one, by the looks at their own id.
 */
export function missingJoins(
  config: SoakConfig,
  acts: readonly Act[],
  joins: readonly { t: number; room: string; participant: string }[],
  sessions: readonly SessionLine[],
  onRunClock: ToRunClock,
): string | null {
  const [calm, ...offices] = expectedConnections(config, acts);
  const joinedIn = (room: Expected) =>
    new Set(joins.filter((j) => j.room === room.room && isWithin(onRunClock(j.t), room)).map((j) => j.participant));
  const first = joinedIn(calm);
  const absent = config.calmPeople.filter(
    (who) => !sessions.some((l) => l.k === 'self' && l.who === who && l.me !== undefined && first.has(l.me.sid)),
  );
  const short = [
    ...(absent.length > 0 ? [`calm without ${absent.join(', ')}`] : []),
    shortfall(offices, (room) => joinedIn(room).size),
  ].filter(Boolean);
  return short.length > 0 ? short.join(', ') : null;
}
