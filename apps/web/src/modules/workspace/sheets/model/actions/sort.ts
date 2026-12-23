// Sorting: each row of an area gets what another row of it had. The order is given; no value is
// read for it here.
//
// The rows that change places are written cycle by cycle, from the first: each place gets what the
// next one holds then, the last one what the first held. So at any pause only the first row of one
// cycle is in memory alone. When another person changes a row after its content was taken, the place
// that got it is written again, in the transaction that writes over the row. When they delete a row,
// the cycle goes on without it.
import { overlaps } from '../mergeBoxes';
import type { Step } from '../plan';
import { full } from '../room';
import type { EntryKind, SheetMirror } from '../sheetMirror';
import { type Grids, shiftFormula } from '../shiftTokens';
import { canonical, styleId } from '../styles';
import type { Area, SheetView, StoredCell } from '../types';
import { cellRefusal } from '../validate';
import { validArea } from './format';
import { arrayAreas, inside } from './move';
import { type Context, type Planned, type Prepared, refused } from './plan';

/** A transaction takes all columns of one unit of a row, so a wider row goes in several. */
const UNIT_COLS = 40;
const UNIT_BYTES = 40_000;

/** What a place holds: its content, and the id of the style it shows. */
interface Held {
  value: StoredCell | undefined;
  style: string | undefined;
}

/** What a place holds after its write. */
interface Sent {
  value: StoredCell | null;
  style: string | null;
}

type Writes = [list: EntryKind, key: string, value: unknown][];

const sameContent = (a: StoredCell | null | undefined, b: StoredCell | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));

/** Reads places of one sheet and says what a row's content becomes in another row. */
class Places {
  readonly plain: string;

  constructor(
    private readonly context: Context,
    private readonly sheetId: string,
  ) {
    this.plain = styleId({}, (id) => context.book.raw.styles.get(id));
  }

  private get sheet(): SheetMirror {
    return this.context.book.sheet(this.sheetId) as SheetMirror;
  }

  private known(id: string | undefined) {
    return id === undefined ? undefined : this.context.book.raw.styles.get(id);
  }

  private lineStyle(row: string, col: string): string | undefined {
    const { rowProps, colProps } = this.sheet;
    return [rowProps.values.get(row)?.style, colProps.values.get(col)?.style].find((id) => this.known(id));
  }

  read(row: string, col: string): Held {
    const own = this.sheet.cellStyles.values.get(`${row}:${col}`);
    return { value: this.sheet.cells.values.get(`${row}:${col}`), style: this.known(own) ? own : this.lineStyle(row, col) };
  }

  /** The content of `from` in the row `to`: a formula as a copy there would read. */
  moved(value: StoredCell | undefined, from: string, to: string, col: string): StoredCell | null {
    if (value === undefined) return null;
    const sheet = this.sheet;
    const colNumber = sheet.cols.numberOf(col) as number;
    const at = (row: string) => ({ sheet: this.sheetId, row: sheet.rows.numberOf(row) ?? 0, col: colNumber });
    const source = at(from);
    const target = at(to);
    // A row that went meanwhile has no place to shift from.
    if (!source.row || !target.row) return value;
    const { book, views } = this.context;
    const grids: Grids = { raw: book.raw, view: (id) => views.find(id) as SheetView };
    const shift = (formula: string) => shiftFormula(formula, source, target, grids);
    if (typeof value === 'object') {
      // An array formula of a sort lies within its row, and so goes with it.
      const next = { f: shift(value.f), to: `${to}:${value.to.slice(value.to.indexOf(':') + 1)}` };
      return cellRefusal(next) ? value : next;
    }
    if (typeof value !== 'string' || !value.startsWith('=')) return value;
    const next = shift(value);
    return cellRefusal(next) ? value : next;
  }

  /** The own style that makes the place show `style`: none where its lines give it. */
  ownStyle(style: string | undefined, row: string, col: string): string | null {
    const shown = this.known(style) ?? {};
    if (canonical(shown) === canonical(this.known(this.lineStyle(row, col)) ?? {})) return null;
    if (style !== undefined) return style;
    return this.context.book.raw.styles.has(this.plain) ? this.plain : null;
  }

  present(row: string, col: string): Sent {
    const key = `${row}:${col}`;
    return { value: this.sheet.cells.values.get(key) ?? null, style: this.sheet.cellStyles.values.get(key) ?? null };
  }

  lives(row: string): boolean {
    return this.sheet.rows.numberOf(row) !== null;
  }

  liveCols(cols: readonly string[]): string[] {
    return cols.filter((col) => this.sheet.cols.numberOf(col) !== null);
  }
}

