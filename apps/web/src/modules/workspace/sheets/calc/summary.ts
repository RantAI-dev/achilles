import type { CalcValue } from './types';

export interface Summary {
  count: number;
  sum: number;
  average: number | null;
  min: number | null;
  max: number | null;
}

/** For the status line: only numbers count, so texts, booleans, errors and empty cells do not. */
export function summarize(values: Iterable<CalcValue | null>): Summary {
  let count = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const item of values) {
    const value = item?.value;
    if (typeof value !== 'number') continue;
    count += 1;
    sum += value;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return count === 0 ? { count, sum, average: null, min: null, max: null } : { count, sum, average: sum / count, min, max };
}
