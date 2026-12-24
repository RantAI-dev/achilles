/** A stretch of time in which something was there; a single picture has `from === to`. */
export interface Span {
  from: number;
  to: number;
}

/**
 * The long gaps that reach into `[start, end]`, uncut. With nothing before it, or after it, the border
 * itself opens or closes the gap. `spans` is sorted and may reach outside the window.
 */
export function longGaps(spans: readonly Span[], start: number, end: number, isLong: (ms: number) => boolean): Span[] {
  const gaps: Span[] = [];
  const add = (from: number, to: number): void => {
    if (Math.min(to, end) > Math.max(from, start) && isLong(to - from)) gaps.push({ from, to });
  };
  let reached: number | null = null;
  for (const span of spans) {
    add(reached ?? Math.min(start, span.from), span.from);
    reached = Math.max(reached ?? span.to, span.to);
  }
  add(reached ?? start, Math.max(end, reached ?? end));
  return gaps;
}

/**
 * The parts of the long gaps that lie inside `[start, end]`. A gap is judged by its whole length
 * and then cut at the borders: judging the two parts alone would lose a 900 ms freeze that lies
 * across a border.
 */
export const gapsWithin = (
  spans: readonly Span[],
  start: number,
  end: number,
  isLong: (ms: number) => boolean,
): number[] => longGaps(spans, start, end, isLong).map((gap) => Math.min(gap.to, end) - Math.max(gap.from, start));

/** How much of `[from, to]` the spans cover. They may overlap and come in any order. */
export function covered(spans: readonly Span[], from: number, to: number): number {
  let total = 0;
  let reached = from;
  for (const span of [...spans].sort((a, b) => a.from - b.from)) {
    const start = Math.max(span.from, reached);
    const end = Math.min(span.to, to);
    if (end <= start) continue;
    total += end - start;
    reached = end;
  }
  return total;
}

export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
export const longest = (values: readonly number[]): number => values.reduce((a, b) => Math.max(a, b), 0);
