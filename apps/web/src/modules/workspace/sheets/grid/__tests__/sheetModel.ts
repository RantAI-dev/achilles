import { buildAxis } from '../axisGeometry';
import type { SheetModel } from '../selection';
import type { Area, Pos } from '../types';

export interface ModelSpec {
  rows?: number;
  cols?: number;
  filled?: string[];
  merges?: Area[];
  hiddenRows?: number[];
  hiddenCols?: number[];
  lastUsed?: Pos;
  frozenRows?: number;
  frozenCols?: number;
}

/** `filled` holds "row,col" keys. */
export function model(spec: ModelSpec = {}): SheetModel {
  const filled = new Set(spec.filled ?? []);
  const last = spec.lastUsed;
  return {
    rows: buildAxis(spec.rows ?? 100, (i) => (spec.hiddenRows?.includes(i) ? 0 : 20)),
    cols: buildAxis(spec.cols ?? 26, (i) => (spec.hiddenCols?.includes(i) ? 0 : 100)),
    merges: spec.merges ?? [],
    frozenRows: spec.frozenRows ?? 0,
    frozenCols: spec.frozenCols ?? 0,
    text: (row, col) => (filled.has(`${row},${col}`) ? 'x' : ''),
    lastUsed: last ? () => last : undefined,
  };
}

/** Merges that count how often the list, or one of its areas, is looked at. */
export function counted(merges: Area[]): { merges: Area[]; reads(): number; reset(): void } {
  let reads = 0;
  const watched = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(of, key, receiver) {
        if (typeof key === 'string' && key !== 'length') reads++;
        return Reflect.get(of, key, receiver);
      },
    });
  return { merges: watched(merges.map(watched)), reads: () => reads, reset: () => (reads = 0) };
}

/** Thousands of merges far below row 1000, and as many beside the first rows from column 1000 on. */
export const farMerges: Area[] = Array.from({ length: 3000 }, (_, i) => [
  { top: 1000 + i * 3, bottom: 1001 + i * 3, left: 1 + (i % 20), right: 1 + (i % 20) },
  { top: 1 + (i % 50) * 2, bottom: 2 + (i % 50) * 2, left: 1000 + Math.floor(i / 50) * 3, right: 1001 + Math.floor(i / 50) * 3 },
]).flat();
