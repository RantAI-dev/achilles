import { describe, expect, test } from 'bun:test';
import { PERSON_COUNT } from '../melody';
import { numberOf, personBehind } from '../people';
import { pulseSample } from '../pulse';

describe('numbers of people', () => {
  test('tell a shared screen from the camera and stay in the range of strip and melody', () => {
    const numbers = Array.from({ length: 16 }, (_, person) => [numberOf(person, 'microphone'), numberOf(person, 'screen_share_audio')]);
    expect(new Set(numbers.flat()).size).toBe(PERSON_COUNT);
    expect(Math.max(...numbers.flat())).toBeLessThan(PERSON_COUNT);
    expect(numberOf(5, 'camera')).toBe(numberOf(5, 'microphone'));
    expect(personBehind(numberOf(5, 'screen_share'))).toBe(5);
    expect(() => numberOf(16, 'camera')).toThrow();
  });
});

describe('the pulse of the marker case', () => {
  const power = (from: number, hz: number) => {
    let [re, im] = [0, 0];
    for (let i = 0; i < 4800; i++) {
      const sample = pulseSample(from + i, 48_000);
      re += sample * Math.cos((2 * Math.PI * hz * i) / 48_000);
      im += sample * Math.sin((2 * Math.PI * hz * i) / 48_000);
    }
    return Math.hypot(re, im) / 2400;
  };
  test('is 1000 Hz for half a second and nothing for the other half', () => {
    for (const second of [0, 3]) {
      expect(power(second * 48_000 + 9600, 1000)).toBeGreaterThan(0.45);
      expect(power(second * 48_000 + 9600, 1200)).toBeLessThan(0.01);
      expect(power(second * 48_000 + 24_000 + 9600, 1000)).toBe(0);
    }
  });
});
