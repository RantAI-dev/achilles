import { cutText } from './cellText';
import { readDeclarations, type Declarations, type StyleSheet } from './css';
import { cellText, spaceOf } from './htmlText';
import { MAX_FORMULA, MAX_TEXT } from './limits';
import { styleFromCss } from './styles';
import type { ClipCell, Dropped } from './types';

export interface CellContext {
  sheet: StyleSheet;
  /** The clipboard is Excel's, where `white-space: normal` means wrap. */
  excel: boolean;
  dropped: Set<Dropped>;
}

/** `<font size>` 1 to 7 in points. */
const FONT_SIZES = [7.5, 10, 12, 13.5, 18, 24, 36];

function addDecoration(into: Declarations, line: string): void {
  into.set('text-decoration-line', `${into.get('text-decoration-line') ?? ''} ${line}`.trim());
}

const TAGS: Record<string, (into: Declarations) => void> = {
  B: (d) => d.set('font-weight', 'bold'),
  STRONG: (d) => d.set('font-weight', 'bold'),
  I: (d) => d.set('font-style', 'italic'),
  EM: (d) => d.set('font-style', 'italic'),
  U: (d) => addDecoration(d, 'underline'),
  INS: (d) => addDecoration(d, 'underline'),
  S: (d) => addDecoration(d, 'line-through'),
  STRIKE: (d) => addDecoration(d, 'line-through'),
  DEL: (d) => addDecoration(d, 'line-through'),
};

/** The attributes that styled a table before CSS did. */
function attributes(element: Element, into: Declarations): void {
  const map = [['bgcolor', 'background-color'], ['align', 'text-align'], ['valign', 'vertical-align']];
  for (const [name, property] of map) {
    const value = element.getAttribute(name);
    if (value) into.set(property, value);
  }
  if (element.tagName.toUpperCase() !== 'FONT') return;
  const color = element.getAttribute('color');
  if (color) into.set('color', color);
  const face = element.getAttribute('face');
  if (face) into.set('font-family', face);
  const size = FONT_SIZES[Number(element.getAttribute('size')) - 1];
  if (size) into.set('font-size', `${size}pt`);
}

function rules(element: Element, sheet: StyleSheet, into: Declarations): void {
  const classes = element.getAttribute('class');
  if (classes) {
    // Between two classes the one later in the stylesheet wins, not the one later in the attribute.
    const taken = new Map<string, number>();
    for (const name of new Set(classes.split(/\s+/))) {
      for (const [property, value] of sheet.classes.get(name) ?? []) {
        const rank = sheet.ranks.get(name)?.get(property) ?? 0;
        if (rank < (taken.get(property) ?? 0)) continue;
        taken.set(property, rank);
        into.set(property, value);
      }
    }
  }
  const style = element.getAttribute('style');
  if (style) readDeclarations(style, into);
}

/** The only element inside, when there is no text beside it. */
function wrapper(element: Element): Element | null {
  let only: Element | null = null;
  for (let node = element.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1) {
      if (only) return null;
      only = node as Element;
    } else if (node.nodeType === 3 && (node as Text).data.trim()) return null;
  }
  return only;
}

/** What a row gives each of its cells. Read once per row: its attributes can be as long as the input. */
export function rowDeclarations(row: Element, sheet: StyleSheet): Declarations {
  const into: Declarations = new Map();
  attributes(row, into);
  rules(row, sheet, into);
  return into;
}

/** The style of the cell: what CSS gives it, and what an element around its whole content adds. */
function declarationsOf(td: Element, row: Declarations, sheet: StyleSheet): Declarations {
  const into: Declarations = new Map(row);
  if (td.tagName.toUpperCase() === 'TH' && !into.has('font-weight')) into.set('font-weight', 'bold');
  attributes(td, into);
  for (const [property, value] of sheet.cell) into.set(property, value);
  rules(td, sheet, into);
  for (let element = wrapper(td); element; element = wrapper(element)) {
    TAGS[element.tagName.toUpperCase()]?.(into);
    attributes(element, into);
    rules(element, sheet, into);
  }
  return into;
}

