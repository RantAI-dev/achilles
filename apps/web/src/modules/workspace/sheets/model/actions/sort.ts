// Sorting: each row of an area gets what another row of it had. The order is given; no value is
// read for it here.
//
// A sort may stop between any two of its transactions, so none of them leaves a row that is in memory
// only. The rows of a cycle change places two at a time: the place gets what the next row holds, and
// that row, in the same transaction, what the place held. What the first row held so travels down the
// cycle and is read again where it stands, with what others changed in it meanwhile. A row too wide
// for one transaction is exchanged in parts that follow each other, so one pair at most is cut through.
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

/** A transaction takes all columns of one unit of two rows, so a wider row goes in several. */
const UNIT_COLS = 40;
/** Of one row: half of what a transaction takes, less what keys and quotes add. */
const UNIT_BYTES = 70_000;

/** What a place holds: its content, and the id of the style it shows. */
interface Held {
  value: StoredCell | undefined;
  style: string | undefined;
}

/** The entries a place has of its own. */
interface Own {
  value: StoredCell | null;
  style: string | null;
}

/** A travelling formula that could not stand in `place` as a copy: it is there as it was in `home`. */
interface Unshifted {
  place: string;
  written: StoredCell;
  base: StoredCell;
  home: string;
}

/** A cycle as it is being exchanged: `at` is where the content of its first row is by now. */
interface Cycle {
  readonly rows: readonly string[];
  at: string;
  readonly unshifted: Map<string, Unshifted>;
  /** Rows found deleted stay out, so that all parts of a row agree. */
  readonly gone: Set<string>;
}

type Read = (list: 'cells' | 'cellStyles', key: string) => unknown;

/** How often a content reads `#REF!`. */
const lost = (value: StoredCell): number => String(typeof value === 'object' ? value.f : value).split('#REF!').length;

type Writes = [list: EntryKind, key: string, value: unknown][];

const sameContent = (a: StoredCell | null | undefined, b: StoredCell | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));

/** Reads places of one sheet and says what a row's content becomes in another row. */
class Places {
  readonly plain: string;
  /** Reads an entry as it will be once what is pending is written. */
  now: Read = (list, key) => this.sheet[list].values.get(key);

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

  lineStyle(row: string, col: string): string | undefined {
    const { rowProps, colProps } = this.sheet;
    return [rowProps.values.get(row)?.style, colProps.values.get(col)?.style].find((id) => this.known(id));
  }

  read(row: string, col: string): Held {
    const { value, style } = this.own(row, col);
    return { value: value ?? undefined, style: style !== null && this.known(style) ? style : this.lineStyle(row, col) };
  }

  /** The content as it stands, in the row `to`: an array goes on ending in its own row. */
  unshifted(value: StoredCell, to: string): StoredCell {
    return typeof value === 'object' ? { f: value.f, to: `${to}:${value.to.slice(value.to.indexOf(':') + 1)}` } : value;
  }

  /** What the row `to` gets for the content of `from`: a formula as a copy there would read, if it can. */
  moved(value: StoredCell | undefined, from: string, to: string, col: string): StoredCell | null {
    return value === undefined ? null : (this.copied(value, from, to, col) ?? this.unshifted(value, to));
  }

  copied(value: StoredCell, from: string, to: string, col: string): StoredCell | null {
    const sheet = this.sheet;
    const colNumber = sheet.cols.numberOf(col) as number;
    const at = (row: string) => ({ sheet: this.sheetId, row: sheet.rows.numberOf(row) ?? 0, col: colNumber });
    const source = at(from);
    const target = at(to);
    // A row that went meanwhile has no place to shift from.
    if (!source.row || !target.row) return null;
    const { book, views } = this.context;
    const grids: Grids = { raw: book.raw, view: (id) => views.find(id) as SheetView };
    const shift = (formula: string) => shiftFormula(formula, source, target, grids);
    if (typeof value === 'object') {
      // An array formula of a sort lies within its row, and so goes with it.
      const next = { f: shift(value.f), to: `${to}:${value.to.slice(value.to.indexOf(':') + 1)}` };
      return cellRefusal(next) ? null : next;
    }
    if (typeof value !== 'string' || !value.startsWith('=')) return value;
    const next = shift(value);
    return cellRefusal(next) ? null : next;
  }

  /** The own style that makes the place show `style`: none where its lines give it. */
  ownStyle(style: string | undefined, row: string, col: string): string | null {
    const shown = this.known(style) ?? {};
    if (canonical(shown) === canonical(this.known(this.lineStyle(row, col)) ?? {})) return null;
    if (style !== undefined) return style;
    return this.context.book.raw.styles.has(this.plain) ? this.plain : null;
  }

