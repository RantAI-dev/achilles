/** What the grid paints and reports of the open sheet's filter: its header buttons. */
import type { GridFilter } from '../grid/types';
import type { Controller } from '../screen/controller';

export function gridFilter(c: Controller): GridFilter | undefined {
  const filter = c.view().filter();
  if (!filter) return undefined;
  const { top, left, right } = filter.area;
  return { row: top, left, right, active: new Set(filter.cols.keys()), open: () => {} };
}
