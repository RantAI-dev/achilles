import { SEQUENCE_LENGTH, SYMBOL_MS } from './melody';

/** After this long the melody of a person begins again. */
export const MELODY_PERIOD_MS = SEQUENCE_LENGTH * SYMBOL_MS;

/**
 * Where symbol 0 lies on an audio clock, in seconds, so that it falls on a multiple of the period of
 * `Date.now()`. Everybody shares those moments, so two people are 7.68 s apart in the melody whenever
 * each of them started. `offset` is `Date.now() - currentTime * 1000`. Mostly negative: the melody
 * then begins in its middle.
 */
export function melodyStartCtx(now: number, offset: number): number {
  return (Math.floor(now / MELODY_PERIOD_MS) * MELODY_PERIOD_MS - offset) / 1000;
}
