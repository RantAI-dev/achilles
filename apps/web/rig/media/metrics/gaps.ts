/** A stretch of time in which something was there; a single picture has `from === to`. */
export interface Span {
  from: number;
  to: number;
}

/**
 * The parts of the long gaps that lie inside `[start, end]`. A gap is judged by its whole length
 * and then cut at the borders: judging the two parts alone would lose a 900 ms freeze that lies
 * across a border. With nothing before it, or after it, the border itself opens or closes the gap.
 * `spans` is sorted and may reach outside the window.
 */
export function gapsWithin(
  spans: readonly Span[],
  start: number,
  end: number,
  isLong: (ms: number) => boolean,
): number[] {
  const parts: number[] = [];
  const add = (from: number, to: number): void => {
    const inside = Math.min(to, end) - Math.max(from, start);
    if (inside > 0 && isLong(to - from)) parts.push(inside);
  };
  let reached: number | null = null;
  for (const span of spans) {
    add(reached ?? Math.min(start, span.from), span.from);
    reached = Math.max(reached ?? span.to, span.to);
  }
  add(reached ?? start, Math.max(end, reached ?? end));
  return parts;
}

export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
export const longest = (values: readonly number[]): number => values.reduce((a, b) => Math.max(a, b), 0);
