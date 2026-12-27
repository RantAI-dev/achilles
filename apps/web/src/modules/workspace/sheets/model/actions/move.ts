// Cut and paste: contents, styles and merges go to their new place, and whatever refers to the
// moved cells follows them.
import type * as Y from 'yjs';
import { MAX_CELL_STYLES, MAX_CELLS, MAX_MERGED_CELLS } from '../limits';
import { mergeArea, overlaps, sizeOf } from '../mergeBoxes';
import type { Step, Write } from '../plan';
import { full } from '../room';
import type { SheetMirror } from '../sheetMirror';
import { type Grids, moveReferences, type MovedFrom } from '../shiftTokens';
import { canonical, styleId } from '../styles';
import { scanFormula } from '../tokens';
import type { Area, CellPosition, Refusal, SheetStyle, SheetView, StoredCell } from '../types';
import { cellRefusal } from '../validate';
import { validArea } from './format';
import { type Context, type Planned, type Prepared, refused } from './plan';

export const inside = (area: Area, outer: Area): boolean =>
  area.top >= outer.top && area.bottom <= outer.bottom && area.left >= outer.left && area.right <= outer.right;

const holds = (area: Area, row: number, col: number): boolean => inside({ top: row, left: col, bottom: row, right: col }, area);

/** One move as it stands when its turn comes. */
interface Move {
  from: SheetMirror;
  to: SheetMirror;
  source: Area;
  target: Area;
}

function positionOf(sheet: SheetMirror, key: string): { row: number; col: number } | null {
  const [rowId, colId] = key.split(':');
  const row = sheet.rows.numberOf(rowId);
  const col = sheet.cols.numberOf(colId);
  return row === null || col === null ? null : { row, col };
}

/** The cells an array formula in the cell at `anchor` stands on. */
function extent(sheet: SheetMirror, anchor: { row: number; col: number }, to: string): Area {
  const [rowId, colId] = to.split(':');
  const bottom = Math.max(sheet.rows.reach(rowId)?.through ?? 0, anchor.row);
  const right = Math.max(sheet.cols.reach(colId)?.through ?? 0, anchor.col);
  return { top: anchor.row, left: anchor.col, bottom, right };
}

/** The cells that each array formula of the sheet stands on. */
export const arrayAreas = (sheet: SheetMirror): Area[] =>
  [...sheet.cells.values].flatMap(([key, value]) => {
    const anchor = typeof value === 'object' ? positionOf(sheet, key) : null;
    return anchor ? [extent(sheet, anchor, (value as { to: string }).to)] : [];
  });

/** Whether the move would take a part of an array formula, or write over a part of one. */
function cutsArray({ from, to, source, target }: Move): boolean {
  if (arrayAreas(from).some((area) => overlaps(area, source) && !inside(area, source))) return true;
  return arrayAreas(to).some((area) => overlaps(area, target) && !inside(area, target) && !(from === to && inside(area, source)));
}

/** Whether the row and the column of the target sheet are still there. */
type There = (rowId: string, colId: string) => boolean;

/** The stored merges of a sheet with where they stand, those that rule R6 drops among them. */
const storedMerges = (sheet: SheetMirror): [key: string, area: Area][] =>
  [...sheet.raw.merges].flatMap(([first, last]): [string, Area][] => {
    const area = mergeArea(first, last, sheet.rows, sheet.cols);
    return area ? [[first, area]] : [];
  });

