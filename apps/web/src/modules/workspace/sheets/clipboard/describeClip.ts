import type { ClipCell, ClipTable, Dropped } from './types';

const isFormula = ({ formula, r1c1, stored }: ClipCell) =>
  formula !== undefined || r1c1 !== undefined || typeof stored === 'object' || (typeof stored === 'string' && stored.startsWith('='));

/** The counts of a clipboard and what of it could not be taken over, for the notice of the screen. */
export function describeClip({ rows, cols, cells, dropped }: ClipTable): {
  cells: number; rows: number; cols: number; formulas: number; dropped: Dropped[];
} {
  let formulas = 0;
  for (const cell of cells.values()) if (isFormula(cell)) formulas += 1;
  return { cells: cells.size, rows, cols, formulas, dropped: [...(dropped ?? [])] };
}
