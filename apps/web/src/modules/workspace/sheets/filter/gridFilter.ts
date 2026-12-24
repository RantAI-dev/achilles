/** What the grid paints and reports of the open sheet's filter: its header buttons. */
import type { GridFilter } from '../grid/types';
import type { Controller } from '../screen/controller';
import type { ColumnMenu } from './FilterMenu';

export function gridFilter(c: Controller, openMenu: (menu: ColumnMenu) => void): GridFilter | undefined {
  const filter = c.view().filter();
  if (!filter) return undefined;
  const { top, left, right } = filter.area;
  const open = (col: number, at: DOMRect) => {
    const id = c.view().colAt(col);
    if (id !== undefined && c.canFilter) openMenu({ col: id, at });
  };
  return { row: top, left, right, active: new Set(filter.cols.keys()), open };
}
