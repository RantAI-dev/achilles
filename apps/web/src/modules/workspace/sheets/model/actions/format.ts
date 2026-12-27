// Styles of cells and of whole rows and columns.
import { MAX_CELL_STYLES } from '../limits';
import type { Step, Write } from '../plan';
import { full } from '../room';
import type { SheetMirror } from '../sheetMirror';
import { canonical, changeAllowed, mergeStyle, styleId } from '../styles';
import type { Area, AxisProps, SheetStyle, StyleChange } from '../types';
import { type Context, type Planned, type Prepared, refused, within } from './plan';

/** What an action does to the style of a line, and to what a cell shows. */
interface Restyle {
  line(present: SheetStyle): SheetStyle | undefined;
  cell(present: SheetStyle): SheetStyle;
  /** Only cells that show a style can change: the empty ones need not be visited. */
  onlyStyled: boolean;
}

export function validArea(sheet: SheetMirror, { top, left, bottom, right }: Area): boolean {
  const { rows, cols } = sheet;
  return within(top, rows.count) && within(bottom, rows.count) && within(left, cols.count) && within(right, cols.count) && top <= bottom && left <= right;
}

/** Rows and columns that are chosen together: the areas with one span of columns. */
interface Target {
  rows: string[];
  cols: string[];
  /** Every column is in the area, so its rows are whole rows; and likewise. */
  wholeRows: boolean;
  wholeCols: boolean;
}

/** The new styles of one action, and the writes that make them. */
class Writes {
  private readonly made = new Map<string, string>();
  readonly styles = new Map<string, SheetStyle>();
  readonly rowProps: Write[] = [];
  readonly colProps: Write[] = [];
  readonly cellStyles: Write[] = [];

  constructor(private readonly table: ReadonlyMap<string, SheetStyle>) {}

  /** The id of a style, new to the table or not. */
  id(style: SheetStyle): string {
    const text = canonical(style);
    let id = this.made.get(text);
    if (id === undefined) {
      id = styleId(style, (held) => this.table.get(held) ?? this.styles.get(held));
      this.made.set(text, id);
      if (!this.table.has(id)) this.styles.set(id, style);
    }
    return id;
  }
}

/** The rows of the areas with one span of columns, each row once. */
interface Span {
  left: number;
  right: number;
  rows: Set<number>;
}

function spansOf(areas: readonly Area[]): Span[] {
  const spans = new Map<string, Span>();
  for (const { top, left, bottom, right } of areas) {
    const key = `${left}:${right}`;
    let span = spans.get(key);
    if (!span) spans.set(key, (span = { left, right, rows: new Set() }));
    for (let row = top; row <= bottom; row += 1) span.rows.add(row);
  }
  return [...spans.values()];
}

/** The cells of the spans, one that several hold counted once. */
function cellsOf(spans: readonly Span[]): number {
  /** The last column counted of each row: the spans come in the order of their first columns. */
  const counted = new Map<number, number>();
  let cells = 0;
  for (const { left, right, rows } of [...spans].sort((a, b) => a.left - b.left)) {
    for (const row of rows) {
      const from = Math.max(left - 1, counted.get(row) ?? 0);
      if (right <= from) continue;
      cells += right - from;
      counted.set(row, right);
    }
  }
  return cells;
}

const restyleSteps = (context: Context, sheetId: string, area: Area | readonly Area[], restyle: Restyle): Prepared => {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  const areas = 'top' in area ? [area] : area;
  if (!areas.every((one) => validArea(sheet, one))) return refused('area');
  const spans = spansOf(areas);
  const wholeRows = ({ left, right }: Span) => left === 1 && right === sheet.cols.count;
  const wholeCols = ({ rows }: Span) => rows.size === sheet.rows.count;
  if (!restyle.onlyStyled && cellsOf(spans.filter((span) => !wholeRows(span) && !wholeCols(span))) > MAX_CELL_STYLES) {
    return refused('cellStyles');
  }
  const targets = spans.map((span): Target => ({
    rows: Array.from(span.rows, (row) => sheet.rows.at(row) as string),
    cols: Array.from({ length: span.right - span.left + 1 }, (_, i) => sheet.cols.at(span.left + i) as string),
    wholeRows: wholeRows(span),
    wholeCols: wholeCols(span),
  }));
  return { plan: () => plan(context, sheetId, targets, restyle) };
};

