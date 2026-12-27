/** A track that carries another person than it says. */
import { SYMBOL_MS, symbolAt } from '../signal/melody';
import type { PersonNo, RigEvent } from '../types';
import { melodyStartOf } from './clock';
import type { Span } from './gaps';
import { agrees, alignPart, heardSpans, slotOf, type StartOf, type ToneGrid, toneGrid } from './melodyTrack';
import { personOf, picturesOf, tonesOf, type Watched } from './watch';

/**
 * One bad reading of the strip in 256 passes its check sum, so one picture proves nothing. Three bad
 * ones in a row that also name the same person come by chance once in 256^3 * 32^2, or 17 billion.
 */
const PICTURES = 3;
const SYMBOLS = 5;
/** Two symbols fit many places in the melodies, so nothing shorter than three names a person. */
const MIN_SYMBOLS = 3;
/** The right sound for two symbols on end can not be chance, so it ends a stretch in doubt. */
const ANCHOR_MS = 120;
const PART = 600;
const PART_STEP = 300;

export interface Intrusion {
  t: number;
  /** The person that was seen or heard instead. */
  saw: PersonNo;
}

/** Pictures or symbols of one other person, from `t` on. */
export interface Reading extends Intrusion {
  /** How many in a row. */
  length: number;
  /** Enough of them that it can not be chance. */
  confirmed: boolean;
}

const confirmedOf = (readings: readonly Reading[] | null): Intrusion[] | null =>
  readings && readings.flatMap(({ t, saw, confirmed }) => (confirmed ? [{ t, saw }] : []));

/** Null when the sender never started a melody, so its person number is not known. */
export const wrongPictures = (events: readonly RigEvent[], watch: Watched): Intrusion[] | null =>
  confirmedOf(picturesOfOthers(events, watch));

export const wrongMelody = (events: readonly RigEvent[], watch: Watched): Intrusion[] | null =>
  confirmedOf(melodiesOfOthers(events, watch));

export function picturesOfOthers(events: readonly RigEvent[], watch: Watched): Reading[] | null {
  const person = personOf(events, watch);
  if (person === undefined) return null;
  const found: Reading[] = [];
  let going = false;
  for (const { t, saw } of picturesOf(events, watch)) {
    const last = found.at(-1);
    if (saw === null || saw === person) {
      going = false;
    } else if (going && last?.saw === saw) {
      last.confirmed = ++last.length >= PICTURES;
    } else {
      found.push({ t, saw, length: 1, confirmed: false });
      going = true;
    }
  }
  return found;
}

/** The first run of `SYMBOLS` symbols of one person in a row, or else the longest one. */
function inARow(
  grid: ToneGrid,
  stretch: Span,
  person: PersonNo,
  delay: number,
  startOf: StartOf,
): { t: number; length: number } | null {
  const hits = new Map<number, { count: number; t: number }>();
  const first = Math.max(0, Math.round((stretch.from - grid.base) / grid.hop));
  const end = Math.min(grid.symbols.length, Math.round((stretch.to - grid.base) / grid.hop));
  for (let i = first; i < end; i++) {
    const t = grid.base + i * grid.hop;
    const start = startOf(person, t - delay);
    if (start === null || !agrees(grid, i, person, delay, startOf)) continue;
    const slot = slotOf(grid, i, delay, start);
    const entry = hits.get(slot) ?? { count: 0, t };
    entry.count++;
    hits.set(slot, entry);
  }
  // Half of a symbol's hops, so that a neighbour's edge does not count as a symbol.
  const enough = SYMBOL_MS / grid.hop / 2;
  let previous = Number.NaN;
  const runs: { t: number; length: number }[] = [];
  for (const [slot, { count, t }] of [...hits].sort((a, b) => a[0] - b[0])) {
    if (count < enough) continue;
    if (slot !== previous + 1) runs.push({ t, length: 1 });
    // Equal tones in a row count as one: a tone that the browser held to fill a hole sounds just like them.
    else if (symbolAt(person, slot) !== symbolAt(person, previous)) runs[runs.length - 1]!.length++;
    previous = slot;
  }
  const longest = runs.reduce<(typeof runs)[0] | null>((most, run) => (run.length > (most?.length ?? 0) ? run : most), null);
  return runs.find(({ length }) => length >= SYMBOLS) ?? longest;
}

export function melodiesOfOthers(events: readonly RigEvent[], watch: Watched): Reading[] | null {
  const person = personOf(events, watch);
  if (person === undefined) return null;
  const grid = toneGrid(tonesOf(events, watch));
  if (!grid) return [];
  const startOf = melodyStartOf(events);
  const anchors = heardSpans(grid, person, startOf).filter((s) => s.to - s.from >= ANCHOR_MS);
  const gridEnd = grid.base + grid.symbols.length * grid.hop;
  const doubts = [...anchors, { from: gridEnd, to: gridEnd }].map((anchor, i) => ({
    from: i === 0 ? grid.base : anchors[i - 1]!.to,
    to: anchor.from,
  }));
  const found: Reading[] = [];
  for (const stretch of doubts) {
    // The edges of its neighbours can make a stretch look like one symbol more than fits into it.
    const fits = Math.floor((stretch.to - stretch.from + grid.hop) / SYMBOL_MS);
    if (fits < MIN_SYMBOLS) continue;
    let best: Reading | null = null;
    for (let from = stretch.from; from < stretch.to; from += PART_STEP) {
      const to = Math.min(from + PART, stretch.to);
      const fit = alignPart(grid, from, to, startOf, (p) => p !== person);
      const run = fit && inARow(grid, stretch, fit.person, fit.delay, startOf);
      if (!run) continue;
      const length = Math.min(run.length, fits);
      if (length > (best?.length ?? 0)) best = { t: run.t, saw: fit.person, length, confirmed: length >= SYMBOLS };
      if (best?.confirmed) break;
    }
    if (best && best.length >= MIN_SYMBOLS) found.push(best);
  }
  return found;
}
