import { describe, expect, test } from 'bun:test';
import { symbolAt } from '../../signal/melody';
import type { RigEvent, ToneEvent } from '../../types';
import { soundGone } from '../sound';
import { audio, sender, step, T0 } from './run';

const PERSON = 3;
/** The slot that is heard at T0 when nothing is wrong: `sender` begins at -2000, and 180 ms are the way. */
const AT_ZERO = Math.floor((2000 - 180) / 60);

/** A piece of what is heard: slot by slot how long it sounds; a null slot is silence. */
type Piece = readonly [slot: number | null, ms: number];

/** The melody from second 0 on, right up to `slot`, then the pieces, then right again until 9 s. */
function heard(pieces: readonly Piece[], before = 40): ToneEvent {
  const symbols: number[] = [];
  const add = (slot: number | null, ms: number) => {
    for (let i = 0; i < ms / 10; i++) symbols.push(slot === null ? -1 : symbolAt(PERSON, slot));
  };
  for (let slot = AT_ZERO; slot < AT_ZERO + before; slot++) add(slot, 60);
  for (const [slot, ms] of pieces) add(slot === null ? null : AT_ZERO + before + slot, ms);
  const last = pieces.filter(([slot]) => slot !== null).pop()?.[0] ?? -1;
  for (let slot = AT_ZERO + before + last + 1; symbols.length < 900; slot++) add(slot, 60);
  return { k: 'tone', t: T0, ...audio, hop: 10, symbols };
}
const measured = (event: ToneEvent) => soundGone([...sender(-2000, 9000), event] as RigEvent[], audio, step(0, 8000))!;
const inOrder = (count: number, ms: number, from = 0): Piece[] => Array.from({ length: count }, (_, i) => [from + i, ms]);

describe('stretched sound', () => {
  test('is heard, and says how far its tones were from their length', () => {
    const slow = measured(heard(inOrder(20, 80)));
    expect([slow.goneMs, slow.longestGapMs]).toEqual([0, 0]);
    // A window at each end still fits one delay, so not every one of the 20 lies in a gap.
    expect(slow.stretchedMs).toBeGreaterThan(200);
    expect(slow.stretchedMs).toBeLessThanOrEqual(400);
    const fast = measured(heard(inOrder(20, 40)));
    expect(fast.goneMs).toBe(0);
    expect(fast.stretchedMs).toBeGreaterThan(200);
  });

  test('is nothing where the melody is as it was sent', () => {
    expect(measured(heard([]))).toMatchObject({ goneMs: 0, stretchedMs: 0 });
  });

  test('ends at 90 ms: what a tone lasts beyond that was held and is gone', () => {
    // Its first and its last 60 ms are heard anyway, by the delays before and after it.
    const { goneMs } = measured(heard([[0, 60], [1, 300], [2, 60]]));
    expect(goneMs).toBeGreaterThanOrEqual(160);
    expect(goneMs).toBeLessThanOrEqual(180);
  });

  test('does not cover the tones that are missing', () => {
    const { goneMs: whole } = measured(heard(inOrder(28, 90)));
    expect(whole).toBe(0);
    for (const missing of [4, 6]) {
      // The same length of sound around the hole, without a single hop of silence.
      const { goneMs } = measured(heard([...inOrder(14, 90), ...inOrder(14, 90, 14 + missing)]));
      expect(goneMs).toBeGreaterThanOrEqual(missing * 60);
      expect(goneMs).toBeLessThan(missing * 60 + 2 * 90);
    }
  });

  test('leaves gone what lies between two holes', () => {
    // Three tones in ten are missing, again and again, and the others fill their time.
    const { goneMs } = measured(heard(inOrder(40, 90).filter(([slot]) => slot! % 10 < 7)));
    expect(goneMs).toBeGreaterThan(900);
  });

  test('does not count one or two tones that happen to be the next', () => {
    const strange: Piece[] = Array.from({ length: 30 }, (_, i) => [500 + 7 * i, 60]);
    const alone = measured(heard([...strange, [40, 60]]));
    const two = measured(heard([[0, 80], [1, 80], ...strange, [40, 60]]));
    expect(alone.goneMs).toBeGreaterThan(1300);
    expect(two.goneMs).toBeGreaterThan(1300);
    expect([alone.stretchedMs, two.stretchedMs]).toEqual([0, 0]);
  });

  test('goes on behind a tone that silence cut in two, and the silence is gone', () => {
    // Too few tones on either side to count without the one that joins them.
    const { goneMs } = measured(heard([[0, 90], [1, 50], [null, 300], [1, 40], [2, 90]]));
    expect(goneMs).toBeGreaterThanOrEqual(290);
    expect(goneMs).toBeLessThanOrEqual(310);
  });

  test('needs no number of tones when it joins the melody on both sides', () => {
    const { goneMs } = measured(heard([[0, 60], [null, 200], [1, 80], [null, 200], [2, 60]]));
    expect(goneMs).toBe(400);
  });
});
