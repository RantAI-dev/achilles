import { describe, expect, test } from 'bun:test';
import { SYMBOL_MS, symbolAt } from '../../signal/melody';
import type { RigEvent } from '../../types';
import { melodiesOfOthers, picturesOfOthers, wrongMelody, wrongPictures } from '../wrongPerson';
import { audio, picture, sender, T0, tones, video } from './run';

/** Person 9 sends too, from a little after person 3 did. */
const other: RigEvent[] = [
  { k: 'melody-start', t: T0 - 900, who: 'cleo', source: 'microphone', person: 9, ctx: 1 },
  { k: 'clock', t: T0 - 900, who: 'cleo', ctx: 1 },
];
const senders = [...sender(-3000, 8000), ...other];

describe('wrong person', () => {
  const shown = (people: (number | null)[]): RigEvent[] => [
    ...senders,
    ...people.map((saw, i) => picture(i * 100, saw === null ? null : i * 100, { saw })),
  ];

  test('needs three strips of the same other person in a row, and names that person', () => {
    const seen = (...people: (number | null)[]) => wrongPictures(shown(people), video);
    expect(seen(3, 9, 9, 3, 9, 9, null, 9)).toEqual([]);
    expect(seen(3, 9, 12, 9, 3)).toEqual([]);
    expect(seen(9, 12, 12, 12)).toEqual([{ t: T0 + 100, saw: 12 }]);
    expect(seen(3, 9, 9, 9, 9, 12, 12, 12)).toEqual([{ t: T0 + 100, saw: 9 }, { t: T0 + 500, saw: 12 }]);
    expect(wrongPictures([picture(0, 0)], video)).toBeNull();
  });

  test('keeps the shorter readings apart, with their person and length', () => {
    expect(picturesOfOthers(shown([3, 9, 9, 12, null, 9, 9, 9, 9]), video)).toEqual([
      { t: T0 + 100, saw: 9, length: 2, confirmed: false },
      { t: T0 + 300, saw: 12, length: 1, confirmed: false },
      { t: T0 + 500, saw: 9, length: 4, confirmed: true },
    ]);
    for (const [ms, length, confirmed] of [[120, 0, false], [240, 4, false], [360, 6, true]] as const) {
      const found = melodiesOfOthers(sounding(ms), audio)!;
      expect(found.map((one) => [one.saw, one.length, one.confirmed])).toEqual(length ? [[9, length, confirmed]] : []);
    }
  });

  const sounding = (length: number): RigEvent[] => [
    ...senders,
    // Person 9 sounds as their own sender plays it, 180 ms late.
    tones(0, 2000, {}),
    tones(2000, 2000 + length, { who: () => 9, melodyAt: -900 }),
    tones(2000 + length, 5000, {}),
  ];
  const heard = (length: number) => wrongMelody(sounding(length), audio)!;

  test('needs five symbols of another person in a row', () => {
    expect(heard(240)).toEqual([]);
    for (const length of [360, 600, 1500]) {
      const found = heard(length);
      expect(found).toHaveLength(1);
      expect(found[0]!.saw).toBe(9);
      expect(Math.abs(found[0]!.t - (T0 + 2000))).toBeLessThanOrEqual(80);
    }
  });

  test('counts equal tones in a row once, because a held tone sounds like them', () => {
    // Five tones of person 9 of which exactly two neighbours are equal.
    const equal = (slot: number) => symbolAt(9, slot) === symbolAt(9, slot - 1);
    let first = 60;
    while ([1, 2, 3, 4].filter((i) => equal(first + i)).length !== 1 || equal(first) || equal(first + 5)) first++;
    // `tones` sounds 180 ms late.
    const at = -900 + 180 + first * SYMBOL_MS;
    const five = [...senders, tones(0, at), tones(at, at + 5 * SYMBOL_MS, { who: () => 9, melodyAt: -900 }), tones(at + 5 * SYMBOL_MS, 7000)];
    expect(melodiesOfOthers(five, audio)!.map((one) => [one.saw, one.length, one.confirmed])).toEqual([[9, 4, false]]);
  });

  test('hears no other person in silence or in the right sound', () => {
    const quiet = tones(0, 5000, { who: (at) => (at > 1000 && at < 3000 ? null : 3) });
    expect(wrongMelody([...senders, quiet], audio)).toEqual([]);
    expect(wrongMelody(senders, audio)).toEqual([]);
    expect(wrongMelody([], audio)).toBeNull();
  });
});