/** The steps that move the merges, or why they cannot. */
function mergeSteps({ from, to, source, target }: Move, there: There): Step[] | Refusal {
  const standing = from.merges().areas;
  const moving = standing.filter((area) => overlaps(area, source));
  if (!moving.every((area) => inside(area, source))) return 'mergeCut';
  const stayed = to.merges().areas.filter((area) => !(from === to && moving.includes(area)));
  if (!stayed.every((area) => !overlaps(area, target) || inside(area, target))) return 'mergeCut';
  const cells = [...stayed.filter((area) => !overlaps(area, target)), ...moving].reduce((sum, area) => sum + sizeOf(area), 0);
  if (moving.length > 0 && cells > MAX_MERGED_CELLS) return 'merges';

  const down = target.top - source.top;
  const along = target.left - source.left;
  // None for a sheet that another person has deleted.
  const merges = (sheet: SheetMirror) => sheet.map.get('merges') as Y.Map<string> | undefined;
  const moved = (area: Area) => {
    const corner = (row: number, col: number) => [to.rows.at(row + down) as string, to.cols.at(col + along) as string] as const;
    const first = corner(area.top, area.left);
    const last = corner(area.bottom, area.right);
    return { first: first.join(':'), last: last.join(':'), arrives: () => there(...first) && there(...last) };
  };
  // One that another person took away first makes no room.
  const remove = (sheet: SheetMirror, key: string, when = () => true): Step => ({
    kind: 'work',
    tracked: true,
    items: 1,
    bytes: 0,
    adds: [['merges', -1]],
    when: () => merges(sheet)?.has(key) === true && when(),
    run: () => merges(sheet)?.delete(key),
  });
  // Every stored merge in the target goes, so that none comes back under what is moved there.
  const covered = new Set(storedMerges(to).flatMap(([key, area]) => (overlaps(area, target) ? [key] : [])));
  const taken = storedMerges(from).filter(([key, area]) => inside(area, source) && !(from === to && covered.has(key)));
  const deletes = [
    ...[...covered].map((key) => remove(to, key)),
    ...taken.map(([key, area]) => remove(from, key, moved(area).arrives)),
  ];
  const sets = moving.map((area): Step => {
    const { first, last, arrives } = moved(area);
    return { kind: 'work', tracked: true, items: 2, bytes: 0, adds: [['merges', 1]], when: arrives, run: () => merges(to)?.set(first, last) };
  });
  return [...deletes, ...sets];
}

/** The ids a formula of the sheet `home` refers to in the sheet `sheet` that are not there now. */
function gone(value: StoredCell | undefined, home: string, sheet: SheetMirror): string[] {
  const formula = typeof value === 'object' ? value.f : value;
  if (typeof formula !== 'string') return [];
  const scanned = scanFormula(formula);
  if (!('tokens' in scanned)) return [];
  return scanned.tokens.flatMap((token) => {
    if ((token.sheet ?? home) !== sheet.id) return [];
    const { reference } = token;
    const corners = reference.shape === 'cell' ? [reference.first] : reference.shape === 'range' ? [reference.first, reference.last] : [];
    const rows = reference.shape === 'rows' ? [reference.first, reference.last] : corners.map((corner) => corner.row);
    const cols = reference.shape === 'cols' ? [reference.first, reference.last] : corners.map((corner) => corner.col);
    const lost = (coords: typeof rows, lines: SheetMirror['rows']) =>
      coords.flatMap(({ at }) => (typeof at === 'string' && lines.numberOf(at) === null ? [at] : []));
    return [...lost(rows, sheet.rows), ...lost(cols, sheet.cols)];
  });
}

/** More places than a move within the limits can have. */
const MAX_PLACES = MAX_CELLS + MAX_CELL_STYLES;

/**
 * The places of the area, counted from its first cell, where the move has something to do; `null`
 * when the styles of rows and columns make them too many to write.
 */
