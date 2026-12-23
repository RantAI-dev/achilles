import { toLf } from './cellText';
import { MAX_INPUT } from './limits';
import { styleToCss } from './styleCss';
import type { ClipCell, ClipTable } from './types';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replaceAll('\0', '').replace(/[&<>"']/g, (c) => ENTITIES[c]);
const attribute = (name: string, value: string) => ` ${name}="${escapeHtml(value)}"`;
/** Keeps Excel from splitting a cell with line breaks into several rows. */
const BREAK = '<br style="mso-data-placement:same-cell">';

/** The value as Google Sheets (`data-sheets-*`) and Excel (`x:*`) read it, apart from the shown text. */
function valueAttributes({ value, style }: ClipCell): string {
  const sheets = (json: object) => attribute('data-sheets-value', JSON.stringify(json));
  if (typeof value === 'boolean') {
    return sheets({ 1: 4, 4: value ? 1 : 0 }) + attribute('x:bool', value ? 'TRUE' : 'FALSE');
  }
  if (typeof value === 'string') return sheets({ 1: 2, 2: value }) + ' x:str';
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const format = style?.numFmt
    ? attribute('data-sheets-numberformat', JSON.stringify({ 1: 2, 2: style.numFmt, 3: 1 }))
    : '';
  return sheets({ 1: 3, 3: value }) + format + attribute('x:num', String(value));
}

function cellHtml(cell: ClipCell | undefined, span: string): string {
  if (!cell) return `<td${span}></td>`;
  const text = toLf(cell.text);
  const css = cell.style ? styleToCss(cell.style) : [];
  // Without this a reader shows runs of spaces as one.
  if (!cell.style?.wrap && /^ | $| {2}|\t| \n|\n /.test(text)) css.push('white-space:pre');
  const style = css.length ? attribute('style', css.join(';')) : '';
  // A reader shows no line after a last break, so a text that ends in one needs one more.
  const shown = text.split('\n').map(escapeHtml).join(BREAK) + (text.endsWith('\n') ? BREAK : '');
  return `<td${span}${style}${valueAttributes(cell)}>${shown}</td>`;
}

/** Positions that a merge hides, and the span of each merge's first cell. */
function spans({ merges, rows, cols }: ClipTable) {
  const covered = new Set<string>();
  const anchors = new Map<string, string>();
  for (const { top, left, bottom, right } of merges) {
    const down = Math.min(bottom, rows);
    const across = Math.min(right, cols);
    anchors.set(`${top}:${left}`, (across > left ? ` colspan="${across - left + 1}"` : '')
      + (down > top ? ` rowspan="${down - top + 1}"` : ''));
    for (let row = top; row <= down; row += 1) {
      for (let col = left; col <= across; col += 1) if (row !== top || col !== left) covered.add(`${row}:${col}`);
    }
  }
  return { covered, anchors };
}

/** What a cell and a row take at least. */
const EMPTY_CELL = '<td></td>'.length;
const EMPTY_ROW = '<tr></tr>'.length;

/**
 * Writes every row and column of the table, so the caller cuts a copy of whole rows or columns to the
 * cells in use. Empty where the HTML would be longer than `readHtml` reads.
 */
export function toHtml(table: ClipTable): string {
  const { rows, cols, cells, colSizes } = table;
  const { covered, anchors } = spans(table);
  if ((rows * cols - covered.size) * EMPTY_CELL + rows * EMPTY_ROW > MAX_INPUT) return '';
  const out: string[] = [];
  let length = 0;
  const push = (part: string) => {
    out.push(part);
    length += part.length;
  };
  push('<html xmlns:x="urn:schemas-microsoft-com:office:excel"><body><table style="border-collapse:collapse">');
  if (colSizes?.some((size) => size !== undefined)) {
    push('<colgroup>');
    for (let col = 0; col < cols; col += 1) {
      const size = colSizes[col];
      push(Number.isFinite(size) ? `<col width="${size}" style="width:${size}px">` : '<col>');
    }
    push('</colgroup>');
  }
  push('<tbody>');
  for (let row = 1; row <= rows; row += 1) {
    push('<tr>');
    for (let col = 1; col <= cols; col += 1) {
      const key = `${row}:${col}`;
      if (!covered.has(key)) push(cellHtml(cells.get(key), anchors.get(key) ?? ''));
      if (length > MAX_INPUT) return '';
    }
    push('</tr>');
  }
  push('</tbody></table></body></html>');
  return length > MAX_INPUT ? '' : out.join('');
}
