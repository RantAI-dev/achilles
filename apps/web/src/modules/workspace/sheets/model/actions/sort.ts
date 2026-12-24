// Sorting: each row of an area gets what another row of it had. The order is given; no value is
// read for it here.
//
// A sort may stop between any two of its transactions, so none of them leaves a row that is in memory
// only. The rows of a cycle change places two at a time: the place gets what the next row holds, and
// that row, in the same transaction, what the place held. What the first row held so travels down the
// cycle and is read again where it stands, with what others changed in it meanwhile. Which columns
// an exchange takes, and how many fit a transaction, is found at its turn. A pair too wide for one
// goes on in the next, before any other pair, so one pair at most is cut through.
import { overlaps } from '../mergeBoxes';
import type { Group, Step } from '../plan';
import { full } from '../room';
import type { SheetMirror } from '../sheetMirror';
import { type Grids, positionsOf, shiftFormula } from '../shiftTokens';
import { canonical, styleId } from '../styles';
import { mapTokens, scanFormula, type Token } from '../tokens';
import type { Area, SheetStyle, SheetView, StoredCell } from '../types';
import { cellRefusal } from '../validate';
import { validArea } from './format';
import { arrayAreas, inside } from './move';
import { type Context, type Planned, type Prepared, refused } from './plan';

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
  /** The columns the last exchange wrote: what travels may hold something there that is still pending. */
  written: ReadonlySet<string>;
}

type Read = (list: 'cells' | 'cellStyles', key: string) => unknown;

const sameContent = (a: StoredCell | null | undefined, b: StoredCell | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));

/** Reads places of one sheet and says what a row's content becomes in another row. */
class Places {
  readonly plain: string;
  /** Whether this sort puts the plain style into the table, before it writes a place. */
  makesPlain = false;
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

  private known(id: string | undefined): SheetStyle | undefined {
    if (id === undefined) return undefined;
    // In the first transaction the plain style is not in the table yet, and what has it passes on.
    return this.context.book.raw.styles.get(id) ?? (this.makesPlain && id === this.plain ? {} : undefined);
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
    return this.makesPlain || this.context.book.raw.styles.has(this.plain) ? this.plain : null;
  }

  /** Whether a reference of the formula that reads a cell would read an error in the row `to`. */
  breaks(value: StoredCell, from: string, to: string, col: string): boolean {
    const formula = typeof value === 'object' ? value.f : value;
    if (typeof formula !== 'string' || !formula.startsWith('=')) return false;
    const reads = (token: Token, sheetId: string) => {
      const view = this.context.views.find(sheetId) as SheetView | undefined;
      const at = view && positionsOf(view, token.reference);
      return !!at && !at.rows?.some((row) => row > view.rowCount) && !at.cols?.some((column) => column > view.colCount);
    };
    let broken = false;
    mapTokens(formula, (token) => {
      const kept = formula.slice(token.start, token.end);
      // One reference at a time: another one coming back onto the sheet makes up for none.
      const scanned = scanFormula(String(this.copied(`=${kept}`, from, to, col) ?? ''));
      const next = 'tokens' in scanned ? scanned.tokens[0] : undefined;
      broken ||= reads(token, token.sheet ?? this.sheetId) && !(next && reads(next, next.sheet ?? this.sheetId));
      return kept;
    });
    return broken;
  }

  own(row: string, col: string): Own {
    const key = `${row}:${col}`;
    return { value: (this.now('cells', key) as StoredCell | undefined) ?? null, style: (this.now('cellStyles', key) as string | undefined) ?? null };
  }

  lives(row: string): boolean {
    return this.sheet.rows.numberOf(row) !== null;
  }

  /** The columns, of those of the area still there, in which one of the rows may hold something. */
  held(rows: readonly string[], cols: readonly string[], besides: ReadonlySet<string> = new Set()): string[] {
    const { rowProps, cells, cellStyles, cols: axis } = this.sheet;
    // A row with a style of its own shows something in every column.
    const all = rows.some((row) => this.known(rowProps.values.get(row)?.style));
    const found = new Set(besides);
    if (!all) {
      for (const row of rows) {
        for (const list of [cells, cellStyles]) {
          for (const key of list.lines?.rows.get(row) ?? []) found.add(key.slice(key.indexOf(':') + 1));
        }
      }
    }
    return cols.filter((col) => (all || found.has(col)) && axis.numberOf(col) !== null);
  }
}

