/** The next cell in a direction, past merges and hidden lines, for commits the grid does not make. */
import { mergeAt } from '../grid/selection';
import type { AfterCommit, Pos } from '../grid/types';
import type { SheetView } from '../model/types';

export function stepFrom(view: SheetView, from: Pos, to: AfterCommit, filtered: (row: number) => boolean = () => false): Pos {
  if (to === 'stay') return from;
  const down = to === 'down' || to === 'up';
  const sign = to === 'down' || to === 'right' ? 1 : -1;
  const merge = mergeAt(view.merges, from.row, from.col);
  const edge = merge ? (sign > 0 ? (down ? merge.bottom : merge.right) : down ? merge.top : merge.left) : down ? from.row : from.col;
  const count = down ? view.rowCount : view.colCount;
  for (let line = edge + sign; line >= 1 && line <= count; line += sign) {
    if (down ? view.rowHidden(line) || filtered(line) : view.colHidden(line)) continue;
    return down ? { row: line, col: from.col } : { row: from.row, col: line };
  }
  return from;
}
