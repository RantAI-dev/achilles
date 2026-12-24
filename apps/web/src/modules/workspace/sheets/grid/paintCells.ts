/** The contents of one pane: fills, grid lines, text and borders, in that order. */
import { FILTER_INSET, hasFilterButton } from './filterButtons';
import { mergeIndex } from './mergeIndex';
import { fontOf, linesOf, type Measure } from './paintText';
import { shownColor } from './readable';
import { mergeAt } from './selection';
import type { GridTheme } from './theme';
import type { Area, BorderLine, GridCell, GridFilter, GridSource, PaintContext, SheetStyle } from './types';
import type { Rect, View } from './viewport';

/** How many cells beside the window are read for text that runs over empty ones. */
export const OVERFLOW_REACH = 32;
const PAD = 4;
const LINE_HEIGHT = 1.25;

/** One of the four parts a frozen sheet falls into. */
export interface Pane {
  clip: Rect;
  rows: number[];
  cols: number[];
  scrollX: number;
  scrollY: number;
  /** Text runs over cells of its own pane only. */
  minCol: number;
  maxCol: number;
}

export interface Brush {
  ctx: PaintContext;
  view: View;
  theme: GridTheme;
  source: GridSource;
  measure: Measure;
  read(row: number, col: number): GridCell | null;
  snap(value: number): number;
  /** One CSS pixel, as whole device pixels. */
  hair: number;
  filter?: GridFilter;
}

export function boxOf({ view }: Brush, pane: Pane, area: Area): Rect {
  const x = view.headerWidth + view.cols.offsetOf(area.left) - pane.scrollX;
  const y = view.headerHeight + view.rows.offsetOf(area.top) - pane.scrollY;
  return {
    x,
    y,
    width: view.headerWidth + view.cols.offsetOf(area.right + 1) - pane.scrollX - x,
    height: view.headerHeight + view.rows.offsetOf(area.bottom + 1) - pane.scrollY - y,
  };
}

export function fill(brush: Brush, color: string, x: number, y: number, width: number, height: number): void {
  const { ctx, snap } = brush;
  ctx.fillStyle = color;
  ctx.fillRect(snap(x), snap(y), snap(x + width) - snap(x), snap(y + height) - snap(y));
}

interface Item {
  cell: GridCell;
  row: number;
  col: number;
  box: Rect;
  merged: boolean;
  /** What the text leaves free at the right end, for a filter button. */
  inset: number;
}

interface Placed {
  item: Item;
  font: string;
  px: number;
  lines: string[];
  clip: Rect;
  align: 'left' | 'center' | 'right';
}

const hasText = (cell: GridCell | null) => !!cell && cell.text !== '';

function alignOf(cell: GridCell): 'left' | 'center' | 'right' {
  const own = cell.style?.align;
  if (own) return own === 'justify' ? 'left' : own;
  return cell.kind === 'number' ? 'right' : cell.kind === 'text' ? 'left' : 'center';
}

/** `merges` are those that cut the window. */
function itemsOf(brush: Brush, pane: Pane, merges: Area[]): Item[] {
  const items: Item[] = [];
  const add = (row: number, col: number, area: Area, merged: boolean) => {
    const cell = brush.read(row, col);
    const inset = brush.filter && hasFilterButton(brush.filter, row, area.right) ? FILTER_INSET : 0;
    if (cell) items.push({ cell, row, col, box: boxOf(brush, pane, area), merged, inset });
  };
  for (const merge of merges) add(merge.top, merge.left, merge, true);
  const { cols } = brush.view;
  const all = brush.source.merges;
  const single = (row: number, col: number) => add(row, col, { top: row, bottom: row, left: col, right: col }, false);
  /** Text left or right of the window that may run into it: the nearest filled cell. */
  const beside = (row: number, from: number, step: (col: number) => number) => {
    if (mergeAt(all, row, from) || hasText(brush.read(row, from))) return;
    let col = from;
    for (let reach = 0; reach < OVERFLOW_REACH; reach++) {
      const next = step(col);
      if (next === col || next < pane.minCol || next > pane.maxCol || mergeAt(all, row, next)) return;
      col = next;
      const cell = brush.read(row, col);
      if (!hasText(cell)) continue;
      if (cell?.kind === 'text' && !cell.style?.wrap) single(row, col);
      return;
    }
  };
  for (const row of pane.rows) {
    for (const col of pane.cols) if (!mergeAt(all, row, col)) single(row, col);
    beside(row, pane.cols[0], (col) => cols.prev(col));
    beside(row, pane.cols[pane.cols.length - 1], (col) => cols.next(col));
  }
  return items;
}

