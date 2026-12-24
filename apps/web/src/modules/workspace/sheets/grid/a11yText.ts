/** What a screen reader is told. */
import { cellName } from './columnName';
import { hasFilterButton } from './filterButtons';
import { anchorOf } from './selection';
import type { GridFilter, GridSelection, GridSource, Pos } from './types';

/** What is added to the cell of a filter button, or ''. */
export function filterWords(filter: GridFilter | undefined, pos: Pos): string {
  if (!filter || !hasFilterButton(filter, pos.row, pos.col)) return '';
  return filter.active.has(pos.col) ? ', filter button, filtered' : ', filter button';
}

/** "B4, 1,234.50, being calculated" */
export function cellLabel(source: GridSource, selection: GridSelection, filter?: GridFilter): string {
  const pos = anchorOf(source.merges, selection.active);
  const cell = source.cell(pos.row, pos.col);
  const state = cell?.pending ? ', being calculated' : cell?.kind === 'error' ? ', error' : '';
  return `${cellName(pos)}, ${cell?.text || 'blank'}${state}${filterWords(filter, selection.active)}`;
}