/** The steps of one cycle, over the columns of one unit: `rows[i]` gets what `rows[i + 1]` holds. */
function cycleSteps(places: Places, sheetId: string, rows: readonly string[], cols: readonly string[], gone: Set<string>): Step[] {
  /** What the first row held before it was written over, and what that is in the last place. */
  let first: { held: Map<string, Held>; moved: Map<string, StoredCell | null> } | undefined;
  /** The place written last, what it was given, from the first row or not, and what it holds since. */
  let last: { row: string; fromFirst: boolean; given: Map<string, Held>; sent: Map<string, Sent> } | undefined;
  /** The place the first row is for, unless rows are deleted meanwhile. */
  const end = rows[rows.length - 1];
  const lives = (row: string) => !gone.has(row) && places.lives(row);

  /** Writes the content and the style that are wanted and not there, and says what is there then. */
  const put = (writes: Writes, row: string, col: string, want: Partial<Sent>): Sent => {
    const now = places.present(row, col);
    const key = `${row}:${col}`;
    if (want.value !== undefined && !sameContent(want.value, now.value)) writes.push(['cells', key, want.value]);
    if (want.style !== undefined && want.style !== now.style) writes.push(['cellStyles', key, want.style]);
    return { ...now, ...want };
  };
  const read = (row: string, live: readonly string[]) => new Map(live.map((col) => [col, places.read(row, col)]));
  /** The held content of the first row, as it reads in `row`. */
  const fromFirst = (col: string, row: string): StoredCell | null => {
    const moved = first?.moved.get(col) ?? null;
    return row === end ? moved : places.moved(moved ?? undefined, end, row, col);
  };

  /** The place written last gets what `from` holds in place of what it was given. */
  const again = (writes: Writes, live: readonly string[], from: string | null, holds: Map<string, Held>) => {
    const before = last as NonNullable<typeof last>;
    for (const col of live) {
      const given = before.given.get(col);
      const found = holds.get(col);
      const sent = before.sent.get(col);
      if (!given || !found || !sent) continue;
      const now = places.present(before.row, col);
      const want: Partial<Sent> = {};
      // What they wrote into that place since is newer than what it was given, and stays.
      if (!sameContent(found.value, given.value) && sameContent(now.value, sent.value)) {
        want.value = from === null ? fromFirst(col, before.row) : places.moved(found.value, from, before.row, col);
      }
      if (found.style !== given.style && now.style === sent.style) want.style = places.ownStyle(found.style, before.row, col);
      put(writes, before.row, col, want);
    }
  };

  const units: Step[] = rows.map((row, i) => ({
    kind: 'together',
    sheet: sheetId,
    size: cols.length,
    ask() {
      const writes: Writes = [];
      if (!lives(row)) return { writes, taken: () => void gone.add(row) };
      const live = places.liveCols(cols);
      const mine = read(row, live);
      if (last) again(writes, live, row, mine);
      const keep = first ?? { held: mine, moved: new Map(live.map((col) => [col, places.moved(mine.get(col)?.value, row, end, col)])) };
      const next = rows.slice(i + 1).find(lives);
      // With no other row left, this one keeps what it has.
      const source = next !== undefined ? read(next, live) : first?.held;
      const sent = new Map<string, Sent>();
      for (const col of live) {
        const found = source?.get(col);
        if (!found) continue;
        const value = next === undefined ? fromFirst(col, row) : places.moved(found.value, next, row, col);
        sent.set(col, put(writes, row, col, { value, style: places.ownStyle(found.style, row, col) }));
      }
      return {
        writes,
        taken() {
          first = keep;
          if (source) last = { row, fromFirst: next === undefined, given: source, sent };
        },
      };
    },
  }));

  // When the rows after the place written last were deleted, it still waits for the first row.
  const close: Step = {
    kind: 'together',
    sheet: sheetId,
    size: 0,
    ask() {
      const writes: Writes = [];
      if (first && last && !last.fromFirst) again(writes, places.liveCols(cols), null, first.held);
      return { writes, taken: () => {} };
    },
  };
  return [...units, close];
}

/** The cycles of the order, each as the rows in the order they are written. */
function cyclesOf(rows: readonly string[], sorted: readonly string[]): string[][] {
  const source = new Map(rows.map((row, i) => [row, sorted[i]]));
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const start of rows) {
    const cycle: string[] = [];
    for (let row = start; !seen.has(row); row = source.get(row) as string) {
      seen.add(row);
      cycle.push(row);
    }
    if (cycle.length > 1) out.push(cycle);
  }
  return out;
}

/** The columns where a row of the cycle may have something of its own to move. */
function colsOf(context: Context, sheet: SheetMirror, rows: readonly string[], cols: readonly string[]): string[] {
  if (rows.some((row) => context.book.raw.styles.has(sheet.rowProps.values.get(row)?.style ?? ''))) return [...cols];
  const found = new Set<string>();
  for (const row of rows) {
    for (const list of [sheet.cells, sheet.cellStyles]) {
      for (const key of list.lines?.rows.get(row) ?? []) found.add(key.slice(key.indexOf(':') + 1));
    }
  }
  return cols.filter((col) => found.has(col));
}