function places({ book }: Context, { from, to, source, target }: Move): [down: number, along: number][] | null {
  const height = source.bottom - source.top + 1;
  const width = source.right - source.left + 1;
  const found = new Set<number>();
  const known = (id: string | undefined) => id !== undefined && book.raw.styles.has(id);
  for (const [sheet, area] of [
    [from, source],
    [to, target],
  ] as const) {
    const colAt = new Map<string, number>();
    for (let along = 0; along < width; along += 1) colAt.set(sheet.cols.at(area.left + along) as string, along);
    const styledCols = [...colAt].filter(([id]) => known(sheet.colProps.values.get(id)?.style)).map(([, along]) => along);
    for (let down = 0; down < height; down += 1) {
      const rowId = sheet.rows.at(area.top + down) as string;
      for (const list of [sheet.cells, sheet.cellStyles]) {
        for (const key of list.lines?.rows.get(rowId) ?? []) {
          const along = colAt.get(key.slice(key.indexOf(':') + 1));
          if (along !== undefined) found.add(down * width + along);
        }
      }
      for (const along of styledCols) found.add(down * width + along);
      if (known(sheet.rowProps.values.get(rowId)?.style)) {
        for (let along = 0; along < width; along += 1) found.add(down * width + along);
      }
      if (found.size > MAX_PLACES) return null;
    }
  }
  return [...found].sort((a, b) => a - b).map((at) => [Math.floor(at / width), at % width]);
}

