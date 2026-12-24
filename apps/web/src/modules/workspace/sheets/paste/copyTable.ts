/** The selection as a clipboard table. */
import { randomUuid } from '../../../../lib/randomUuid';
import { cutText } from '../clipboard/cellText';
import { visibleAreas } from '../filter/hiddenSelection';
import { MAX_CELLS, MAX_INPUT, MAX_TEXT } from '../clipboard/limits';
import type { ClipCell, ClipTable } from '../clipboard/types';
import type { Area, SheetView, StoredCell } from '../model/types';
import type { GridSelection } from '../grid/types';
import { writtenFormula } from '../screen/cellContent';
import type { Controller } from '../screen/controller';
import { idsOf, type AreaIds } from './lines';

/** `<td></td>`: an area of more places than this cannot be written as HTML, so it is not walked. */
const MAX_PLACES = MAX_INPUT / 9;

export interface Copied {
  table: ClipTable;
  /** What was asked for, hidden rows and all. */
  area: Area;
  ids: AreaIds;
  /** The formulas, by `row:col` of the table, that have no value yet. */
  unknown: string[];
  /** The source row of each row of the table, where hidden rows lie between them. */
  kept?: [id: string, row: number][];
}

/** Whole rows and columns end where the sheet stops being used. */
function copiedArea(view: SheetView, { area, whole }: GridSelection): Area {
  if (!whole) return area;
  const used = view.usedArea();
  return {
    top: area.top,
    left: area.left,
    bottom: whole === 'rows' ? area.bottom : Math.max(area.top, used?.bottom ?? 1),
    right: whole === 'cols' ? area.right : Math.max(area.left, used?.right ?? 1),
  };
}

function cellAt(c: Controller, view: SheetView, row: number, col: number): ClipCell | null {
  const stored = view.cellAt(row, col);
  const style = view.styleAt(row, col);
  const text = cutText(c.workbook!.source(view.id).cell(row, col)?.text ?? '', MAX_TEXT);
  if (stored === undefined && style === undefined && text === '') return null;
  const cell: ClipCell = { text };
  if (stored !== undefined) cell.stored = stored;
  if (style) cell.style = style;
  if (stored !== undefined && isFormula(stored)) {
    const formula = writtenFormula(c.text, typeof stored === 'object' ? stored.f : (stored as string), view.id);
    if (formula !== null) cell.formula = formula;
  }
  const value = valueAt(c, view, row, col, stored);
  if (value !== undefined) cell.value = value;
  return cell;
}

export const isFormula = (stored: StoredCell): boolean => typeof stored === 'object' || (typeof stored === 'string' && stored.startsWith('='));

/** What the shown text stands for; a result that is an error is its own text. */
function valueAt(c: Controller, view: SheetView, row: number, col: number, stored: StoredCell | undefined): ClipCell['value'] {
  if (stored !== undefined && !isFormula(stored)) {
    return typeof stored === 'string' ? stored.replace(/^'/, '') : (stored as number | boolean);
  }
  const found = c.workbook!.calc.valueOf(view.id, `${view.rowAt(row)}:${view.colAt(col)}`);
  if (!found) return undefined;
  return typeof found.value === 'object' ? found.text : found.value;
}

/** Null when the selection holds more than a clipboard can. */
export function copyTable(c: Controller, cut: boolean): Copied | null {
  const view = c.view();
  const area = copiedArea(view, c.selection());
  const parts = visibleAreas(c, view, area);
  const rows = parts.reduce((n, part) => n + part.bottom - part.top + 1, 0);
  const cols = area.right - area.left + 1;
  if (rows * cols > MAX_PLACES) return null;
  const lines = parts.flatMap((part) => Array.from({ length: part.bottom - part.top + 1 }, (_, i) => part.top + i));
  const cells = new Map<string, ClipCell>();
  const unknown: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const cell = cellAt(c, view, lines[row], area.left + col);
      if (!cell) continue;
      cells.set(`${row + 1}:${col + 1}`, cell);
      // An empty text as a result has a value here; the shared format leaves it out, so it is told apart now.
      if (cell.stored !== undefined && isFormula(cell.stored) && cell.value === undefined) unknown.push(`${row + 1}:${col + 1}`);
    }
    if (cells.size > MAX_CELLS) return null;
  }
  const place = new Map(lines.map((line, i) => [line, i + 1]));
  const merges = view.merges
    .filter((m) => m.top >= area.top && m.bottom <= area.bottom && m.left >= area.left && m.right <= area.right)
    .flatMap((m) => {
      // A merge is as tall as its rows in view; without its first row it has nothing to show.
      const top = place.get(m.top);
      if (top === undefined) return [];
      let bottom = top;
      while (bottom < lines.length && lines[bottom] <= m.bottom) bottom += 1;
      const left = m.left - area.left + 1;
      const right = m.right - area.left + 1;
      return bottom === top && right === left ? [] : [{ top, left, bottom, right }];
    });
  const table: ClipTable = {
    rows,
    cols,
    cells,
    merges,
    colSizes: Array.from({ length: cols }, (_, i) => view.colSize(area.left + i)),
    source: { document: c.session.assetId, sheet: view.id, area, cut, copyId: randomUuid() },
  };
  // Also when only the first row is left out: the table no longer begins where the selection does.
  const kept = rows < area.bottom - area.top + 1 ? lines.map((line): [string, number] => [view.rowAt(line)!, line]) : undefined;
  return { table, area, ids: idsOf(view, area), unknown, kept };
}
