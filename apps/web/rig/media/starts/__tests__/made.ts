/** Made-up events of a session of repeated starts: `ana` watches `ben` and `cleo`. */
import { detectSymbol, melodySample } from '../../signal/melody';
import type { PictureEvent, RigEvent, ToneEvent } from '../../types';
import type { Start } from '../records';

export const T0 = 1_784_000_000_000;
/** Symbol 0 of every melody left its sender at this time, at this point of its audio clock. */
const MELODY_AT = T0 - 2000;
const MELODY_CTX = 5;
const RATE = 48_000;
export const PERSONS = { ben: 2, cleo: 3 } as const;

export const start = (asked: number, end: number, more: Partial<Start> = {}): Start => ({
  no: 1, asked: T0 + asked, end: T0 + end, load: 5, throttled: {}, ...more,
});

export function screen(at: number, width: number, contrast: number): PictureEvent {
  return {
    k: 'picture', t: T0 + at, viewer: 'ana', from: 'ben', source: 'screen_share',
    stamp: (T0 + at) % 2 ** 24, saw: 18, width, height: (width * 9) / 16, contrast,
  };
}

/** Both melodies, begun long ago, and the clocks of all three pages. */
export function melodies(from: number, to: number): RigEvent[] {
  const events: RigEvent[] = (['ben', 'cleo'] as const).map((who) => ({
    k: 'melody-start', t: T0 - 4000, who, source: 'microphone', person: PERSONS[who], ctx: MELODY_CTX,
  }));
  for (let at = from; at <= to; at += 1000) {
    const ctx = MELODY_CTX + (T0 + at - MELODY_AT) / 1000;
    for (const who of ['ana', 'ben', 'cleo']) events.push({ k: 'clock', t: T0 + at, who, ctx });
  }
  return events;
}

/** What `ana` hears of one sender from `from` to `to`, 180 ms late, with silence where `quiet` says so. */
export function heard(who: keyof typeof PERSONS, from: number, to: number, quiet: (at: number) => boolean = () => false): ToneEvent {
  const window = new Float32Array(RATE / 100);
  const symbols: number[] = [];
  for (let at = from; at < to; at += 10) {
    const first = Math.round((T0 + at - 180 - MELODY_AT) * (RATE / 1000));
    for (let i = 0; i < window.length; i++) window[i] = quiet(at) ? 0 : melodySample(PERSONS[who], first + i, RATE);
    symbols.push(detectSymbol(window, RATE));
  }
  return { k: 'tone', t: T0 + from, viewer: 'ana', from: who, source: 'microphone', hop: 10, symbols };
}
