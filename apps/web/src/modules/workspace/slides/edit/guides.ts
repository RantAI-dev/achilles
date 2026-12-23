/* The guides of a dragged box: edges and middles of the page and of the other boxes, and equal gaps. */
import type { Frame, Page } from '../deck';
import type { GuideLine, Snap } from './geometry';

type Axis = 0 | 1;
/** A box along one axis and across it. */
interface Span {
  start: number;
  end: number;
  from: number;
  to: number;
}
/** A place on one axis to hold the dragged box to. */
interface Target {
  at: number;
  span: Span;
  /** For an equal gap: the two neighbours whose gap it repeats or halves. */
  pair?: readonly [Span, Span];
}
/** By the part of the dragged box that is held there: its start, its end, or its middle. */
interface Targets {
  align: Target[];
  after: Target[];
  before: Target[];
  between: Target[];
}

const spanOf = (frame: Frame, axis: Axis): Span => {
  const [start, from] = [frame[axis], frame[1 - axis]];
  return { start, end: start + frame[axis + 2], from, to: from + frame[3 - axis] };
};
const overlap = (a: Span, b: Span) => a.from < b.to && b.from < a.to;

/** The first of `list`, sorted by `key`, at or past `value`. */
function firstFrom<T>(list: readonly T[], key: (item: T) => number, value: number): number {
  let [low, high] = [0, list.length];
  while (low < high) {
    const mid = (low + high) >> 1;
    if (key(list[mid]) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

function targets(others: readonly Frame[], size: Page['size'], axis: Axis): Targets {
  const spans = others.map((frame) => spanOf(frame, axis)).sort((a, b) => a.start - b.start);
  const page: Span = { start: 0, end: size[axis], from: 0, to: size[1 - axis] };
  const found: Targets = { align: [], after: [], before: [], between: [] };
  for (const span of [page, ...spans]) for (const at of [span.start, (span.start + span.end) / 2, span.end]) found.align.push({ at, span });
  for (const near of spans) {
    let next = firstFrom(spans, (span) => span.start, near.end);
    while (next < spans.length && (spans[next] === near || !overlap(near, spans[next]))) next += 1;
    const far = spans[next];
    const gap = far ? far.start - near.end : 0;
    if (gap <= 0) continue;
    const pair = [near, far] as const;
    found.after.push({ at: far.end + gap, span: far, pair });
    found.before.push({ at: near.start - gap, span: near, pair });
    found.between.push({ at: near.end + gap / 2, span: near, pair });
  }
  for (const list of Object.values(found) as Target[][]) list.sort((a, b) => a.at - b.at);
  return found;
}

/** Each target within `reach` of the part of the dragged box it holds. */
function near(found: Targets, moving: Span, reach: number, hit: (target: Target, off: number) => void) {
  const size = moving.end - moving.start;
  const middle = (moving.start + moving.end) / 2;
  const look = (list: Target[], value: number) => {
    for (let i = firstFrom(list, (target) => target.at, value - reach); i < list.length && list[i].at <= value + reach; i += 1) {
      const { pair, span } = list[i];
      if (pair && !overlap(moving, span)) continue;
      // Halving a gap needs room for the box in it.
      if (list === found.between && pair && pair[1].start - pair[0].end <= size) continue;
      hit(list[i], list[i].at - value);
    }
  };
  for (const value of [moving.start, middle, moving.end]) look(found.align, value);
  look(found.after, moving.start);
  look(found.before, moving.end);
  look(found.between, middle);
}

/** A line along `axis` at `across`, or across it at `along`. */
const line = (axis: Axis, gap: boolean, [a1, c1]: readonly [number, number], [a2, c2]: readonly [number, number]): GuideLine =>
  axis === 0 ? { axis: 'x', x1: a1, y1: c1, x2: a2, y2: c2, gap } : { axis: 'y', x1: c1, y1: a1, x2: c2, y2: a2, gap };

/** The lines that show what the box, already moved, lies on. */
function lines(found: Targets, moving: Span, axis: Axis): GuideLine[] {
  const aligned = new Map<number, [from: number, to: number]>();
  const gaps = new Map<string, GuideLine>();
  const gap = (a: Span, b: Span) => {
    const [first, second] = a.start <= b.start ? [a, b] : [b, a];
    const across = (Math.max(a.from, b.from) + Math.min(a.to, b.to)) / 2;
    gaps.set(`${first.end}:${second.start}`, line(axis, true, [first.end, across], [second.start, across]));
  };
  // Half a unit: a middle may fall between two whole ones.
  near(found, moving, 0.5, ({ at, span, pair }) => {
    if (!pair) {
      const [from, to] = aligned.get(at) ?? [moving.from, moving.to];
      aligned.set(at, [Math.min(from, span.from), Math.max(to, span.to)]);
      return;
    }
    const [first, second] = pair;
    if (at === (first.end + second.start) / 2) {
      gap(first, moving);
      gap(moving, second);
    } else {
      gap(first, second);
      gap(span, moving);
    }
  });
  return [...[...aligned].map(([at, [from, to]]) => line(axis, false, [at, from], [at, to])), ...gaps.values()];
}

const prepared = new WeakMap<readonly Frame[], { size: Page['size']; axes: readonly [Targets, Targets] }>();

/**
 * What to add to `moving` to hold it, the nearest target of each axis winning. The others are read
 * once for each array of them, so pass the same one for the whole of a drag.
 */
export function guides(moving: Frame, others: readonly Frame[], size: Page['size'], tolerance: number): Snap {
  let ready = prepared.get(others);
  if (!ready || ready.size[0] !== size[0] || ready.size[1] !== size[1]) {
    ready = { size, axes: [targets(others, size, 0), targets(others, size, 1)] };
    prepared.set(others, ready);
  }
  const { axes } = ready;
  const best = ([0, 1] as const).map((axis) => {
    let off: number | null = null;
    near(axes[axis], spanOf(moving, axis), tolerance, (_, found) => {
      if (off === null || Math.abs(found) < Math.abs(off)) off = found;
    });
    return off as number | null;
  });
  const [dx, dy] = [best[0] ?? 0, best[1] ?? 0];
  const moved: Frame = [moving[0] + dx, moving[1] + dy, moving[2], moving[3]];
  return { dx, dy, lines: ([0, 1] as const).flatMap((axis) => (best[axis] === null ? [] : lines(axes[axis], spanOf(moved, axis), axis))) };
}
