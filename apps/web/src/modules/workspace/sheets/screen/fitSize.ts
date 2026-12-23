/** The size a column or row needs for the content that is in view. */
import { createMeasure, fontOf, wrapLines, type Measure } from '../grid/paintText';
import { readTheme } from '../grid/theme';
import type { GridAxisName, GridSource, SheetGridHandle } from '../grid/types';
import { mergeAt } from '../grid/selection';
import { MAX_SIZE_PX } from '../model/limits';
import { DEFAULT_ROW_HEIGHT } from './gridSource';

const PADDING = 8;
const MIN_WIDTH = 24;
const LINE_HEIGHT = 1.25;

/** Without a canvas, a character is taken to be this much of the font's height wide. */
const CHAR_WIDTH = 0.55;

function measurer(): Measure {
  const context = document.createElement('canvas').getContext('2d');
  if (context) return createMeasure(context);
  return (font, text) => text.length * Number(/([\d.]+)px/.exec(font)?.[1] ?? 13) * CHAR_WIDTH;
}

/** The lines of the other axis that are on screen: the frozen ones and one run of the others. */
function inView(source: GridSource, grid: SheetGridHandle, axis: GridAxisName): number[] {
  const row = axis === 'row';
  const count = row ? source.rowCount : source.colCount;
  const frozen = Math.min(row ? source.frozenRows : source.frozenCols, count);
  const visible = (from: number, to: number) =>
    grid.rectOf(row ? { top: from, bottom: to, left: 1, right: source.colCount } : { left: from, right: to, top: 1, bottom: source.rowCount }) !== null;
  /** The smallest line from `low` on for which `test` holds, or `count + 1`. */
  const search = (low: number, test: (line: number) => boolean) => {
    let high = count + 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (test(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  const first = search(frozen + 1, (line) => visible(frozen + 1, line));
  const past = search(first, (line) => !visible(line, count));
  const lines = Array.from({ length: frozen }, (_, i) => i + 1);
  for (let line = first; line < past; line += 1) lines.push(line);
  return lines;
}

/** For a column its width, for a row its height; null for the default. Undefined: nothing to fit. */
export function fitSize(source: GridSource, grid: SheetGridHandle, within: HTMLElement, axis: GridAxisName, line: number): number | null | undefined {
  const measure = measurer();
  const family = readTheme(within).font;
  const column = axis === 'col';
  let needed = 0;
  for (const other of inView(source, grid, column ? 'row' : 'col')) {
    const [row, col] = column ? [other, line] : [line, other];
    const cell = source.cell(row, col);
    if (!cell?.text || mergeAt(source.merges, row, col)) continue;
    const { font, px } = fontOf(cell.style, family);
    const width = (text: string) => measure(font, text);
    if (column) {
      needed = Math.max(needed, ...cell.text.split('\n').map((part) => width(part) + PADDING));
    } else {
      const lines = cell.style?.wrap ? wrapLines(cell.text, source.colSize(col) - PADDING, width) : cell.text.split('\n');
      needed = Math.max(needed, lines.length * Math.round(px * LINE_HEIGHT) + 4);
    }
  }
  if (column) return needed === 0 ? undefined : Math.min(MAX_SIZE_PX, Math.max(MIN_WIDTH, Math.ceil(needed)));
  return needed <= DEFAULT_ROW_HEIGHT ? null : Math.min(MAX_SIZE_PX, Math.ceil(needed));
}