/** The columns in parts that one transaction takes. */
function units(sheet: SheetMirror, rows: readonly string[], cols: readonly string[]): string[][] {
  const out: string[][] = [];
  let part: string[] = [];
  let bytes = 0;
  for (const col of cols) {
    let most = 0;
    for (const row of rows) {
      const value = sheet.cells.values.get(`${row}:${col}`);
      const text = typeof value === 'object' ? value.f : typeof value === 'string' ? value : '';
      // At most three bytes of UTF-8 for one unit of UTF-16.
      most = Math.max(most, text.length * 3);
    }
    if (part.length > 0 && (part.length === UNIT_COLS || bytes + most > UNIT_BYTES)) {
      out.push(part);
      part = [];
      bytes = 0;
    }
    part.push(col);
    bytes += most;
  }
  if (part.length > 0) out.push(part);
  return out;
}

function plan(context: Context, sheetId: string, rowIds: readonly string[], colIds: readonly string[], order: readonly number[]): Planned {
  const { book } = context;
  const sheet = book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  // Without the rows and columns another person deleted in the meantime.
  const rows = rowIds.filter((id) => sheet.rows.numberOf(id) !== null);
  const cols = colIds.filter((id) => sheet.cols.numberOf(id) !== null);
  if (rows.length === 0 || cols.length === 0) return refused('area');
  const box: Area = {
    top: sheet.rows.numberOf(rows[0]) as number,
    left: sheet.cols.numberOf(cols[0]) as number,
    bottom: sheet.rows.numberOf(rows[rows.length - 1]) as number,
    right: sheet.cols.numberOf(cols[cols.length - 1]) as number,
  };
  if (sheet.merges().areas.some((area) => overlaps(area, box))) return refused('merged');
  const split = (area: Area) => overlaps(area, box) && !(area.top === area.bottom && inside(area, box));
  if (arrayAreas(sheet).some(split)) return refused('arrayFormula');

  const sorted = order.map((from) => rowIds[from]).filter((id) => sheet.rows.numberOf(id) !== null);
  const places = new Places(context, sheetId);
  const steps: Step[] = [];
  /** How many entries each list has more, at the most, while the rows are written. */
  const added = { cells: 0, cellStyles: 0 };
  const most = { cells: 0, cellStyles: 0 };
  let plain = false;
  for (const cycle of cyclesOf(rows, sorted)) {
    const gone = new Set<string>();
    const used = colsOf(context, sheet, cycle, cols);
    for (let i = 0; i < cycle.length; i += 1) {
      const row = cycle[i];
      const next = cycle[(i + 1) % cycle.length];
      for (const col of used) {
        const found = places.read(next, col);
        const value = places.moved(found.value, next, row, col);
        const reason = value === null ? null : cellRefusal(value);
        if (reason) return refused(reason);
        const style = places.ownStyle(found.style, row, col);
        // The plain style is not in the table yet, and the line would show through without it.
        plain ||= found.style === undefined && places.read(row, col).style !== undefined;
        for (const [list, now] of [['cells', value], ['cellStyles', style]] as const) {
          added[list] += (now === null ? 0 : 1) - sheet[list].count(`${row}:${col}`);
          most[list] = Math.max(most[list], added[list]);
        }
      }
    }
    for (const part of units(sheet, cycle, used)) steps.push(...cycleSteps(places, sheetId, cycle, part, gone));
  }
  if (steps.length === 0) return { steps };

  const makePlain = plain && !book.raw.styles.has(places.plain);
  const reason =
    full(book, 'cells', most.cells) ??
    full(book, 'cellStyles', most.cellStyles) ??
    full(book, 'styles', makePlain ? 1 : 0);
  if (reason) return refused(reason);
  // The table is outside undo, as for every style.
  if (makePlain) {
    steps.unshift({ kind: 'work', tracked: false, items: 1, bytes: places.plain.length + 2, adds: [['styles', 1]], run: () => book.setStyle(places.plain, {}) });
  }
  return { steps, halt: () => (book.sheet(sheetId) ? null : 'sheet') };
}

export function sortRows(context: Context, sheetId: string, area: Area, order: readonly number[]): Prepared {
  const sheet = context.book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  if (!validArea(sheet, area)) return refused('area');
  const height = area.bottom - area.top + 1;
  const named = new Set(order.filter((from) => Number.isInteger(from) && from >= 0 && from < height));
  if (order.length !== height || named.size !== height) return refused('value');
  const rows = Array.from({ length: height }, (_, i) => sheet.rows.at(area.top + i) as string);
  const cols = Array.from({ length: area.right - area.left + 1 }, (_, i) => sheet.cols.at(area.left + i) as string);
  const kept = [...order];
  return { plan: () => plan(context, sheetId, rows, cols, kept) };
}