/** The clip of text that runs over empty neighbours; the lines it covers are noted. */
/** `covered` takes the grid lines the text runs over, as "row:col" for the line at the right of `col`. */
function runOver(brush: Brush, pane: Pane, item: Item, extra: number, align: Placed['align'], covered: Set<string>): Rect {
  const { cols } = brush.view;
  const { row, col, box } = item;
  const clip = { ...box };
  const extend = (step: (col: number) => number, needed: number, side: -1 | 1) => {
    let at = col;
    let got = 0;
    for (let reach = 0; reach < OVERFLOW_REACH && got < needed; reach++) {
      const next = step(at);
      if (next === at || next < pane.minCol || next > pane.maxCol) break;
      if (mergeAt(brush.source.merges, row, next) || hasText(brush.read(row, next))) break;
      covered.add(`${row}:${side > 0 ? at : next}`);
      got += cols.sizeOf(next);
      at = next;
    }
    clip.width += got;
    if (side < 0) clip.x -= got;
  };
  if (align !== 'left') extend((c) => cols.prev(c), align === 'right' ? extra : extra / 2, -1);
  if (align !== 'right') extend((c) => cols.next(c), align === 'left' ? extra : extra / 2, 1);
  return clip;
}

function place(brush: Brush, pane: Pane, item: Item, covered: Set<string>): Placed {
  const { cell, box } = item;
  const { font, px } = fontOf(cell.style, brush.theme.font);
  const width = (part: string) => brush.measure(font, part);
  const room = box.width - item.inset - 2 * PAD;
  const align = alignOf(cell);
  const wrap = !!cell.style?.wrap && cell.kind !== 'number';
  let lines: string[];
  let clip = box;
  if (wrap) {
    // Only from the top can what shows be laid out without the rest.
    const limit = cell.style?.vAlign === 'top' ? Math.ceil(box.height / (px * LINE_HEIGHT)) : Infinity;
    lines = linesOf(brush.measure, font, cell.text, room, limit);
  } else {
    let text = cell.text.replace(/\r?\n/g, ' ');
    const wide = width(text) - room;
    if (wide > 0 && cell.kind === 'number') text = '#'.repeat(Math.max(1, Math.floor(room / width('#'))));
    else if (wide > 0 && cell.kind === 'text' && !item.merged) clip = runOver(brush, pane, item, wide, align, covered);
    lines = [text];
  }
  return { item, font, px, lines, clip, align };
}

function gridLines(brush: Brush, pane: Pane, covered: Set<string>): void {
  const { view, theme, hair, snap } = brush;
  for (const row of pane.rows) {
    for (const col of pane.cols) {
      const box = boxOf(brush, pane, { top: row, bottom: row, left: col, right: col });
      const merge = mergeAt(brush.source.merges, row, col);
      const right = view.cols.next(col);
      const below = view.rows.next(row);
      if (!(merge && right !== col && right <= merge.right) && !covered.has(`${row}:${col}`)) {
        fill(brush, theme.gridLine, snap(box.x + box.width) - hair, box.y, hair, box.height);
      }
      if (!(merge && below !== row && below <= merge.bottom)) {
        fill(brush, theme.gridLine, box.x, snap(box.y + box.height) - hair, box.width, hair);
      }
    }
  }
}

