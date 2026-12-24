import { describe, expect, test } from 'bun:test';
import {
  alignMelody,
  detectSymbol,
  frequencyOf,
  melodySample,
  SEQUENCE_LENGTH,
  symbolAt,
} from '../melody';
import { seeded } from './random';

const RATES = [48_000, 44_100];
const HEAD = [12, 11, 9, 3, 1, 15, 11, 11];

/** A 10 ms window from `from` on, with white noise 20 dB below the tone. */
function windowAt(person: number, from: number, rate: number, random: () => number): Float32Array {
  // RMS of the tone is 0.5 / sqrt(2); uniform noise of width a has RMS a / sqrt(3).
  const noise = (0.5 / Math.SQRT2 / 10) * Math.sqrt(3);
  return Float32Array.from(
    { length: rate / 100 },
    (_, i) => melodySample(person, from + i, rate) + (random() * 2 - 1) * noise,
  );
}

/** What a listener hears, one entry per 10 ms from `t` on, `missing` of them lost. */
function hearing(
  person: number,
  start: number,
  delay: number,
  t: number,
  count: number,
  missing = 0,
): number[] {
  const random = seeded(person * 7 + delay + 3);
  return Array.from({ length: count }, (_, i) => {
    const into = t + i * 10 + 5 - delay - start;
    const lost = random() < missing;
    return lost || into < 0 ? -1 : symbolAt(person, Math.floor(into / 60));
  });
}

describe('melody', () => {
  test('holds every three symbols once and starts each person 128 further on', () => {
    const triples = new Set<number>();
    for (let i = 0; i < SEQUENCE_LENGTH; i++) {
      triples.add(symbolAt(0, i) * 256 + symbolAt(0, i + 1) * 16 + symbolAt(0, i + 2));
    }
    expect(triples.size).toBe(4096);
    expect(symbolAt(3, 10)).toBe(symbolAt(0, 3 * 128 + 10));
    expect(symbolAt(31, 200)).toBe(symbolAt(0, (31 * 128 + 200) % 4096));
  });

  // The page and the stored runs depend on this very order.
  test('keeps its order', () => {
    const head = Array.from({ length: 8 }, (_, i) => symbolAt(0, i));
    expect(head).toEqual(HEAD);
  });

  test('uses 16 tones on a grid of 200 Hz without 1000 Hz', () => {
    const tones = Array.from({ length: 16 }, (_, i) => frequencyOf(i));
    expect(new Set(tones).size).toBe(16);
    expect([tones[0], tones[15]]).toEqual([600, 3800]);
    expect(tones.every((hz) => hz % 200 === 0 && hz !== 1000)).toBe(true);
  });

  test('finds each window at 48000 and 44100 with noise 20 dB down', () => {
    for (const rate of RATES) {
      const random = seeded(rate);
      for (let w = 0; w < 300; w++) {
        const found = detectSymbol(windowAt(4, (w * rate) / 100, rate, random), rate);
        expect(found).toBe(symbolAt(4, Math.floor(w / 6)));
      }
    }
  });

  test('across a border gives the larger part, or nothing when there is none', () => {
    for (const rate of RATES) {
      const random = seeded(9);
      for (let k = 1; k < 60; k++) {
        if (symbolAt(0, k - 1) === symbolAt(0, k)) continue;
        const border = k * rate * 0.06;
        const at = (share: number) =>
          detectSymbol(windowAt(0, Math.round(border - share * (rate / 100)), rate, random), rate);
        expect(at(0.8)).toBe(symbolAt(0, k - 1));
        expect(at(0.2)).toBe(symbolAt(0, k));
        expect(at(0.5)).toBe(-1);
      }
    }
  });

  test('hears nothing in silence, a faint tone, plain noise or the marker tone', () => {
    const random = seeded(2);
    const make = (of: (i: number) => number) => Float32Array.from({ length: 480 }, (_, i) => of(i));
    const sine = (hz: number, a: number) => make((i) => a * Math.sin((2 * Math.PI * hz * i) / 48_000));
    expect(detectSymbol(make(() => 0), 48_000)).toBe(-1);
    expect(detectSymbol(sine(600, 0.005), 48_000)).toBe(-1);
    expect(detectSymbol(sine(1000, 0.5), 48_000)).toBe(-1);
    for (let i = 0; i < 50; i++) expect(detectSymbol(make(() => random() - 0.5), 48_000)).toBe(-1);
  });

  test('hears nothing when two tones sound together', () => {
    const tone = (hz: number, i: number) => Math.sin((2 * Math.PI * hz * i) / 48_000);
    const mixed = Float32Array.from({ length: 480 }, (_, i) => 0.3 * tone(600, i) + 0.25 * tone(2000, i));
    expect(detectSymbol(mixed, 48_000)).toBe(-1);
  });

  test('has no click at a border', () => {
    for (const rate of RATES) {
      // The steepest step of the highest tone; a jump of phase or level would exceed it.
      const limit = 0.5 * 2 * Math.sin((Math.PI * 3800) / rate) + 0.001;
      let last = 0;
      let steepest = 0;
      for (let i = 0; i < rate; i++) {
        const next = melodySample(1, i, rate);
        steepest = Math.max(steepest, Math.abs(next - last));
        last = next;
      }
      expect(steepest).toBeLessThan(limit);
      expect(Math.abs(melodySample(1, Math.round(rate * 0.06), rate))).toBeLessThan(0.001);
    }
  });

  test('finds person and delay with 30% of the hops missing', () => {
    const start = 1_000_000;
    const startOf = (p: number) => (p < 6 ? start + p * 331 : undefined);
    for (const [person, delay] of [[0, -150], [2, 0], [3, 240], [5, 4800]] as const) {
      const t = start + 20_000;
      const found = alignMelody(hearing(person, startOf(person)!, delay, t, 100, 0.3), 10, t, startOf);
      expect(found?.person).toBe(person);
      expect(Math.abs(found!.delay - delay)).toBeLessThanOrEqual(10);
    }
  });

  test('never takes another person for the one it knows', () => {
    const t = 60_000;
    for (let other = 1; other < 32; other++) {
      const heard = hearing(other, 0, 300, t, 100, 0.3);
      expect(alignMelody(heard, 10, t, (p) => (p === 0 ? 0 : undefined))).toBeNull();
    }
  });

  test('gives nothing for too little, for noise and for two equal places', () => {
    const t = 30_000;
    const one = (p: number) => (p === 0 ? 0 : undefined);
    expect(alignMelody(hearing(0, 0, 100, t, 17), 10, t, one)).toBeNull();
    expect(alignMelody(new Array(100).fill(-1), 10, t, one)).toBeNull();
    const random = seeded(3);
    const noise = Array.from({ length: 100 }, () => Math.floor(random() * 16));
    expect(alignMelody(noise, 10, t, one)).toBeNull();
    // Person 1 starting 128 symbols early sounds the same as person 0.
    const both = (p: number) => (p === 0 ? 0 : p === 1 ? 7680 : undefined);
    expect(alignMelody(hearing(0, 0, 100, t, 100), 10, t, both)).toBeNull();
  });
});
