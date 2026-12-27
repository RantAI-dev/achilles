import { describe, expect, test } from 'bun:test';
import { melodySample } from '../../signal/melody';
import { findTone, hasMagenta, type Picture } from '../find';

const RATE = 16_000;

/** Grey, with one square of `rgb` of `size` pixels at `x`, `y`, all even. */
function square(size: number, x: number, y: number, rgb = [255, 0, 255], matrix = 601): Picture {
  const [r, g, b] = rgb.map((c) => c / 255) as [number, number, number];
  const [kr, kb] = matrix === 601 ? [0.299, 0.114] : [0.2126, 0.0722];
  const luma = kr * r + (1 - kr - kb) * g + kb * b;
  const cb = Math.round(128 + (224 * (b - luma)) / (2 * (1 - kb)));
  const cr = Math.round(128 + (224 * (r - luma)) / (2 * (1 - kr)));
  const width = 320;
  const height = 180;
  const u = new Uint8Array((width / 2) * (height / 2)).fill(128);
  const v = u.slice();
  for (let row = y / 2; row < (y + size) / 2; row++) {
    u.fill(cb, row * (width / 2) + x / 2, row * (width / 2) + (x + size) / 2);
    v.fill(cr, row * (width / 2) + x / 2, row * (width / 2) + (x + size) / 2);
  }
  return { width, height, u, v };
}

/** In how many of the 64 ways a square can lie on the grid it is found. */
function found(size: number): number {
  let count = 0;
  for (let y = 0; y < 16; y += 2) for (let x = 0; x < 16; x += 2) if (hasMagenta(square(size, 64 + x, 64 + y))) count++;
  return count;
}

describe('magenta', () => {
  test('a square of 18 pixels is found wherever it lies, one of 12 nowhere', () => {
    expect([found(12), found(14), found(16), found(18), found(20)]).toEqual([0, 16, 44, 64, 64]);
    expect(hasMagenta(square(90, 230, 90))).toBe(true);
  });

  test('both matrices of the codecs, also mixed up once, and no weaker or other colour', () => {
    expect(hasMagenta(square(32, 64, 64, [255, 0, 255], 709))).toBe(true);
    // Encoded with one matrix, shown with the other and encoded again.
    expect(hasMagenta(square(32, 64, 64, [235, 0, 245]))).toBe(true);
    expect(hasMagenta(square(32, 64, 64, [255, 39, 255], 709))).toBe(true);
    for (const rgb of [[230, 25, 230], [128, 0, 128], [255, 0, 0], [0, 0, 255], [255, 105, 180], [255, 255, 255]]) {
      expect(hasMagenta(square(32, 64, 64, rgb))).toBe(false);
      expect(hasMagenta(square(32, 64, 64, rgb, 709))).toBe(false);
    }
  });
});

const SECONDS = 3;
/** Three other voices, each a third of full level. */
const voices = Float32Array.from({ length: SECONDS * RATE }, (_, i) =>
  [1, 2, 3].reduce((sum, person) => sum + melodySample(person, i + person * 977, RATE) / 3, 0));
const level = Math.sqrt(voices.reduce((sum, x) => sum + x * x, 0) / voices.length);

/** 1000 Hz on for the first half of each second, `under` dB below the voices while it is on. */
const pulsed = (under: number): Float32Array =>
  voices.map((x, i) => x + (i % RATE < RATE / 2 ? level * 10 ** (-under / 20) * Math.SQRT2 * Math.sin((2 * Math.PI * 1000 * i) / RATE) : 0));

const burst = (amplitude: number, seconds: number, over?: Float32Array): Float32Array =>
  Float32Array.from({ length: 2 * RATE }, (_, i) =>
    (over?.[i] ?? 0) + (i >= RATE && i < RATE * (1 + seconds) ? amplitude * Math.sin((2 * Math.PI * 1000 * i) / RATE) : 0));

/** Seconds, to the tenth, at which the tone was heard. */
const heard = (samples: Float32Array): number[] => [...new Set(findTone(samples, RATE).map((at) => Math.floor((10 * at) / RATE) / 10))];
const inEveryPulse = (samples: Float32Array): boolean => [0, 1, 2].every((s) => heard(samples).some((t) => t >= s && t < s + 0.5));

describe('the tone', () => {
  test('the melody of the others alone is not it', () => {
    expect(findTone(voices, RATE)).toEqual([]);
  });

  // These samples met no codec. What is found of a signal that did is weaker: see `limits.ts`.
  test('pulsed and uncoded, each of the three pulses is found down to 36 dB under, none at 42 dB', () => {
    expect(inEveryPulse(pulsed(30))).toBe(true);
    expect(inEveryPulse(pulsed(36))).toBe(true);
    expect(findTone(pulsed(42), RATE)).toEqual([]);
  });

  test('one burst of 40 ms at full level, alone and over the voices', () => {
    expect(heard(burst(0.5, 0.04))).toEqual([1]);
    expect(heard(burst(0.5, 0.04, voices))).toEqual([1]);
    // The quietest burst that is found, as a share of full scale.
    expect(heard(burst(0.045, 0.04))).toEqual([1]);
    expect(findTone(burst(0.04, 0.04), RATE)).toEqual([]);
  });
});
