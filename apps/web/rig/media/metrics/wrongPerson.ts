/** A track that carries another person than it says. */
import type { PersonNo, RigEvent } from '../types';
import { melodyStartOf } from './clock';
import type { Span } from './gaps';
import { agrees, alignPart, heardSpans, slotOf, type StartOf, type ToneGrid, toneGrid } from './melodyTrack';
import { personOf, picturesOf, tonesOf, type Watched } from './watch';

/** One bad reading of the strip in 256 passes its check sum, so one picture proves nothing. */
const PICTURES = 3;
const SYMBOLS = 5;
const SYMBOL_HOPS_MS = 60;
/** The right sound for two symbols on end can not be chance, so it ends a stretch in doubt. */
const ANCHOR_MS = 120;
const PART = 600;
const PART_STEP = 300;

export interface Intrusion {
  t: number;
  /** The person that was seen or heard instead. */
  saw: PersonNo;
}

/** Null when the sender never started a melody, so its person number is not known. */
export function wrongPictures(events: readonly RigEvent[], watch: Watched): Intrusion[] | null {
  const person = personOf(events, watch);
  if (person === undefined) return null;
  const found: Intrusion[] = [];
  let run = 0;
  let since = 0;
  for (const picture of picturesOf(events, watch)) {
    if (picture.saw === null || picture.saw === person) {
      run = 0;
      continue;
    }
    if (run === 0) since = picture.t;
    if (++run === PICTURES) found.push({ t: since, saw: picture.saw });
  }
  return found;
}

/** The first hop of `SYMBOLS` symbols in a row of one person, or null. */
function inARow(
  grid: ToneGrid,
  stretch: Span,
  person: PersonNo,
  delay: number,
  startOf: StartOf,
): number | null {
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
  const enough = SYMBOL_HOPS_MS / grid.hop / 2;
  let run = 0;
  let previous = Number.NaN;
  let since = 0;
  for (const [slot, { count, t }] of [...hits].sort((a, b) => a[0] - b[0])) {
    if (count < enough) continue;
    if (slot !== previous + 1) run = 0;
    if (run === 0) since = t;
    previous = slot;
    if (++run === SYMBOLS) return since;
  }
  return null;
}

export function wrongMelody(events: readonly RigEvent[], watch: Watched): Intrusion[] | null {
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
  const found: Intrusion[] = [];
  for (const stretch of doubts) {
    if (stretch.to - stretch.from < SYMBOLS * SYMBOL_HOPS_MS - grid.hop) continue;
    for (let from = stretch.from; from < stretch.to; from += PART_STEP) {
      const to = Math.min(from + PART, stretch.to);
      const fit = alignPart(grid, from, to, startOf, (p) => p !== person);
      const t = fit && inARow(grid, stretch, fit.person, fit.delay, startOf);
      if (fit && t !== null) {
        found.push({ t, saw: fit.person });
        break;
      }
    }
  }
  return found;
}