function plan(context: Context, move: Move): Planned {
  const { book, views } = context;
  const { from, to, source, target } = move;
  if (from === to && source.top === target.top && source.left === target.left) return { steps: [] };
  if (cutsArray(move)) return refused('arrayFormula');
  const down = target.top - source.top;
  const along = target.left - source.left;
  const there: There = (rowId, colId) => {
    const sheet = book.sheet(to.id);
    return sheet !== undefined && sheet.rows.numberOf(rowId) !== null && sheet.cols.numberOf(colId) !== null;
  };
  const merges = mergeSteps(move, there);
  if (typeof merges === 'string') return refused(merges);
  /** A formula is not pointed to a place that went while the move ran. */
  const stillPoints = (old: StoredCell | undefined, next: StoredCell, home: string): boolean => {
    const sheet = book.sheet(to.id);
    if (!sheet) return false;
    const before = new Set(gone(old, home, sheet));
    return gone(next, home, sheet).every((id) => before.has(id));
  };

  const grids: Grids = { raw: book.raw, view: (id) => views.find(id) as SheetView };
  const movedFrom: MovedFrom = { sheet: from.id, area: source };
  const movedTo: CellPosition = { sheet: to.id, row: target.top, col: target.left };
  const rewrite = (formula: string, own: CellPosition) => moveReferences(formula, own, movedFrom, movedTo, grids);
  /** The content of the cell at `own` after the move; the same value when nothing in it changes. */
  const rewritten = (value: StoredCell, own: CellPosition): StoredCell => {
    if (typeof value === 'string') return value.startsWith('=') ? rewrite(value, own) : value;
    if (typeof value !== 'object') return value;
    const f = rewrite(value.f, own);
    let corner = value.to;
    if (own.sheet === from.id && holds(source, own.row, own.col)) {
      const [rowId, colId] = corner.split(':');
      const row = from.rows.reach(rowId)?.through;
      const col = from.cols.reach(colId)?.through;
      if (row && col) corner = `${to.rows.at(row + down) ?? rowId}:${to.cols.at(col + along) ?? colId}`;
    }
    return f === value.f && corner === value.to ? value : { f, to: corner };
  };

  const written: StoredCell[] = [];
  const styles = new Map<string, SheetStyle>();
  const styleAt = (id: string | undefined) => (id === undefined ? undefined : book.raw.styles.get(id));
  const lineStyle = (sheet: SheetMirror, rowId: string, colId: string) =>
    styleAt(sheet.rowProps.values.get(rowId)?.style) ?? styleAt(sheet.colProps.values.get(colId)?.style);
  const targetCells: Write[] = [];
  const targetStyles: Write[] = [];
  const clearedCells: Write[] = [];
  const clearedStyles: Write[] = [];
  /** Where each cleared key goes to: it is cleared only while that place is there. */
  const goesTo = new Map<string, [row: string, col: string]>();

  const touched = places(context, move);
  if (!touched) return refused('cellStyles');
  // Where the two areas overlap, a cell is copied on before another is written over it, so that a
  // move that ends early loses none.
  if (from === to && overlaps(source, target) && (down > 0 || (down === 0 && along > 0))) touched.reverse();
  for (const [dr, dc] of touched) {
    const row = source.top + dr;
    const col = source.left + dc;
    const oldRow = from.rows.at(row) as string;
    const oldCol = from.cols.at(col) as string;
    const oldKey = `${oldRow}:${oldCol}`;
    const newRow = to.rows.at(target.top + dr) as string;
    const newCol = to.cols.at(target.left + dc) as string;
    const newKey = `${newRow}:${newCol}`;

    const value = from.cells.values.get(oldKey);
    const moved = value === undefined ? null : rewritten(value, { sheet: from.id, row, col });
    const present = to.cells.values.get(newKey);
    if (moved === null ? present !== undefined : moved !== present) {
      targetCells.push([newKey, moved]);
      if (moved !== null) written.push(moved);
    }

    // The target shows what the source showed: its own style where the lines do not give it.
    const ownId = from.cellStyles.values.get(oldKey);
    // As in reading: the own style, else the row's, else the column's; an unknown id is no style.
    const shownId = [ownId, from.rowProps.values.get(oldRow)?.style, from.colProps.values.get(oldCol)?.style].find((id) => styleAt(id));
    const shown = styleAt(shownId) ?? {};
    const inherited = lineStyle(to, newRow, newCol) ?? {};
    let id: string | null = null;
    if (canonical(shown) !== canonical(inherited)) {
      if (shownId !== undefined) id = shownId;
      else {
        id = styleId(shown, (held) => book.raw.styles.get(held) ?? styles.get(held));
        if (!book.raw.styles.has(id)) styles.set(id, shown);
      }
    }
    const presentStyle = to.cellStyles.values.get(newKey);
    if (id === null ? presentStyle !== undefined : id !== presentStyle) targetStyles.push([newKey, id]);

    // Cleared only where the source is not also the target.
    if (from === to && holds(target, row, col)) continue;
    goesTo.set(oldKey, [newRow, newCol]);
    if (value !== undefined) clearedCells.push([oldKey, null]);
    if (ownId !== undefined) clearedStyles.push([oldKey, null]);
  }

  // Formulas that stay where they are and refer to the moved cells.
  const elsewhere: Step[] = [];
  for (const sheetId of book.raw.order) {
    const sheet = book.sheet(sheetId) as SheetMirror;
    const writes: Write[] = [];
    const old = new Map<string, StoredCell>();
    const next = new Map<string, StoredCell>();
    for (const [key, value] of sheet.cells.values) {
      if (typeof value !== 'object' && !(typeof value === 'string' && value.startsWith('='))) continue;
      const at = positionOf(sheet, key);
      if (!at || (sheet === from && holds(source, at.row, at.col)) || (sheet === to && holds(target, at.row, at.col))) continue;
      const changed = rewritten(value, { sheet: sheetId, ...at });
      if (changed === value) continue;
      writes.push([key, changed]);
      written.push(changed);
      old.set(key, value);
      next.set(key, changed);
    }
    const when = (key: string) => stillPoints(old.get(key), next.get(key) as StoredCell, sheetId);
    if (writes.length > 0) elsewhere.push({ kind: 'entries', sheet: sheetId, list: 'cells', writes, when });
  }
  const names: Step[] = [];
  for (const [key, formula] of book.raw.names) {
    const scope = key.includes('/') ? key.slice(0, key.indexOf('/')) : '';
    // A name stands in no cell, so it is never among the moved ones.
    const next = rewrite(formula, { sheet: scope, row: 0, col: 0 });
    if (next === formula) continue;
    written.push(next);
    const when = () => stillPoints(formula, next, scope);
    names.push({ kind: 'work', tracked: true, items: 2, bytes: key.length + next.length, when, run: () => book.roots.names.set(key, next) });
  }

  // A longer sheet name or id can push a formula past its limit.
  for (const value of written) {
    const reason = cellRefusal(value);
    if (reason) return refused(reason);
  }
  // The target is written before the source is cleared, so both have to fit at once.
  const fits = (kind: 'cells' | 'cellStyles', writes: Write[]): boolean => {
    let added = 0;
    let most = 0;
    for (const [key, value] of writes) {
      added += (value === null ? 0 : 1) - to[kind].count(key);
      most = Math.max(most, added);
    }
    return full(book, kind, most) === null;
  };
  if (!fits('cells', targetCells)) return refused('cells');
  if (!fits('cellStyles', targetStyles)) return refused('cellStyles');
  const noRoom = full(book, 'styles', styles.size);
  if (noRoom) return refused(noRoom);

  const table = [...styles].map(
    ([id, style]): Step => ({
      kind: 'work',
      tracked: false,
      items: 1,
      bytes: canonical(style).length + id.length,
      adds: [['styles', 1]],
      run: () => book.setStyle(id, style),
    }),
  );
  const arrives = (key: string) => there(...(key.split(':') as [string, string]));
  const left = (key: string) => there(...(goesTo.get(key) as [string, string]));
  const targetRows = Array.from({ length: target.bottom - target.top + 1 }, (_, i) => to.rows.at(target.top + i) as string);
  const targetCols = Array.from({ length: target.right - target.left + 1 }, (_, i) => to.cols.at(target.left + i) as string);
  return {
    halt() {
      const sheet = book.sheet(to.id);
      if (!sheet) return 'sheet';
      // Where the areas overlap, a cell that has to stay blocks the ones behind it.
      const whole = () => targetRows.every((id) => sheet.rows.numberOf(id) !== null) && targetCols.every((id) => sheet.cols.numberOf(id) !== null);
      return from === to && overlaps(source, target) && !whole() ? 'area' : null;
    },
    steps: [
      ...table,
      // The target is written before the source is cleared, so that nothing is ever missing.
      { kind: 'entries', sheet: to.id, list: 'cells', writes: targetCells, when: arrives },
      { kind: 'entries', sheet: to.id, list: 'cellStyles', writes: targetStyles, when: arrives },
      { kind: 'entries', sheet: from.id, list: 'cells', writes: clearedCells, when: left },
      { kind: 'entries', sheet: from.id, list: 'cellStyles', writes: clearedStyles, when: left },
      ...elsewhere,
      ...merges,
      ...names,
    ],
  };
}