  own(row: string, col: string): Own {
    const key = `${row}:${col}`;
    return { value: (this.now('cells', key) as StoredCell | undefined) ?? null, style: (this.now('cellStyles', key) as string | undefined) ?? null };
  }

  lives(row: string): boolean {
    return this.sheet.rows.numberOf(row) !== null;
  }

  liveCols(cols: readonly string[]): string[] {
    return cols.filter((col) => this.sheet.cols.numberOf(col) !== null);
  }
}

/**
 * One exchange over the columns of one unit: the place `cycle.at` gets what the row `i` of the cycle
 * holds, and that row what travels. After the `final` unit of a row the travelling content is there.
 */
function exchange(places: Places, sheetId: string, cycle: Cycle, i: number, cols: readonly string[], final: boolean): Step {
  const lives = (row: string) => !cycle.gone.has(row) && places.lives(row);
  return {
    kind: 'together',
    sheet: sheetId,
    size: cols.length,
    ask(now) {
      places.now = now;
      const from = cycle.at;
      const to = cycle.rows[i];
      const [hasFrom, hasTo] = [lives(from), lives(to)];
      const writes: Writes = [];
      const unshifted: [col: string, held: Unshifted | null][] = [];
      /** Writes the content and the style that are not there yet. */
      const put = (row: string, col: string, value: StoredCell | null, style: string | null) => {
        const own = places.own(row, col);
        if (!sameContent(value, own.value)) writes.push(['cells', `${row}:${col}`, value]);
        if (style !== own.style) writes.push(['cellStyles', `${row}:${col}`, style]);
      };
      // With no row left after this one, the travelling content ends here.
      const last = !cycle.rows.slice(i + 1).some(lives);
      for (const col of hasFrom && hasTo ? places.liveCols(cols) : []) {
        const travels = places.read(from, col);
        const found = places.read(to, col);
        put(from, col, places.moved(found.value, to, from, col), places.ownStyle(found.style, from, col));

        // A travelling formula is copied from the row it was last whole in, not from copy to copy.
        const held = cycle.unshifted.get(col);
        const whole = held?.place === from && sameContent(held.written, travels.value) ? held : undefined;
        const base = whole?.base ?? travels.value;
        const home = whole?.home ?? from;
        let value: StoredCell | null = null;
        let kept: Unshifted | null = null;
        if (base !== undefined) {
          const copy = places.copied(base, home, to, col);
          if (copy !== null && (last || lost(copy) <= lost(base))) value = copy;
          else {
            value = places.unshifted(base, to);
            kept = { place: to, written: value, base, home };
          }
        }
        if (whole || kept) unshifted.push([col, kept]);
        put(to, col, value, places.ownStyle(travels.style, to, col));
      }
      return {
        writes,
        taken() {
          if (!hasFrom) cycle.gone.add(from);
          if (!hasTo) cycle.gone.add(to);
          for (const [col, held] of unshifted) {
            if (held) cycle.unshifted.set(col, held);
            else cycle.unshifted.delete(col);
          }
          if (final && hasTo) cycle.at = to;
        },
      };
    },
  };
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
    const used = colsOf(context, sheet, cycle, cols);
    /** By column: a place shows no style at all, and a place has a line that would give it one. */
    const bare = new Set<string>();
    const lined = new Set<string>();
    for (let i = 0; i < cycle.length; i += 1) {
      const row = cycle[i];
      const next = cycle[(i + 1) % cycle.length];
      for (const col of used) {
        const found = places.read(next, col);
        const value = places.moved(found.value, next, row, col);
        const reason = value === null ? null : cellRefusal(value);
        if (reason) return refused(reason);
        const style = places.ownStyle(found.style, row, col);
        if (found.style === undefined) bare.add(col);
        if (places.lineStyle(row, col) !== undefined) lined.add(col);
        for (const [list, now] of [['cells', value], ['cellStyles', style]] as const) {
          added[list] += (now === null ? 0 : 1) - sheet[list].count(`${row}:${col}`);
          most[list] = Math.max(most[list], added[list]);
        }
      }
    }
    // The plain style is not in the table yet, and a line would show through without it, also on the way.
    plain ||= [...bare].some((col) => lined.has(col));
    const state: Cycle = { rows: cycle, at: cycle[0], unshifted: new Map(), gone: new Set() };
    const parts = units(sheet, cycle, used);
    for (let i = 1; i < cycle.length; i += 1) {
      steps.push(...parts.map((part, at) => exchange(places, sheetId, state, i, part, at === parts.length - 1)));
    }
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
