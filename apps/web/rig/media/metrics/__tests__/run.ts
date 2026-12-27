/** A made-up run of one sender (person 3) and one viewer, with faults where a test asks for them. */
import { detectSymbol, melodySample } from '../../signal/melody';
import { STAMP_PERIOD } from '../../signal/strip';
import type { PictureEvent, RigEvent, StepMark, ToneEvent } from '../../types';
import type { Watched } from '../watch';

export const T0 = 1_784_000_000_000;
export const video: Watched = { viewer: 'bob', from: 'ann', source: 'camera' };
export const audio: Watched = { ...video, source: 'microphone' };
export const step = (start: number, end: number): StepMark => ({
  step: 'clean',
  start: T0 + start,
  end: T0 + end,
});

const PERSON = 3;
const RATE = 48_000;
/** Symbol 0 left the sender at this time. */
const MELODY_AT = T0 - 2000;
const MELODY_CTX = 5;
/** Long enough ago that every step is past the first 3 s. */
const STARTED_AT = T0 - 4000;

export function picture(at: number, painted: number | null, more: Partial<PictureEvent> = {}): PictureEvent {
  return {
    k: 'picture',
    t: T0 + at,
    ...video,
    stamp: painted === null ? null : (T0 + painted) % STAMP_PERIOD,
    saw: painted === null ? null : PERSON,
    width: 640,
    height: 360,
    ...more,
  };
}

/** A picture every 50 ms in `[from, to)`, each painted `delay` ms before it is shown. */
export function pictures(from: number, to: number, delay = 80, more: Partial<PictureEvent> = {}): PictureEvent[] {
  const out: PictureEvent[] = [];
  for (let at = from; at < to; at += 50) out.push(picture(at, at - delay, more));
  return out;
}

/** The melody of the sender and the clocks of both pages, `from` to `to`. */
export function sender(from: number, to: number): RigEvent[] {
  const events: RigEvent[] = [
    { k: 'melody-start', t: STARTED_AT, who: 'ann', source: 'microphone', person: PERSON, ctx: MELODY_CTX },
  ];
  for (let at = from; at <= to; at += 1000) {
    const ctx = MELODY_CTX + (T0 + at - MELODY_AT) / 1000;
    events.push({ k: 'clock', t: T0 + at, who: 'ann', ctx });
    events.push({ k: 'clock', t: T0 + at, who: 'bob', ctx: ctx + 100 });
  }
  return events;
}

interface Hearing {
  delay?: number | ((at: number) => number);
  /** Whose melody sounds at a time, or null for silence. */
  who?: (at: number) => number | null;
  melodyAt?: number;
}

/** Tones heard in `[from, to)`, found in real samples by the detector the page uses. */
export function tones(from: number, to: number, hearing: Hearing = {}): ToneEvent {
  const { delay = 180, who = () => PERSON, melodyAt = -2000 } = hearing;
  const window = new Float32Array(RATE / 100);
  const symbols: number[] = [];
  for (let at = from; at < to; at += 10) {
    const person = who(at);
    const late = typeof delay === 'number' ? delay : delay(at);
    const first = Math.round((at - late - melodyAt) * (RATE / 1000));
    for (let i = 0; i < window.length; i++) {
      window[i] = person === null ? 0 : melodySample(person, first + i, RATE);
    }
    symbols.push(detectSymbol(window, RATE));
  }
  return { k: 'tone', t: T0 + from, ...audio, hop: 10, symbols };
}