export function moveCells(context: Context, sheetId: string, area: Area, toSheetId: string, row: number, col: number): Prepared {
  const { book } = context;
  const from = book.sheet(sheetId);
  const to = book.sheet(toSheetId);
  if (!from || !to) return refused('sheet');
  const goal = { top: row, left: col, bottom: row + area.bottom - area.top, right: col + area.right - area.left };
  if (!validArea(from, area) || !validArea(to, goal)) return refused('area');
  const first = `${from.rows.at(area.top)}:${from.cols.at(area.left)}`;
  const last = `${from.rows.at(area.bottom)}:${from.cols.at(area.right)}`;
  const onto = `${to.rows.at(row)}:${to.cols.at(col)}`;
  return {
    plan() {
      const fromNow = book.sheet(sheetId);
      const toNow = book.sheet(toSheetId);
      if (!fromNow || !toNow) return refused('sheet');
      const start = positionOf(fromNow, first);
      const [lastRow, lastCol] = last.split(':');
      const bottom = fromNow.rows.reach(lastRow)?.through;
      const right = fromNow.cols.reach(lastCol)?.through;
      const corner = positionOf(toNow, onto);
      if (!start || !corner || !bottom || !right || bottom < start.row || right < start.col) return refused('area');
      const source = { top: start.row, left: start.col, bottom, right };
      const target = {
        top: corner.row,
        left: corner.col,
        bottom: corner.row + source.bottom - source.top,
        right: corner.col + source.right - source.left,
      };
      return validArea(toNow, target) ? plan(context, { from: fromNow, to: toNow, source, target }) : refused('area');
    },
  };
}
