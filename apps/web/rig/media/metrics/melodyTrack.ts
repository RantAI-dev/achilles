/**
 * The heard symbols of one track on a regular grid, and where they agree with what the sender
 * played. The delay of a listener moves, so it is found again for every window.
 */
import { alignMelody, type Alignment, SYMBOL_MS, symbolAt } from '../signal/melody';
import type { PersonNo, ToneEvent } from '../types';
import type { Span } from './gaps';

/**
 * Lengths of the stretches in which one delay has to explain what is heard. The long one is sure of
 * itself, the short one follows a delay that moves several times a second.
 */
const WINDOWS = [1000, 400];
/** A single hop can agree by chance, so fewer than this in a row do not count as heard. */
const MIN_RUN = 3;

export type StartOf = (person: PersonNo, t: number) => number | null;

/** `symbols[i]` was heard from `base + i * hop` on; -1 where nothing was heard or logged. */
export interface ToneGrid {
  base: number;
  hop: number;
  symbols: Int8Array;
}

export function toneGrid(tones: readonly ToneEvent[]): ToneGrid | null {
  const first = tones[0];
  if (!first) return null;
  const { t: base, hop } = first;
  const end = Math.max(...tones.map((e) => e.t + e.symbols.length * e.hop));
  const symbols = new Int8Array(Math.round((end - base) / hop)).fill(-1);
  for (const event of tones) {
    const at = Math.round((event.t - base) / hop);
    event.symbols.forEach((symbol, i) => {
      if (at + i < symbols.length) symbols[at + i] = symbol;
    });
  }
  return { base, hop, symbols };
}

export const slotOf = (grid: ToneGrid, i: number, delay: number, start: number): number =>
  Math.floor((grid.base + (i + 0.5) * grid.hop - delay - start) / SYMBOL_MS);

/** Which slot of what `person` played hop `i` is, allowing half a hop of error in the delay. */
export function slotHeard(grid: ToneGrid, i: number, person: PersonNo, delay: number, startOf: StartOf): number | null {
  const heard = grid.symbols[i]!;
  if (heard < 0) return null;
  const start = startOf(person, grid.base + i * grid.hop - delay);
  if (start === null) return null;
  for (const shift of [0, -grid.hop / 2, grid.hop / 2]) {
    const slot = slotOf(grid, i, delay + shift, start);
    if (slot >= 0 && symbolAt(person, slot) === heard) return slot;
  }
  return null;
}

/** Whether hop `i` is what `person` played. */
export const agrees = (grid: ToneGrid, i: number, person: PersonNo, delay: number, startOf: StartOf): boolean =>
  slotHeard(grid, i, person, delay, startOf) !== null;

/** Aligns the part of the grid in `[from, to)` against the given persons. */
export function alignPart(
  grid: ToneGrid,
  from: number,
  to: number,
  startOf: StartOf,
  persons: (person: PersonNo) => boolean,
): Alignment | null {
  const first = Math.max(0, Math.round((from - grid.base) / grid.hop));
  const last = Math.min(grid.symbols.length, Math.round((to - grid.base) / grid.hop));
  if (last <= first) return null;
  const fit = alignMelody(grid.symbols.subarray(first, last), grid.hop, grid.base + first * grid.hop, (p) =>
    persons(p) ? startOf(p, from) : null,
  );
  if (!fit) return null;
  // What is heard now left a while ago, and the sender's clock may have stepped since.
  const byNow = startOf(fit.person, from);
  const whenSent = startOf(fit.person, from - fit.delay);
  return byNow === null || whenSent === null ? fit : { ...fit, delay: fit.delay + byNow - whenSent };
}

/** The stretches in which the listener heard what `person` played. */
export function heardSpans(grid: ToneGrid, person: PersonNo, startOf: StartOf): Span[] {
  const fits: { first: number; last: number; fit: Alignment }[] = [];
  for (const window of WINDOWS) {
    const length = window / grid.hop;
    for (let first = 0; first < grid.symbols.length; first += length / 2) {
      const from = grid.base + first * grid.hop;
      const fit = alignPart(grid, from, from + window, startOf, (p) => p === person);
      if (fit) fits.push({ first, last: first + length - 1, fit });
    }
  }
  fits.sort((a, b) => a.first - b.first);
  const spans: Span[] = [];
  let run = 0;
  for (let i = 0; i < grid.symbols.length; i++) {
    let near = fits.filter(({ first, last }) => i >= first && i <= last);
    if (near.length === 0) {
      // No window here fits, so the delay from before or after the trouble has to judge.
      const before = fits.filter(({ last }) => last < i).slice(-1);
      near = [...before, ...fits.filter(({ first }) => first > i).slice(0, 1)];
    }
    const t = grid.base + i * grid.hop;
    const heard = near.some(({ fit }) => agrees(grid, i, person, fit.delay, startOf));
    run = heard ? run + 1 : 0;
    if (run === MIN_RUN) spans.push({ from: t - (MIN_RUN - 1) * grid.hop, to: t + grid.hop });
    else if (run > MIN_RUN) spans[spans.length - 1]!.to = t + grid.hop;
  }
  return spans;
}
