import { describe, expect, test } from 'bun:test';
import { symbolAt } from '../../signal/melody.ts';
import type { RigEvent } from '../../types.ts';
import { expected } from '../cast.ts';
import { arrives, keepsNumbers, leaks, mixedUp, onceEach } from '../checks.ts';
import { upTo } from '../log.ts';
import type { Seen } from '../types.ts';
import { picture, state } from './made.ts';

/** Later than the 24 bits of a strip can say, as the real clock is. */
const DAY = 1_798_099_000_000;
const START = DAY + 10_000;
const DELAY = 90;
/** The melody of a number, heard from `from` on by ben in the track of ana. */
function melody(number: number, from: number, ms: number): RigEvent[] {
  const symbols = Array.from({ length: ms / 10 }, (_, i) => symbolAt(number, Math.floor((from + i * 10 + 5 - DELAY - START) / 60)));
  return [
    { k: 'melody-start', t: START, who: 'ana', source: 'microphone', person: number, ctx: START / 1000 },
    { k: 'clock', t: START, who: 'ana', ctx: START / 1000 },
    { k: 'tone', t: from, viewer: 'ben', from: 'ana', source: 'microphone', hop: 10, symbols },
  ];
}
const seen = (events: RigEvent[], end = DAY + 20_000): Seen => ({ events, start: end - 100, end, by: end + 5000 });
const camera = expected('ben', 'ana', ['camera']);
const sound = expected('ben', 'ana', ['microphone']);
const pictures = (saw: number, ...times: number[]) => times.map((t) => picture(DAY + t, saw));

describe('a track arrives', () => {
  test('with three pictures of the right number that were painted after the step', () => {
    const wrong = (events: RigEvent[]) => arrives(camera)(seen(events)).length;
    expect(wrong(pictures(1, 20_100, 20_200, 20_300))).toBe(0);
    expect(wrong(pictures(1, 20_100, 20_200))).toBe(1);
    expect(wrong(pictures(2, 20_100, 20_200, 20_300))).toBe(1);
    // Shown after the step, but painted before it.
    expect(wrong(pictures(1, 20_010, 20_200, 20_300))).toBe(1);
  });

  test('with 300 ms of the right melody after the step', () => {
    const wrong = (events: RigEvent[]) => arrives(sound)(seen(events)).length;
    expect(wrong(melody(1, DAY + 20_000, 1000))).toBe(0);
    expect(wrong(melody(2, DAY + 20_000, 1000))).toBe(1);
    expect(wrong(melody(1, DAY + 19_200, 1000))).toBe(1);
  });
});

test('what was painted or still heard long after the step leaks, what was on its way does not', () => {
  const wrong = (events: RigEvent[]) => leaks([...camera, ...sound])(seen(events)).length;
  expect(wrong([...pictures(1, 20_040), ...melody(1, DAY + 19_300, 1000)])).toBe(0);
  expect(wrong(pictures(1, 20_051))).toBe(1);
  expect(wrong(melody(1, DAY + 20_000, 1000))).toBe(1);
});

test('a track that came twice, or never, is told', () => {
  const came = (t: number) => state(DAY + t, 'ben', 'trackSubscribed', { from: 'ana', source: 'camera' });
  const wrong = (...events: RigEvent[]) => onceEach(camera)(seen(events));
  expect(wrong(came(20_000))).toEqual([]);
  expect(wrong(came(20_000), came(20_001))).toEqual(["ana's camera at ben came 2 times"]);
  expect(wrong(came(19_000))).toEqual(["ana's camera at ben came 0 times"]);
});

test('an answer with a codec number that was not offered is told', () => {
  const session = (answered: string[]) => seen([state(1, 'ana', 'session', { sections: [{ mid: '0', offered: ['opus:109'], answered }] })]);
  expect(keepsNumbers('ana')(session(['opus:109']))).toEqual([]);
  expect(keepsNumbers('ana')(session(['opus:111']))).toEqual(['ana, section 0: opus:111 was not offered']);
  expect(keepsNumbers('ana')(session([]))).toHaveLength(1);
});

test('a second of sound that reaches past the deadline is cut there', () => {
  const tone: RigEvent = { k: 'tone', t: 100, viewer: 'ben', from: 'ana', source: 'microphone', hop: 10, symbols: [1, 2, 3, 4] };
  expect(upTo([tone], 120)).toEqual([{ ...tone, symbols: [1, 2] }]);
  expect(upTo([tone], 140)).toEqual([tone]);
  expect(upTo([tone, picture(121, 1)], 105)).toEqual([]);
});

describe('a track that carries somebody else', () => {
  const wrong = (events: RigEvent[]) => mixedUp([...camera, ...sound])(seen(events));
  const good = [...pictures(1, 20_100, 20_200, 20_300), ...melody(1, DAY + 20_000, 1000)];

  test('is told once three pictures in a row do', () => {
    expect(wrong(good)).toEqual([]);
    expect(wrong([...good, ...pictures(9, 20_400, 20_500, 20_600)])).toEqual(["ana's camera at ben carried 9 instead of 1"]);
  });

  test('can not be told from one that never came, or came from nobody knows whom, and both are said', () => {
    expect(wrong([])).toEqual(["ana's camera at ben carried nothing", "ana's microphone at ben carried nothing"]);
    expect(wrong([...good.filter((e) => e.k !== 'tone'), picture(DAY + 20_400, null)])).toEqual(["ana's microphone at ben carried nothing"]);
    expect(wrong(good.filter((e) => e.k !== 'melody-start'))[0]!).toContain('ana never began a melody');
  });
});
