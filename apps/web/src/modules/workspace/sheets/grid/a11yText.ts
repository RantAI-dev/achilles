/** What a screen reader is told. */
import { cellName } from './columnName';
import { anchorOf } from './selection';
import type { GridSelection, GridSource } from './types';

/** "B4, 1,234.50, being calculated" */
export function cellLabel(source: GridSource, selection: GridSelection): string {
  const pos = anchorOf(source.merges, selection.active);
  const cell = source.cell(pos.row, pos.col);
  const state = cell?.pending ? ', being calculated' : cell?.kind === 'error' ? ', error' : '';
  return `${cellName(pos)}, ${cell?.text || 'blank'}${state}`;
}
