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
