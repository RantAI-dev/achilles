// Writing rule W5. The cases are those of the server crate's `positions` tests, and then what to do
// without room.
import { describe, expect, test } from 'bun:test';
import { between, placeBetween } from '../positions';
import { position as isPosition } from '../values';
import { seeded } from './random';

function many(before: string | null, after: string | null, count: number, random: () => bigint): string[] {
  const made = between(before, after, count, random);
  expect(made).not.toBe(null);
  expect(made!.length).toBe(count);
  let last = before;
  for (const position of made!) {
    expect(isPosition(position)).toBe(position);
    if (last !== null) expect(last < position).toBe(true);
    last = position;
  }
  if (after !== null && count > 0) expect(made![count - 1] < after).toBe(true);
  return made!;
}
const one = (before: string | null, after: string | null, random: () => bigint) => many(before, after, 1, random)[0];

describe('between', () => {
  test('a position lies strictly between its two', () => {
    const random = seeded(1);
    const neighbours: [string | null, string | null][] = [
      [null, null], [null, '1'], [null, '000001'], ['z', null], ['zzzzz', null], ['1', '2'], ['1', '11'],
      ['1', '1000000001'], ['0z', '1'], ['az', 'b1'], ['A', 'z'],
    ];
    for (const [before, after] of neighbours) {
      for (let i = 0; i < 20; i++) {
        for (const count of [1, 2, 61, 62, 100]) many(before, after, count, random);
      }
    }
    for (const fixed of [0n, 1n, 999n, 1000n, 2n ** 64n - 1n]) {
      one('1', '2', () => fixed);
      many(null, null, 3, () => fixed);
    }
  });

  test('a position stays within 1000 steps at an open end', () => {
    const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    const value = (position: string) => [0, 1].reduce((sum, i) => sum * 62 + (position[i] ? digits.indexOf(position[i]) : 0), 0);
    const random = seeded(2);
    for (let i = 0; i < 500; i++) {
      const after = one('V', null, random);
      expect(after.length).toBeLessThanOrEqual(2);
      expect(value(after) - value('V')).toBeGreaterThanOrEqual(1);
      expect(value(after) - value('V')).toBeLessThanOrEqual(1000);
      const before = one(null, 'V', random);
      expect(before.length).toBeLessThanOrEqual(2);
      expect(value('V') - value(before)).toBeGreaterThanOrEqual(1);
      expect(value('V') - value(before)).toBeLessThanOrEqual(1000);
    }
  });

  test('it chooses among the shortest that leave 1000 choices', () => {
    const random = seeded(3);
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const made = one('A', 'B', random);
      expect(made.length).toBeLessThanOrEqual(3);
      seen.add(made);
    }
    expect(seen.size).toBeGreaterThan(1200);
  });

  test('several new things are spread evenly in one part of the gap', () => {
    const made = many('A', 'B', 30, seeded(7));
    const shared = made[0].slice(0, 3);
    expect(made.every((p) => p.startsWith(shared) && p.length <= 4)).toBe(true);
  });

  test('repeated inserts stay short', () => {
    let random = seeded(4);
    const atEnd = [one(null, null, random)];
    for (let i = 0; i < 1000; i++) atEnd.push(one(atEnd[atEnd.length - 1], null, random));
    expect(Math.max(...atEnd.map((p) => p.length))).toBeLessThanOrEqual(12);

    /** The longest of `count` positions, each made from the one before. */
    const longest = (count: number, start: string, next: (last: string) => string) => {
      let last = start;
      let found = start.length;
      for (let i = 0; i < count; i++) {
        last = next(last);
        found = Math.max(found, last.length);
      }
      return found;
    };
    random = seeded(5);
    expect(longest(1000, one(null, null, random), (first) => one(null, first, random))).toBeLessThanOrEqual(15);
    random = seeded(6);
    let slide = one(null, null, random);
    expect(longest(500, one(slide, null, random), (next) => one(slide, next, random))).toBeLessThanOrEqual(117);
    random = seeded(7);
    slide = one(null, null, random);
    expect(longest(500, one(null, slide, random), (previous) => one(previous, slide, random))).toBeLessThanOrEqual(129);
  });

  test('two batches in one gap seldom interleave', () => {
    const random = seeded(8);
    for (const [before, after] of [['A', 'B'], ['V', null], [null, null]] as const) {
      let apart = 0;
      for (let i = 0; i < 1000; i++) {
        const left = many(before, after, 5, random);
        const right = many(before, after, 5, random);
        if (left[4] < right[0] || right[4] < left[0]) apart += 1;
      }
      expect(apart).toBeGreaterThanOrEqual(980);
    }
  });

  test('the random number picks among all 64 bits', () => {
    expect(between('A', 'B', 1, () => 0n)).toEqual(['A01']);
    expect(between('A', 'B', 1, () => 3842n)).toEqual(['Azz']);
    // 2^64 - 1 leaves 3 759 of 3 843, which a number of 53 bits would get wrong.
    expect(between('A', 'B', 1, () => 2n ** 64n - 1n)).toEqual(between('A', 'B', 1, () => (2n ** 64n - 1n) % 3843n));
    expect(between('z', null, 1, () => 0n)).toEqual(['z01']);
    expect(between(null, '1', 1, () => 0n)).toEqual(['0zz']);
    expect(between(null, null, 1, () => 0n)).toEqual(['01']);
  });

  test('equal neighbours, a full gap and what is no position give nothing', () => {
    const random = () => 500n;
    expect(between('V', 'V', 1, random)).toBe(null);
    expect(between('V', 'V', 0, random)).toBe(null);
    expect(between('W', 'V', 1, random)).toBe(null);
    const low = `${'V'.repeat(255)}1`;
    expect(between(low, `${'V'.repeat(255)}2`, 1, random)).toBe(null);
    expect(between('z'.repeat(256), null, 1, random)).toBe(null);
    expect(between(null, `${'0'.repeat(255)}1`, 1, random)).toBe(null);
    for (const wrong of ['', 'a0', '0', '-', 'a'.repeat(257)]) {
      expect(between(wrong, null, 1, random)).toBe(null);
      expect(between(null, wrong, 1, random)).toBe(null);
    }
  });

  test('a tight gap still gives what is left', () => {
    const low = `${'V'.repeat(255)}1`;
    const high = `${'V'.repeat(255)}4`;
    const random = seeded(5);
    for (let i = 0; i < 20; i++) {
      many(low, high, 1, random);
      many(low, high, 2, random);
    }
    expect(between(low, high, 3, random)).toBe(null);
    many(low, `${'V'.repeat(255)}z`, 40, random);
  });

  test('a batch of none is empty and a batch past every list is nothing', () => {
    expect(between(null, null, 0, () => 0n)).toEqual([]);
    many(null, null, 20_000, () => 1n);
    expect(between(null, null, 20_001, () => 0n)).toBe(null);
  });
});