/** What the two places get in one column, and what is to be remembered once that is pending. */
function swap(places: Places, cycle: Cycle, from: string, to: string, col: string, last: boolean): Group {
  const writes: Group['writes'][number][] = [];
  /** Writes the content and the style that are not there yet. */
  const put = (row: string, value: StoredCell | null, style: string | null) => {
    const own = places.own(row, col);
    if (!sameContent(value, own.value)) writes.push(['cells', `${row}:${col}`, value]);
    if (style !== own.style) writes.push(['cellStyles', `${row}:${col}`, style]);
  };
  const travels = places.read(from, col);
  const found = places.read(to, col);
  put(from, places.moved(found.value, to, from, col), places.ownStyle(found.style, from, col));

  // A travelling formula is copied from the row it was last whole in, not from copy to copy.
  const held = cycle.unshifted.get(col);
  const whole = held?.place === from && sameContent(held.written, travels.value) ? held : undefined;
  const base = whole?.base ?? travels.value;
  const home = whole?.home ?? from;
  let value: StoredCell | null = null;
  let kept: Unshifted | null = null;
  if (base !== undefined) {
    const copy = places.copied(base, home, to, col);
    // On the way a reference must not be lost; where the content ends, it reads as a copy does.
    if (copy !== null && (last || !places.breaks(base, home, to, col))) value = copy;
    else {
      value = places.unshifted(base, to);
      kept = { place: to, written: value, base, home };
    }
  }
  put(to, value, places.ownStyle(travels.style, to, col));
  return {
    writes,
    taken() {
      if (kept) cycle.unshifted.set(col, kept);
      else if (whole) cycle.unshifted.delete(col);
    },
  };
}

/**
 * One exchange: the place `cycle.at` gets what the row `i` of the cycle holds, and that row what
 * travels, over the columns of the area in which one of the two has something then. It goes through
 * them from left to right and looks at none again, written or not: a second swap would undo the first
 * or take what another person typed there since.
 */
function exchange(places: Places, sheetId: string, cycle: Cycle, i: number, cols: readonly string[], size: number): Step {
  /** The columns before this one are done: asked again, the step goes on from here. */
  let next = 0;
  const written = new Set<string>();
  return {
    kind: 'together',
    sheet: sheetId,
    size,
    *ask(now) {
      places.now = now;
      const from = cycle.at;
      const to = cycle.rows[i];
      if (places.lives(from) && places.lives(to)) {
        // With no row left after this one, the travelling content ends here.
        const last = !cycle.rows.slice(i + 1).some((row) => places.lives(row));
        const held = new Set(places.held([from, to], cols, cycle.written));
        for (let at = next; at < cols.length; at += 1) {
          const col = cols[at];
          if (!held.has(col)) continue;
          const group = swap(places, cycle, from, to, col, last);
          yield {
            writes: group.writes,
            taken() {
              next = at + 1;
              if (group.writes.length > 0) written.add(col);
              group.taken();
            },
          };
        }
      }
      yield {
        writes: [],
        // A row deleted before its turn takes what it shows, and what travels stays where it is.
        taken() {
          if (!places.lives(to)) return;
          cycle.at = to;
          cycle.written = written;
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
  /** Whether a line has a style now that would show through without the plain one. */
  let needed = false;
  for (const cycle of cyclesOf(rows, sorted)) {
    // What is there now, for the limits and the progress; each exchange looks again at its turn.
    const used = places.held(cycle, cols);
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
    needed ||= [...bare].some((col) => lined.has(col));
    const state: Cycle = { rows: cycle, at: cycle[0], unshifted: new Map(), written: new Set() };
    for (let i = 1; i < cycle.length; i += 1) steps.push(exchange(places, sheetId, state, i, cols, used.length));
  }
  if (steps.length === 0) return { steps };

  // Without the plain style in the table, a line's style shows through where a row arrives that has
  // none, also a style another person gives the line while the sort runs.
  const missing = !book.raw.styles.has(places.plain);
  const noRoom = missing ? full(book, 'styles', 1) : null;
  const reason = full(book, 'cells', most.cells) ?? full(book, 'cellStyles', most.cellStyles) ?? (needed ? noRoom : null);
  if (reason) return refused(reason);
  if (missing && !noRoom) {
    places.makesPlain = true;
    // The table is outside undo, as for every style.
    steps.unshift({ kind: 'before', make: () => book.setStyle(places.plain, {}) });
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
