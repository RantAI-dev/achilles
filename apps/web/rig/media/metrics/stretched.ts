/**
 * Sound that the browser played slower or faster because packets came late or in a bunch. Every tone
 * is there, only not 60 ms long, so no single delay explains it and `heardSpans` calls it gone.
 */
import { SYMBOL_MS, symbolAt } from '../signal/melody';
import type { PersonNo } from '../types';
import { covered, longGaps, type Span, sum } from './gaps';
import { alignPart, slotHeard, type StartOf, type ToneGrid } from './melodyTrack';

/** A tone that lasts longer was held to fill a hole. What it lasts beyond this is no sound of the sender. */
const LONGEST_TONE_MS = 90;
/** Shorter pieces are the seam of two tones. A doubled tone shorter than twice this lost its other half. */
const SHORTEST_TONE_MS = 20;
/**
 * New tones a chain needs when it ends inside the gap. Its first tone hangs on the melody next to the
 * gap, so every next one is a single symbol out of 16 and not a search: three fit by chance once in
 * 4096 times. A run of six tracks has a few dozen gaps with two ends each, so that is one wrong chain in
 * tens of runs. Two would be one in 256, about one per session. A chain that arrives at the
 * melody behind the gap needs no such number: a missing tone would make it arrive at the wrong one.
 */
const SURE_TONES = 3;
/** This much of the melody next to a gap has to fit one delay, to say where in the sequence it is. */
const ANCHOR_MS = 240;

/** One tone, or two or three equal ones in a row, which sound like one. */
export interface StretchedTone extends Span {
  /** How far its length is from that of the sender, without sign. */
  offMs: number;
}

/** Hops `[from, to)` of one symbol, in more than one piece where silence cut it. */
interface Run {
  symbol: number;
  pieces: { from: number; to: number }[];
}
const startOfRun = (run: Run): number => run.pieces[0]!.from;
const endOfRun = (run: Run): number => run.pieces[run.pieces.length - 1]!.to;
const hopsOf = (run: Run): number => sum(run.pieces.map(({ from, to }) => to - from));

/** A run and the slot of the sender's melody that its first tone is. */
interface Anchor {
  run: number;
  slot: number;
}

/**
 * The tones of the grid in order. A single hop between two of them is their seam and belongs to the
 * first. A tone that goes on after a silence is still one tone, and the silence is no part of it.
 */
function runsOf({ symbols, hop }: ToneGrid): Run[] {
  const runs: Run[] = [];
  const enough = SHORTEST_TONE_MS / hop;
  for (let i = 0; i < symbols.length; ) {
    let end = i + 1;
    while (end < symbols.length && symbols[end] === symbols[i]) end++;
    const last = runs[runs.length - 1];
    const piece = last?.pieces[last.pieces.length - 1];
    const same = last?.symbol === symbols[i];
    if (same && i - piece!.to <= 1) piece!.to = end;
    else if (symbols[i]! >= 0 && end - i >= enough) {
      if (piece && i - piece.to === 1) piece.to = i;
      if (same) last!.pieces.push({ from: i, to: end });
      else runs.push({ symbol: symbols[i]!, pieces: [{ from: i, to: end }] });
    }
    i = end;
  }
  return runs;
}

/** The first slot of the equal tones around `slot`, and how many there are. */
function equalTones(person: PersonNo, slot: number): { first: number; count: number } {
  const symbol = symbolAt(person, slot);
  let first = slot;
  while (symbolAt(person, first - 1) === symbol) first--;
  let count = 1;
  while (symbolAt(person, first + count) === symbol) count++;
  return { first, count };
}

interface Chain {
  /** Of the runs next to each other that belong to it, the one that is furthest into the gap. */
  last: number;
  /** The first slot into the gap that was not found. */
  next: number;
  tones: { run: number; count: number }[];
}

