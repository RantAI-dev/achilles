/** What one cell of a clipboard becomes in the sheet. */
import { parseInput, toStoredText } from '../calc/parseInput';
import { formulaAt } from '../clipboard/r1c1';
import type { ClipCell, ClipSource, Dropped } from '../clipboard/types';
import { shiftFormula } from '../model/shiftTokens';
import { scanFormula } from '../model/tokens';
import type { CellPosition, SheetModel, SheetView, StoredCell } from '../model/types';
import { cellRefusal } from '../model/validate';
import type { Today } from '../screen/controller';
import type { SheetText } from '../screen/types';

/**
 * Where a table comes from. `own` is our own format, `sheet` the HTML of a spreadsheet, whose cells
 * say what they are, `web` any other HTML, and `text` plain text, which reads as typed.
 */
export type Origin = 'own' | 'sheet' | 'web' | 'text';

export interface PasteContext {
  model: SheetModel;
  view: SheetView;
  text: SheetText;
  today: ReturnType<Today>;
  origin: Origin;
  /** Only values, so no formula is written. */
  values: boolean;
  source?: ClipSource;
  /**
   * The copy came from this document: where the source cell at `row:col` of the table stands now.
   * Null for a copy of another document.
   */
  stands: ((tableRow: number, tableCol: number) => CellPosition) | null;
  /** The places of the table that an array formula of the paste fills, by `row:col`. */
  covered: ReadonlySet<string>;
  /** The formulas of our own copy that had no value yet; missing for a clipboard that does not say. */
  unknown?: ReadonlySet<string>;
  /** The source row of each row of the table, where a copy of our own left hidden rows out. */
  kept?: [id: string, row: number][];
}

export interface Content {
  /** `undefined` leaves the cell as it is. */
  value: StoredCell | null | undefined;
  /** A format that typed text brought. */
  numFmt?: string;
  dropped?: Dropped;
  /** The cell is left as it is, because the value to paste was never known. */
  unknown?: boolean;
}

/** Asked before each write, so that one bad cell does not cost the paste. */
function checked(value: StoredCell | null): Content {
  const reason = value === null || value === '' ? null : cellRefusal(value);
  if (!reason) return { value };
  return { value: undefined, dropped: reason === 'textLength' ? 'text' : reason === 'value' ? 'cells' : 'formulas' };
}

const literal = (value: number | boolean | string): StoredCell => (typeof value === 'string' ? toStoredText(value) : value);

/** In place of a formula that cannot be written. */
function valueInstead({ value, text }: ClipCell): Content {
  const found = checked(value !== undefined ? literal(value) : text ? toStoredText(text) : null);
  return { ...found, dropped: 'formulas' };
}

function stable(context: PasteContext, formula: string): string | null {
  if (context.text.getSnapshot() !== 'ready') return null;
  const read = context.text.toStable(formula, context.view.id);
  if ('error' in read) return null;
  // A sheet or a place that is not here: the value says more than `#REF!`.
  return read.ok.includes('#REF!') && !formula.includes('#REF!') ? null : read.ok;
}

/** The stored formula of our own copy as it reads at `to`, or null when it cannot be told. */
function moved(context: PasteContext, cell: ClipCell, tableRow: number, tableCol: number, to: CellPosition): StoredCell | null {
  const { model, source, stands } = context;
  const held = cell.stored as string | { f: string; to: string };
  const formula = typeof held === 'object' ? held.f : held;
  if (stands) {
    const from = stands(tableRow, tableCol);
    const f = shiftFormula(formula, from, to, model);
    if (typeof held !== 'object') return f;
    const corner = arraySize(context, held.to, from);
    const view = model.view(to.sheet);
    const row = view.rowAt(Math.min(to.row + corner.down, view.rowCount));
    const col = view.colAt(Math.min(to.col + corner.along, view.colCount));
    return { f, to: `${row}:${col}` };
  }
  if (typeof held === 'object') return null;
  const scanned = scanFormula(held);
  if ('tokens' in scanned && scanned.tokens.length === 0) return held;
  if (!cell.formula || !source) return null;
  const read = stable(context, cell.formula);
  const row = context.kept?.[tableRow - 1]?.[1] ?? source.area.top + tableRow - 1;
  const from = { sheet: to.sheet, row, col: source.area.left + tableCol - 1 };
  return read === null ? null : shiftFormula(read, from, to, model);
}

/** How far the area of an array formula at `from` reaches. */
export function arraySize(context: Pick<PasteContext, 'model'>, to: string, from: CellPosition): { down: number; along: number } {
  const view = context.model.view(from.sheet);
  const [rowId, colId] = to.split(':');
  return {
    down: Math.max(0, (view.rowReach(rowId)?.through ?? from.row) - from.row),
    along: Math.max(0, (view.colReach(colId)?.through ?? from.col) - from.col),
  };
}

function ownContent(context: PasteContext, cell: ClipCell, tableRow: number, tableCol: number, to: CellPosition): Content {
  const held = cell.stored;
  const formula = typeof held === 'object' || (typeof held === 'string' && held.startsWith('='));
  if (!context.values) {
    if (held !== undefined && !formula) return checked(held);
    if (formula) {
      const written = moved(context, cell, tableRow, tableCol, to);
      return written !== null && !cellRefusal(written) ? { value: written } : valueInstead(cell);
    }
    if (context.covered.has(`${tableRow}:${tableCol}`)) return { value: null };
  }
  if (cell.value !== undefined) return checked(literal(cell.value));
  if (!formula) return { value: null };
  if (!context.unknown) return { value: null, dropped: 'formulas' };
  // A result that is an empty text is a value like any other.
  return context.unknown.has(`${tableRow}:${tableCol}`) ? { value: undefined, unknown: true } : { value: null };
}

/** A text without a value of its own: what a person who typed it would have meant. */
function typed(context: PasteContext, cell: ClipCell, to: CellPosition): Content {
  const { model, view, origin, values, today } = context;
  // The paste of a web page replaces the target's style, so its format does not say how to read the text.
  const replaced = origin === 'web' && !values;
  const numFmt = cell.style?.numFmt ?? (replaced ? undefined : view.styleAt(to.row, to.col)?.numFmt);
  const parsed = parseInput(cell.text, { locale: model.raw.locale, numFmt, today });
  if (parsed.kind === 'empty') return { value: null };
  if (parsed.kind === 'value') return { ...checked(literal(parsed.value)), numFmt: parsed.numFmt };
  // Only plain text is read as a formula.
  if (origin !== 'text' || values) return checked(toStoredText(cell.text));
  const read = stable(context, parsed.text);
  if (read !== null && !cellRefusal(read)) return { value: read };
  return valueInstead({ text: cell.text });
}

function otherContent(context: PasteContext, cell: ClipCell, to: CellPosition): Content {
  if (cell.r1c1 !== undefined && !context.values) {
    const formula = formulaAt(cell, to.row, to.col);
    const read = formula === undefined ? null : stable(context, formula);
    return read !== null && !cellRefusal(read) ? { value: read } : valueInstead(cell);
  }
  if (cell.value !== undefined) return checked(literal(cell.value));
  if (cell.text === '') return { value: null };
  return context.origin === 'sheet' ? checked(toStoredText(cell.text)) : typed(context, cell, to);
}

export function contentFor(
  context: PasteContext,
  cell: ClipCell | undefined,
  tableRow: number,
  tableCol: number,
  to: CellPosition,
): Content {
  if (!cell) return { value: null };
  return context.origin === 'own' ? ownContent(context, cell, tableRow, tableCol, to) : otherContent(context, cell, to);
}