/** A value of JSON that came from outside: only the own field of the type it names. */
function sheetsJson(element: Element, name: string): Record<string, unknown> | null {
  const written = element.getAttribute(name);
  if (!written) return null;
  try {
    const json: unknown = JSON.parse(written);
    return typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const field = (json: Record<string, unknown>, key: string) => (Object.hasOwn(json, key) ? json[key] : undefined);
const finite = (text: string | null): number | undefined =>
  text?.trim() && Number.isFinite(Number(text)) ? Number(text) : undefined;

/** `sdnum` is a language, for some cells a second one, then the format, which may hold `;`. */
function libreFormat(sdnum: string): string {
  const parts = sdnum.split(';');
  return parts.slice(parts.length > 2 && /^\d+$/.test(parts[1]) ? 2 : 1).join(';');
}

function valueOf(td: Element, text: string): ClipCell['value'] {
  const sheets = sheetsJson(td, 'data-sheets-value');
  if (sheets) {
    const type = field(sheets, '1');
    const value = field(sheets, String(type));
    // An empty text is an empty cell, so it is no value.
    if (type === 2 && typeof value === 'string' && value.length <= MAX_TEXT) return value || undefined;
    if (type === 3 && Number.isFinite(value)) return value as number;
    if (type === 4 && (value === 0 || value === 1 || typeof value === 'boolean')) return Boolean(value);
    return undefined;
  }
  if (td.hasAttribute('x:bool')) return td.getAttribute('x:bool')?.toUpperCase() === 'TRUE';
  if (td.hasAttribute('x:str')) return td.getAttribute('x:str') || text || undefined;
  if (td.hasAttribute('x:num')) return finite(td.getAttribute('x:num') || text);
  const libre = finite(td.getAttribute('sdval'));
  if (libre === undefined) return undefined;
  return libreFormat(td.getAttribute('sdnum') ?? '').toUpperCase() === 'BOOLEAN' ? libre !== 0 : libre;
}

/** The number format that the application's own attribute names, over the one of the CSS. */
function formatOf(td: Element): string | undefined {
  const sheets = sheetsJson(td, 'data-sheets-numberformat');
  if (sheets) {
    const pattern = field(sheets, '2');
    return typeof pattern === 'string' ? pattern : undefined;
  }
  const sdnum = td.getAttribute('sdnum');
  if (!sdnum) return undefined;
  const format = libreFormat(sdnum);
  return format.toUpperCase() === 'BOOLEAN' ? undefined : format;
}

/** What a `<td>` holds, or `null` for a cell with nothing in it. */
export function readCell(td: Element, row: Declarations, { sheet, excel, dropped }: CellContext): ClipCell | null {
  const declarations = declarationsOf(td, row, sheet);
  const format = formatOf(td);
  // As a CSS string, so that it takes the same path and limits as the other formats.
  if (format !== undefined) declarations.set('mso-number-format', `"${format.replace(/[\\"]/g, '\\$&')}"`);

  const text = cellText(td, spaceOf(declarations.get('white-space'), 'collapse'), dropped);
  const cell: ClipCell = { text };
  const value = valueOf(td, text);
  if (typeof value === 'string' && value.length > MAX_TEXT) {
    dropped.add('text');
    cell.value = cutText(value, MAX_TEXT);
  } else if (value !== undefined) cell.value = value;
  const formula = td.getAttribute('data-sheets-formula');
  if (formula?.startsWith('=') && formula.length <= MAX_FORMULA) cell.r1c1 = formula;
  else if (formula || td.hasAttribute('x:fmla')) dropped.add('formulas');
  const style = styleFromCss(declarations, { normalWraps: excel });
  if (style) cell.style = style;
  return text || style || cell.value !== undefined || cell.r1c1 ? cell : null;
}
