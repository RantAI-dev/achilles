/** What the two servers used of the cores they have for themselves. It is a result and voids nothing. */
import { median } from '../metrics/median.ts';
import type { ServerUse } from './oneRun.ts';
import type { PairRecord } from './session.ts';

/** A server that is throttled more often than this, or uses this much of its part, had too little CPU. */
const MAX_THROTTLED = 0.05;
const FULL_SHARE = 0.9;

const atLimit = (use: ServerUse): boolean => use.throttledShare > MAX_THROTTLED || use.busiest.share >= FULL_SHARE;
const percent = (share: number, digits = 0): string => `${(share * 100).toFixed(digits)}%`;

export type Role = 'reference' | 'candidate';

/** The sides of a pair on which a server ran: in a noise pair both are the reference. */
export const sidesOf = ({ slot, sides }: PairRecord, role: Role) =>
  slot.kind === 'noise' ? (role === 'reference' ? [sides.a, sides.b] : []) : [role === 'reference' ? sides.a : sides.b];

const usesOf = (pairs: readonly PairRecord[], role: Role): ServerUse[] =>
  pairs.flatMap((pair) => sidesOf(pair, role).flatMap(({ result }) => (result?.server ? [result.server] : [])));

function roleLines(pairs: readonly PairRecord[], role: Role): string[] {
  const counted = usesOf(pairs.filter((pair) => pair.voidBecause.length === 0), role);
  const middle = (of: (use: ServerUse) => number) => median(counted.map(of)) ?? 0;
  const line = counted.length === 0
    ? `CPU of the ${role}: not measured.`
    : `CPU of the ${role}: ${middle((u) => (u.cpuSeconds * 60) / u.seconds).toFixed(1)} s per minute of the run, ` +
      `${percent(middle((u) => u.share))} of its part, ${percent(middle((u) => u.throttledShare), 1)} of its periods throttled ` +
      `(median, runs that count: ${counted.length}).`;
  // Also of the void runs: too little CPU for the server may be what voided them.
  const all = usesOf(pairs, role);
  const full = all.filter(atLimit);
  if (full.length === 0) return [line];
  const worst = full.map(({ busiest }) => busiest).reduce((most, one) => (one.share > most.share ? one : most));
  const throttled = Math.max(...full.map((use) => use.throttledShare));
  return [
    `The ${role} was at the limit of its CPU in ${full.length} of ${all.length} runs: up to ${percent(worst.share)} of its part (${worst.label}), ` +
      `up to ${percent(throttled, 1)} of its periods throttled. This is a result about the server and voids nothing.`,
    line,
  ];
}

export const serverLoadLines = (pairs: readonly PairRecord[]): string[] =>
  (['reference', 'candidate'] as const).flatMap((role) => roleLines(pairs, role));