/** The list after a placement, which must be in strict order. */
function placed(existing: string[], at: number, count: number) {
  const result = placeBetween(existing, at, count, seeded(9))!;
  const all = [...existing];
  for (const { index, pos } of result.moved) all[index] = pos;
  all.splice(at, 0, ...result.made);
  for (const pos of result.made) expect(isPosition(pos)).toBe(pos);
  return { ...result, all };
}
const strictly = (list: readonly string[]) => list.every((p, i) => i === 0 || list[i - 1] < p);

describe('making room', () => {
  test('a gap with room moves nothing', () => {
    const result = placed(['A', 'B'], 1, 3);
    expect(result.moved).toEqual([]);
    expect(strictly(result.all)).toBe(true);
    expect(placed([], 0, 2).moved).toEqual([]);
  });

  test('between two equal positions the later one gets a new one right after', () => {
    const result = placed(['A', 'V', 'V', 'x'], 2, 1);
    expect(result.moved.map((m) => m.index)).toEqual([2]);
    expect(strictly(result.all)).toBe(true);
  });

  test('a run of equal positions moves as few as make room', () => {
    const result = placed(['A', 'V', 'V', 'V', 'V', 'x'], 2, 1);
    // The earlier side has one thing, the later three.
    expect(result.moved.map((m) => m.index)).toEqual([1]);
    expect(strictly(result.all.slice(0, 4))).toBe(true);
  });

  test('a full gap of 256 characters moves a neighbour', () => {
    const low = `${'V'.repeat(255)}1`;
    const high = `${'V'.repeat(255)}2`;
    const result = placed(['A', low, high, 'x'], 2, 1);
    expect(result.moved.length).toBe(1);
    expect(strictly(result.all)).toBe(true);
  });

  test('a position that is none is moved when something goes beside it', () => {
    const result = placed(['', 'B'], 1, 1);
    expect(result.moved.map((m) => m.index)).toEqual([0]);
    expect(strictly(result.all)).toBe(true);
  });

  test('a whole list of equal positions is renewed only as far as needed', () => {
    const result = placed(Array(200).fill('V'), 100, 2);
    expect(strictly(result.all.slice(100))).toBe(true);
    expect(result.moved.every((m) => m.index >= 100)).toBe(true);
    expect(result.moved.length).toBe(100);
  });
});
