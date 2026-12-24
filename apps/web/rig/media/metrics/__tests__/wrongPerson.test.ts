import { describe, expect, test } from 'bun:test';
import type { RigEvent } from '../../types';
import { wrongMelody, wrongPictures } from '../wrongPerson';
import { audio, picture, sender, T0, tones, video } from './run';

/** Person 9 sends too, from a little after person 3 did. */
const other: RigEvent[] = [
  { k: 'melody-start', t: T0 - 900, who: 'cleo', source: 'microphone', person: 9, ctx: 1 },
  { k: 'clock', t: T0 - 900, who: 'cleo', ctx: 1 },
];
const senders = [...sender(-3000, 8000), ...other];

describe('wrong person', () => {
  test('needs three strips of another person in a row', () => {
    const seen = (...people: (number | null)[]) =>
      wrongPictures(
        [...senders, ...people.map((saw, i) => picture(i * 100, saw === null ? null : i * 100, { saw }))],
        video,
      );
    expect(seen(3, 9, 9, 3, 9, 9, null, 9)).toEqual([]);
    expect(seen(3, 9, 12, 9, 3)).toEqual([{ t: T0 + 100, saw: 9 }]);
    expect(wrongPictures([picture(0, 0)], video)).toBeNull();
  });

  const heard = (length: number) =>
    wrongMelody(
      [
        ...senders,
        // Person 9 sounds as their own sender plays it, 180 ms late.
        tones(0, 2000, {}),
        tones(2000, 2000 + length, { who: () => 9, melodyAt: -900 }),
        tones(2000 + length, 5000, {}),
      ],
      audio,
    )!;

  test('needs five symbols of another person in a row', () => {
    expect(heard(240)).toEqual([]);
    for (const length of [360, 600, 1500]) {
      const found = heard(length);
      expect(found).toHaveLength(1);
      expect(found[0]!.saw).toBe(9);
      expect(Math.abs(found[0]!.t - (T0 + 2000))).toBeLessThanOrEqual(80);
    }
  });

  test('hears no other person in silence or in the right sound', () => {
    const quiet = tones(0, 5000, { who: (at) => (at > 1000 && at < 3000 ? null : 3) });
    expect(wrongMelody([...senders, quiet], audio)).toEqual([]);
    expect(wrongMelody(senders, audio)).toEqual([]);
    expect(wrongMelody([], audio)).toBeNull();
  });
});