export function stretchedTones(
  grid: ToneGrid,
  person: PersonNo,
  startOf: StartOf,
  spans: readonly Span[],
  minGapMs: number,
): StretchedTone[] {
  const { base, hop } = grid;
  const runs = runsOf(grid);
  const gridEnd = base + grid.symbols.length * hop;
  const gaps = longGaps(spans, base, gridEnd, (ms) => ms >= minGapMs);
  const hopAt = (t: number): number => Math.round((t - base) / hop);

  /** Where in the melody the span is, read right at its end (`way` 1) or right at its beginning (-1). */
  function anchorAt(span: Span, way: 1 | -1): Anchor | null {
    const [from, to] = way === 1 ? [span.to - ANCHOR_MS, span.to] : [span.from, span.from + ANCHOR_MS];
    const fit = alignPart(grid, from, to, startOf, (p) => p === person);
    if (!fit) return null;
    const edge = way === 1 ? hopAt(span.to) - 1 : hopAt(span.from);
    const run = runs.findIndex((r) => edge >= startOfRun(r) && edge < endOfRun(r));
    if (run < 0) return null;
    const slot = slotHeard(grid, edge, person, fit.delay, startOf);
    return slot === null ? null : { run, slot: equalTones(person, slot).first };
  }

  /** The tones that follow in order from the anchor on, up to `end` or to the first that does not fit. */
  function follow(anchor: Anchor, way: 1 | -1, end: number): Chain {
    const chain: Chain = { last: anchor.run, next: anchor.slot, tones: [] };
    let at = equalTones(person, anchor.slot);
    for (let i = anchor.run; way === 1 ? i <= end : i >= end; i += way) {
      const run = runs[i]!;
      const tooShort = at.count > 1 && hopsOf(run) * hop < 2 * SHORTEST_TONE_MS * at.count;
      if (run.symbol !== symbolAt(person, at.first) || tooShort) break;
      chain.tones.push({ run: i, count: at.count });
      chain.last = i;
      chain.next = way === 1 ? at.first + at.count : at.first - 1;
      at = equalTones(person, chain.next);
    }
    return chain;
  }

  /** What counts of a tone, a span for each of its pieces. Its whole length is told with the first. */
  const toneOf = ({ run, count }: Chain['tones'][number]): StretchedTone[] => {
    const pieces = runs[run]!.pieces.map(({ from, to }) => ({ from: base + from * hop, to: base + to * hop }));
    const longest = LONGEST_TONE_MS * count;
    // Both ends of a held tone may be heard already, each by the delay on its side.
    let missing = longest - sum(pieces.map(({ from, to }) => covered(spans, from, to)));
    const offMs = Math.abs(Math.min(hopsOf(runs[run]!) * hop, longest) - SYMBOL_MS * count);
    return pieces.map(({ from, to: end }, i) => {
      let to = from;
      for (; to < end && missing > 0; to += hop) missing -= hop - covered(spans, to, to + hop);
      return { from, to, offMs: i === 0 ? offMs : 0 };
    });
  };

  function between(before: Anchor | null, after: Anchor | null): StretchedTone[] {
    const left = before && follow(before, 1, after ? after.run : runs.length - 1);
    if (left && after && left.last === after.run && left.next === after.slot + equalTones(person, after.slot).count) {
      return left.tones.flatMap(toneOf);
    }
    const right = after && follow(after, -1, before ? before.run : 0);
    const sure = (chain: Chain | null): StretchedTone[] =>
      chain && chain.tones.length > SURE_TONES ? chain.tones.flatMap(toneOf) : [];
    const tones = [...sure(left), ...sure(right)];
    if (!left || !right) return tones;
    const hole = { from: base + endOfRun(runs[left.last]!) * hop, to: base + startOfRun(runs[right.last]!) * hop };
    return withoutMissing(tones, hole, (right.next + 1 - left.next) * SYMBOL_MS);
  }

  /**
   * Tones that are missing stay gone, also when the ones around them were stretched over their place:
   * the tones next to the hole give their time back until as much is gone as the missing ones lasted.
   */
  function withoutMissing(tones: StretchedTone[], hole: Span, missingMs: number): StretchedTone[] {
    const wanted = missingMs - covered(spans, hole.from, Math.max(hole.from, hole.to));
    const distance = (tone: Span): number => Math.max(hole.from - tone.to, tone.from - hole.to);
    const kept = [...tones].sort((a, b) => distance(b) - distance(a));
    const edges = [...tones.flatMap(({ from, to }) => [from, to]), hole.from, hole.to];
    const [start, end] = [Math.min(...edges), Math.max(...edges)];
    const near = gaps
      .map((gap) => ({ from: Math.max(gap.from, start), to: Math.min(gap.to, end) }))
      .filter((gap) => gap.to > gap.from);
    const gone = (): number => sum(near.map((gap) => gap.to - gap.from - covered(kept, gap.from, gap.to)));
    while (kept.length > 0 && gone() < wanted) kept.pop();
    return kept;
  }

  // By where they begin: the melody between two gaps is part of what is followed into both.
  const found = new Map<number, StretchedTone>();
  // The melody behind the last gap is where the next one is looked for at the earliest.
  let behind: { span: number; anchor: Anchor | null } = { span: -1, anchor: null };
  for (let i = 0; i <= spans.length; i++) {
    const from = spans[i - 1]?.to ?? base;
    const to = spans[i]?.from ?? gridEnd;
    if (to - from < minGapMs || i <= behind.span) continue;
    // Short pieces between two gaps may agree by chance, so the melody is looked for behind them.
    let before: Anchor | null = null;
    for (let at = i - 1; at >= Math.max(0, behind.span) && !before; at--) before = anchorAt(spans[at]!, 1);
    before ??= behind.anchor;
    let after: Anchor | null = null;
    let last = i;
    for (; last < spans.length && !(after = anchorAt(spans[last]!, -1)); last++);
    for (const tone of between(before, after)) found.set(tone.from, tone);
    behind = { span: last, anchor: after };
  }
  return [...found.values()];
}
