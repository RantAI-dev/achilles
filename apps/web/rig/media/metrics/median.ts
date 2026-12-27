/**
 * The middle value, or the mean of the two in the middle. Null is "never" and worse than every
 * number, so it is the answer when the middle is a "never". Undefined and NaN are values the
 * instrument did not get and are left out. Undefined when nothing is left.
 */
export function median(values: readonly number[]): number | undefined;
export function median(values: readonly (number | null | undefined)[]): number | null | undefined;
export function median(values: readonly (number | null | undefined)[]): number | null | undefined {
  const sorted = values
    .flatMap((v) => (v === undefined || Number.isNaN(v) ? [] : [v ?? Number.POSITIVE_INFINITY]))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const half = sorted.length >> 1;
  const middle = sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
  return Number.isFinite(middle) ? middle : null;
}
