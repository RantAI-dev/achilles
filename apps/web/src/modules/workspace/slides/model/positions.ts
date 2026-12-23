// Writing rule W5. A position is the fraction `0.d1d2d3...` in base 62, whose digits are in byte
// order, so the order of the strings is the order of the numbers as long as none ends in `0`. This
// is the arithmetic of the server crate's `positions`, digit for digit.
import { position as isPosition } from './values';

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = 62;
const MAX_LENGTH = 256;
const CHOICES = 1_000;
const OPEN_STEPS = 1_000;
const MAX_COUNT = 20_000;
/** Counting stops here: far more choices than are ever asked for. */
const CAP = 2 ** 40;

/**
 * `count` positions, in order, between `before` and `after`; an end that is `null` is open. `null`
 * when no position of 256 characters is left between the two (equal neighbours have none), when a
 * neighbour is no position, and when `count` is more than any list holds. `random` gives 64 bits.
 */
export function between(before: string | null, after: string | null, count: number, random: () => bigint): string[] | null {
  // No new thing is an empty list, whatever the neighbours are.
  if (count === 0) return [];
  const valid = (end: string | null) => end === null || isPosition(end) !== null;
  if (count > MAX_COUNT || !valid(before) || !valid(after) || (before !== null && after !== null && before >= after)) return null;
  // One new thing takes a slot. Several share the part of the gap after one slot, at as many more
  // digits as it takes to tell them apart.
  let extra = 0;
  if (count > 1) {
    extra = 1;
    for (let rest = count + 1; rest >= BASE; rest = Math.floor(rest / BASE)) extra += 1;
  }
  const open = (before === null) !== (after === null);
  const bits = BigInt.asUintN(64, random());
  // All 64 bits count, so the remainder is taken before the number is made small.
  const among = (choices: number) => 1 + Number(bits % BigInt(choices));
  for (let length = 1; length <= MAX_LENGTH - extra; length++) {
    const gap = gapOf(before, after, length, count > 1);
    if (gap.choices < CHOICES) continue;
    const step = among(open ? Math.min(gap.choices, OPEN_STEPS) : gap.choices);
    const slot = before === null && after !== null ? take(gap.top, step) : add(gap.low, step);
    if (count === 1) return [written(slot)];
    const width = BASE ** extra;
    return Array.from({ length: count }, (_, i) =>
      written([...slot, ...add(new Array<number>(extra).fill(0), Math.floor(((i + 1) * width) / (count + 1)))]),
    );
  }
  // A tight gap: everything that is left of it, at the longest length.
  const gap = gapOf(before, after, MAX_LENGTH, false);
  if (gap.choices < count) return null;
  if (count === 1) return [written(add(gap.low, among(gap.choices)))];
  const width = Math.floor((gap.choices + 1) / (count + 1));
  return Array.from({ length: count }, (_, i) => written(add(gap.low, (i + 1) * width)));
}

/**
 * The gap between two ends, counted in steps of `length` digits. A number here is its whole part (0,
 * or 1 for the open top) followed by `length` digits. With `slots`, `top` is rounded down, so that
 * the whole part after each choice still lies below the upper end.
 */
function gapOf(before: string | null, after: string | null, length: number, slots: boolean) {
  const digits = (end: string): number[] => {
    const number = new Array<number>(length + 1).fill(0);
    for (let i = 0; i < Math.min(end.length, length); i++) number[i + 1] = DIGITS.indexOf(end[i]);
    return number;
  };
  const low = before === null ? new Array<number>(length + 1).fill(0) : digits(before);
  let top: number[];
  if (after === null) {
    top = new Array<number>(length + 1).fill(0);
    top[0] = 1;
  } else {
    top = digits(after);
    if (!slots && after.length > length) top = add(top, 1);
  }
  let apart = 0;
  for (let i = 0; i <= length; i++) apart = Math.min(apart * BASE + top[i] - low[i], CAP);
  return { low, top, choices: Math.max(apart - 1, 0) };
}

/** `number` plus `steps` of its last digit. */
function add(number: readonly number[], steps: number): number[] {
  const out = [...number];
  let carry = steps;
  for (let i = out.length - 1; i >= 0 && carry > 0; i--) {
    const sum = out[i] + (carry % BASE);
    out[i] = sum % BASE;
    carry = Math.floor(carry / BASE) + Math.floor(sum / BASE);
  }
  return out;
}

/** `number` minus `steps` of its last digit; `number` is larger. */
function take(number: readonly number[], steps: number): number[] {
  const out = [...number];
  let borrow = steps;
  for (let i = out.length - 1; i >= 0 && borrow > 0; i--) {
    const part = borrow % BASE;
    const short = out[i] < part;
    out[i] += (short ? BASE : 0) - part;
    borrow = Math.floor(borrow / BASE) + (short ? 1 : 0);
  }
  return out;
}

/** The position of a number below 1: its digits without the whole part and the zeros at the end. */
function written(number: readonly number[]): string {
  let end = number.length;
  while (end > 1 && number[end - 1] === 0) end -= 1;
  let out = '';
  for (let i = 1; i < end; i++) out += DIGITS[number[i]];
  return out;
}

export interface Placement {
  /** The positions of the new things, in order. */
  made: string[];
  /** The things that had to move to make room, by their place in the list, with their new position. */
  moved: { index: number; pos: string }[];
}

/**
 * Room for `count` things before the thing at `at` of a list in drawing order. Where the two
 * neighbours leave none, as few neighbours as possible get new positions too, the later ones first.
 * `null` only when `count` is more than a list holds.
 */
export function placeBetween(existing: readonly string[], at: number, count: number, random: () => bigint): Placement | null {
  for (let moving = 0; moving <= existing.length && count + moving <= MAX_COUNT; moving++) {
    for (let earlier = 0; earlier <= Math.min(moving, at); earlier++) {
      const later = moving - earlier;
      if (later > existing.length - at) continue;
      const from = at - earlier;
      const to = at + later;
      const made = between(from > 0 ? existing[from - 1] : null, to < existing.length ? existing[to] : null, count + moving, random);
      if (!made) continue;
      return {
        made: made.slice(earlier, earlier + count),
        moved: [
          ...made.slice(0, earlier).map((pos, i) => ({ index: from + i, pos })),
          ...made.slice(earlier + count).map((pos, i) => ({ index: at + i, pos })),
        ],
      };
    }
  }
  return null;
}