function plan({ book }: Context, sheetId: string, chosen: readonly Target[], restyle: Restyle): Planned {
  const sheet = book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  const table = book.raw.styles;
  const known = (id: string | undefined): SheetStyle | undefined => (id === undefined ? undefined : table.get(id));
  const out = new Writes(table);

  const targets = chosen.map((target) => ({
    ...target,
    rows: target.rows.filter((id) => sheet.rows.numberOf(id) !== null),
    cols: target.cols.filter((id) => sheet.cols.numberOf(id) !== null),
  }));
  const lineStyle = (axis: 'rowProps' | 'colProps', id: string) => known(sheet[axis].values.get(id)?.style);

  // Whole columns, also when the whole sheet is chosen; else whole rows.
  const newLines = new Map<string, SheetStyle | undefined>();
  const restyleLine = (axis: 'rowProps' | 'colProps', id: string) => {
    if (newLines.has(`${axis}/${id}`)) return;
    const old = sheet[axis].values.get(id);
    const present = known(old?.style);
    const next = restyle.line(present ?? {});
    const style = next && Object.keys(next).length > 0 ? out.id(next) : undefined;
    newLines.set(`${axis}/${id}`, style === undefined ? undefined : next);
    if (style === old?.style || (style === undefined && present === undefined)) return;
    const props: AxisProps = { ...old };
    if (style === undefined) delete props.style;
    else props.style = style;
    out[axis].push([id, Object.keys(props).length > 0 ? props : null]);
  };
  // The lines of every target first, so that a cell is judged with all of them changed.
  for (const { rows, cols, wholeRows, wholeCols } of targets) {
    if (wholeCols) {
      for (const col of cols) restyleLine('colProps', col);
      if (wholeRows) for (const row of rows) if (lineStyle('rowProps', row)) restyleLine('rowProps', row);
    } else if (wholeRows) {
      for (const row of rows) restyleLine('rowProps', row);
    }
  }

  const after = (axis: 'rowProps' | 'colProps', id: string) =>
    newLines.has(`${axis}/${id}`) ? newLines.get(`${axis}/${id}`) : lineStyle(axis, id);
  const seen = new Set<string>();
  /** Writes the own style a cell needs to show what it showed with the change. */
  const restyleCell = (rowId: string, colId: string): boolean => {
    const key = `${rowId}:${colId}`;
    if (seen.has(key)) return true;
    seen.add(key);
    const oldId = sheet.cellStyles.values.get(key);
    const present = known(oldId) ?? lineStyle('rowProps', rowId) ?? lineStyle('colProps', colId);
    const next = restyle.cell(present ?? {});
    const inherited = after('rowProps', rowId) ?? after('colProps', colId) ?? {};
    const id = canonical(next) === canonical(inherited) ? null : out.id(next);
    if (id === null ? oldId !== undefined : id !== oldId) out.cellStyles.push([key, id]);
    return out.cellStyles.length <= MAX_CELL_STYLES;
  };

  const visit = (target: Target): boolean => {
    const { rows, cols } = target;
    const rowSet = new Set(rows);
    const colSet = new Set(cols);
    const whole = target.wholeRows || target.wholeCols;
    if (!whole && !restyle.onlyStyled) {
      return rows.every((row) => cols.every((col) => restyleCell(row, col)));
    }
    // Cells of the area with an own style.
    for (const [rowId, keys] of sheet.cellStyles.lines?.rows ?? []) {
      if (!rowSet.has(rowId)) continue;
      for (const key of keys) {
        const colId = key.slice(key.indexOf(':') + 1);
        if (colSet.has(colId) && !restyleCell(rowId, colId)) return false;
      }
    }
    // Where a line of the area crosses a styled line, the two styles meet in the cell.
    const styled = (axis: 'rowProps' | 'colProps', inArea: (id: string) => boolean) =>
      [...sheet[axis].values].filter(([id, props]) => inArea(id) && known(props.style)).map(([id]) => id);
    if (target.wholeCols && target.wholeRows) return true;
    const styledCols = styled('colProps', (id) => (target.wholeRows ? sheet.cols.numberOf(id) !== null : colSet.has(id)));
    const styledRows = styled('rowProps', (id) => (target.wholeCols ? sheet.rows.numberOf(id) !== null : rowSet.has(id)));
    if (target.wholeRows) return rows.every((row) => styledCols.every((col) => restyleCell(row, col)));
    if (target.wholeCols) return styledRows.every((row) => cols.every((col) => restyleCell(row, col)));
    return (
      styledRows.every((row) => cols.every((col) => restyleCell(row, col))) &&
      styledCols.every((col) => rows.every((row) => restyleCell(row, col)))
    );
  };
  if (!targets.every(visit)) return refused('cellStyles');

  const added = (list: 'rowProps' | 'colProps' | 'cellStyles', writes: Write[]) =>
    writes.reduce((sum, [key, value]) => sum + (value === null ? 0 : 1) - sheet[list].count(key), 0);
  const reason =
    full(book, 'styles', out.styles.size) ??
    full(book, 'props', added('rowProps', out.rowProps) + added('colProps', out.colProps)) ??
    full(book, 'cellStyles', added('cellStyles', out.cellStyles));
  if (reason) return refused(reason);

  // What clears a key goes first, so that the list never holds more than it does in the end.
  for (const writes of [out.rowProps, out.colProps, out.cellStyles]) {
    writes.sort(([, a], [, b]) => Number(a !== null) - Number(b !== null));
  }

  // The table is outside undo: an id that undo or another writer points at stays.
  const steps: Step[] = [...out.styles].map(([id, style]) => ({
    kind: 'work',
    tracked: false,
    items: 1,
    bytes: canonical(style).length + id.length,
    adds: [['styles', 1]],
    run: () => book.setStyle(id, style),
  }));
  steps.push(
    { kind: 'entries', sheet: sheetId, list: 'rowProps', writes: out.rowProps },
    { kind: 'entries', sheet: sheetId, list: 'colProps', writes: out.colProps },
    { kind: 'entries', sheet: sheetId, list: 'cellStyles', writes: out.cellStyles },
  );
  return { steps };
}

export function setStyle(context: Context, sheetId: string, area: Area | readonly Area[], change: StyleChange): Prepared {
  if (!changeAllowed(change)) return refused('value');
  return restyleSteps(context, sheetId, area, {
    line: (present) => mergeStyle(present, change),
    cell: (present) => mergeStyle(present, change),
    onlyStyled: false,
  });
}

export function clearFormat(context: Context, sheetId: string, area: Area | readonly Area[]): Prepared {
  return restyleSteps(context, sheetId, area, { line: () => undefined, cell: () => ({}), onlyStyled: true });
}
