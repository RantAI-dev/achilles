/** Where the rows or columns of a sheet lie. Indices are 1-based; a size of 0 is a hidden one. */
export interface Axis {
  readonly count: number;
  readonly total: number;
  /** Start of the index. `count + 1` gives the total. */
  offsetOf(index: number): number;
  sizeOf(index: number): number;
  /** The visible index at an offset, the first or last visible one for an offset outside. */
  indexAt(offset: number): number;
  /** The next visible index, or `index` itself when there is none. */
  next(index: number): number;
  prev(index: number): number;
  first(): number;
  last(): number;
  /** `index` if it shows, else the nearest one that does, forwards first. */
  visible(index: number): number;
}

export function buildAxis(count: number, size: (index: number) => number): Axis {
  // ends[i] is where index i ends, so every lookup is a binary search over one array.
  const ends = new Float64Array(count + 1);
  for (let i = 1; i <= count; i++) ends[i] = ends[i - 1] + Math.max(0, size(i));
  const total = ends[count];

  /** The smallest index from 1 whose end passes `test`, else `count + 1`. */
  const search = (test: (end: number) => boolean) => {
    let low = 1;
    let high = count + 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (test(ends[mid])) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const after = (offset: number) => search((end) => end > offset);
  const reaching = (offset: number) => search((end) => end >= offset);
  const clamp = (index: number) => Math.min(Math.max(index, 1), Math.max(count, 1));

  const first = () => (total > 0 ? after(0) : 1);
  const last = () => (total > 0 ? reaching(total) : 1);
  const sizeOf = (index: number) => (index >= 1 && index <= count ? ends[index] - ends[index - 1] : 0);
  const next = (index: number) => {
    const found = after(ends[clamp(index)]);
    return found <= count ? found : index;
  };
  const prev = (index: number) => {
    const start = ends[clamp(index) - 1];
    return start > 0 ? reaching(start) : index;
  };

  return {
    count,
    total,
    sizeOf,
    next,
    prev,
    first,
    last,
    offsetOf: (index) => ends[Math.min(Math.max(index, 1), count + 1) - 1],
    indexAt(offset) {
      if (offset < 0) return first();
      return offset >= total ? last() : after(offset);
    },
    visible(index) {
      const at = clamp(index);
      if (sizeOf(at) > 0) return at;
      const forward = next(at);
      return forward !== at ? forward : prev(at);
    },
  };
}
