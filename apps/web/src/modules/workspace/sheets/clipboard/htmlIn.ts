import { cutText } from './cellText';
import { emptyStyleSheet, readDeclarations, readStyleSheet, type Declarations, type StyleSheet } from './css';
import { readCell, rowDeclarations, type CellContext } from './htmlCell';
import { isHidden } from './htmlText';
import { createGrid, placeTable, type TableSource } from './htmlGrid';
import { MAX_INPUT, MAX_SIZE_PX } from './limits';
import type { ClipCell, ClipTable, Dropped } from './types';

const tagOf = (element: Element) => element.tagName.toUpperCase();

/** The elements under `root` that `wanted` names, in order, without looking inside them or a table. */
function find(root: Element, wanted: (tag: string) => boolean): Element[] {
  const found: Element[] = [];
  const stack: Element[] = [];
  const enter = (element: Element) => {
    for (let child = element.lastElementChild; child; child = child.previousElementSibling) stack.push(child);
  };
  enter(root);
  for (let element = stack.pop(); element; element = stack.pop()) {
    if (isHidden(element)) continue;
    const tag = tagOf(element);
    if (wanted(tag)) found.push(element);
    else if (tag !== 'TABLE') enter(element);
  }
  return found;
}

function childrenOf(element: Element, ...tags: string[]): Element[] {
  const found: Element[] = [];
  for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
    if (tags.includes(tagOf(child)) && !isHidden(child)) found.push(child);
  }
  return found;
}

const WIDTH = /^(\d{1,6}(?:\.\d{1,6})?)(pt|px)$/;

/** Column widths in pixels, from `<col>` or, as LibreOffice writes them, `<colgroup>`. */
function widths(table: Element, cols: number): (number | undefined)[] | undefined {
  const sizes: (number | undefined)[] = [];
  const columns = find(table, (tag) => tag === 'COL' || tag === 'COLGROUP').flatMap((element) => {
    const inner = tagOf(element) === 'COLGROUP' ? childrenOf(element, 'COL') : [];
    return inner.length ? inner : [element];
  });
  for (const column of columns) {
    const style = column.getAttribute('style');
    const css = WIDTH.exec(style ? readDeclarations(style).get('width') ?? '' : '');
    const pixels = css ? Number(css[1]) * (css[2] === 'pt' ? 4 / 3 : 1) : Number(column.getAttribute('width') || NaN);
    const rounded = Math.round(pixels);
    const size = rounded > 0 && rounded <= MAX_SIZE_PX ? rounded : undefined;
    const span = Math.min(Number.parseInt(column.getAttribute('span') ?? '', 10) || 1, cols - sizes.length);
    for (let i = 0; i < span; i += 1) sizes.push(size);
  }
  return sizes.some((size) => size !== undefined) ? sizes : undefined;
}

const spanOf = (cell: Element, name: string) => {
  const value = Number.parseInt(cell.getAttribute(name) ?? '', 10);
  return Number.isNaN(value) || value < 0 ? 1 : value;
};

function sourceOf(table: Element, context: CellContext): TableSource<Element> {
  const rows = find(table, (tag) => tag === 'TR');
  let styled: { row: number; declarations: Declarations } | undefined;
  return {
    rows: rows.length,
    group: (row) => rows[row].parentNode,
    cells: (row) => childrenOf(rows[row], 'TD', 'TH'),
    span: (cell) => ({ across: spanOf(cell, 'colspan'), down: spanOf(cell, 'rowspan') }),
    read: (cell, _index, row) => {
      if (styled?.row !== row) styled = { row, declarations: rowDeclarations(rows[row], context.sheet) };
      return readCell(cell, styled.declarations, context);
    },
  };
}

/** Google Sheets writes its grid lines on every cell. */
function withoutGridLines(sheet: StyleSheet): StyleSheet {
  const grid = readDeclarations('border:1px solid #cccccc');
  const same = [...grid].every(([name, value]) => sheet.cell.get(name)?.toLowerCase() === value);
  if (same) for (const name of grid.keys()) sheet.cell.delete(name);
  return sheet;
}

/** The tables of HTML from a clipboard, one below the other, or `null` when it holds none. */
export function readHtml(html: string): ClipTable | null {
  const dropped = new Set<Dropped>();
  if (html.length > MAX_INPUT) dropped.add('size');
  // Parsing this way runs no script and loads nothing.
  const document = new DOMParser().parseFromString(cutText(html, MAX_INPUT), 'text/html');
  const root = document.documentElement;
  if (!root) return null;
  const sheet = emptyStyleSheet();
  for (const style of document.querySelectorAll('style')) readStyleSheet(style.textContent ?? '', sheet);
  const context: CellContext = {
    sheet: withoutGridLines(sheet),
    excel: html.includes('urn:schemas-microsoft-com:office:excel') && !html.includes('data-sheets-'),
    dropped,
  };

  const grid = createGrid<ClipCell>(dropped);
  const tables = find(root, (tag) => tag === 'TABLE');
  let colSizes: ClipTable['colSizes'];
  for (const table of tables) {
    placeTable(grid, sourceOf(table, context));
    if (table === tables[0]) colSizes = widths(table, grid.cols);
  }
  if (!grid.rows) return null;
  return {
    rows: grid.rows, cols: Math.max(grid.cols, 1), cells: grid.cells, merges: grid.merges,
    ...(colSizes ? { colSizes } : {}),
    ...(dropped.size ? { dropped: [...dropped] } : {}),
  };
}