function drawText(brush: Brush, { item, font, px, lines, clip, align }: Placed): void {
  const { ctx, theme, snap, hair } = brush;
  const { cell, box } = item;
  const style: SheetStyle | null = cell.style;
  const inner = box.width - item.inset;
  const lineHeight = px * LINE_HEIGHT;
  const height = lineHeight * lines.length;
  const vAlign = style?.vAlign ?? 'bottom';
  const top =
    vAlign === 'top' ? box.y + 2 : vAlign === 'middle' ? box.y + (box.height - height) / 2 : box.y + box.height - height - 2;
  const color = shownColor(style?.color, style?.fill, theme);
  ctx.save();
  ctx.beginPath();
  ctx.rect(snap(clip.x), snap(clip.y), snap(clip.width), snap(clip.height));
  ctx.clip();
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  if (cell.pending) ctx.globalAlpha = 0.5;
  // A wrapped text can be far taller than its cell; only the lines that reach into it are drawn.
  const first = Math.max(0, Math.floor((box.y - top) / lineHeight));
  const end = Math.min(lines.length, Math.ceil((box.y + box.height - top) / lineHeight));
  for (let i = first; i < end; i++) {
    const line = lines[i];
    const width = brush.measure(font, line);
    const x = snap(align === 'left' ? box.x + PAD : align === 'right' ? box.x + inner - PAD - width : box.x + (inner - width) / 2);
    const middle = snap(top + lineHeight * (i + 0.5));
    ctx.fillText(line, x, middle);
    if (style?.underline) fill(brush, color, x, middle + px / 2 - hair, width, hair);
    if (style?.strike) fill(brush, color, x, middle, width, hair);
  }
  ctx.restore();
}

const WIDTHS: Record<BorderLine['style'], number> = { thin: 1, medium: 2, thick: 3, double: 1, dotted: 1, dashed: 1 };
const DASHES: Partial<Record<BorderLine['style'], [number, number]>> = { dotted: [1, 1], dashed: [4, 2] };

function drawBorders(brush: Brush, { box, cell }: Item): void {
  const border = cell.style?.border;
  if (!border) return;
  for (const [side, line] of Object.entries(border) as [keyof typeof border, BorderLine][]) {
    const flat = side === 'top' || side === 'bottom';
    const color = shownColor(line.color, undefined, brush.theme);
    const width = WIDTHS[line.style];
    // The grid line of an edge is the last pixel before it.
    const at = (side === 'top' ? box.y : side === 'bottom' ? box.y + box.height : side === 'left' ? box.x : box.x + box.width) - 1;
    const from = flat ? box.x : box.y;
    const length = flat ? box.width : box.height;
    const stroke = (offset: number, start: number, size: number) =>
      flat
        ? fill(brush, color, start, at + offset, size, width)
        : fill(brush, color, at + offset, start, width, size);
    const dash = DASHES[line.style];
    if (dash) {
      for (let start = 0; start < length; start += dash[0] + dash[1]) stroke(0, from + start, Math.min(dash[0], length - start));
    } else if (line.style === 'double') {
      stroke(-1, from, length);
      stroke(1, from, length);
    } else stroke(-Math.floor(width / 2), from, length);
  }
}

export function paintCells(brush: Brush, pane: Pane): void {
  const window = {
    top: pane.rows[0],
    bottom: pane.rows[pane.rows.length - 1],
    left: pane.cols[0],
    right: pane.cols[pane.cols.length - 1],
  };
  const items = itemsOf(brush, pane, mergeIndex(brush.source.merges).within(window));
  for (const { cell, box } of items) {
    if (cell.style?.fill) fill(brush, cell.style.fill, box.x, box.y, box.width, box.height);
  }
  // Text is placed first: the lines it runs over are left out.
  const covered = new Set<string>();
  const texts = items.filter((item) => hasText(item.cell)).map((item) => place(brush, pane, item, covered));
  gridLines(brush, pane, covered);
  for (const text of texts) drawText(brush, text);
  for (const item of items) drawBorders(brush, item);
}
