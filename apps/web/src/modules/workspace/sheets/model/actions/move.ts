// Cut and paste: contents, styles and merges go to their new place, and whatever refers to the
// moved cells follows them.
import type * as Y from 'yjs';
import { MAX_CELL_STYLES, MAX_CELLS } from '../limits';
import { overlaps } from '../mergeBoxes';
import type { Step, Write } from '../plan';
import type { SheetMirror } from '../sheetMirror';
import { type Grids, moveReferences, type MovedFrom } from '../shiftTokens';
import { canonical, styleId } from '../styles';
import type { Area, CellPosition, Refusal, SheetStyle, SheetView, StoredCell } from '../types';
import { cellRefusal } from '../validate';
import { validArea } from './format';
import { type Context, type Planned, type Prepared, refused } from './plan';

const inside = (area: Area, outer: Area): boolean =>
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

/** Whether the move would take a part of an array formula, or write over a part of one. */
function cutsArray({ from, to, source, target }: Move): boolean {
  const arrays = (sheet: SheetMirror) =>
    [...sheet.cells.values].flatMap(([key, value]) => {
      const anchor = typeof value === 'object' ? positionOf(sheet, key) : null;
      return anchor ? [extent(sheet, anchor, (value as { to: string }).to)] : [];
    });
  if (arrays(from).some((area) => overlaps(area, source) && !inside(area, source))) return true;
  return arrays(to).some((area) => overlaps(area, target) && !inside(area, target) && !(from === to && inside(area, source)));
}

/** The steps that move the merges, or why they cannot. */
function mergeSteps({ from, to, source, target }: Move): Step[] | Refusal {
  const standing = from.merges().areas;
  const moving = standing.filter((area) => overlaps(area, source));
  if (!moving.every((area) => inside(area, source))) return 'mergeCut';
  const covered = to.merges().areas.filter((area) => overlaps(area, target) && !(from === to && moving.includes(area)));
  if (!covered.every((area) => inside(area, target))) return 'mergeCut';

  const merges = (sheet: SheetMirror) => sheet.map.get('merges') as Y.Map<string>;
  const firstKey = (sheet: SheetMirror, area: Area) => `${sheet.rows.at(area.top)}:${sheet.cols.at(area.left)}`;
  const gone = new Map<SheetMirror, Set<string>>([[from, new Set(moving.map((area) => firstKey(from, area)))]]);
  if (!gone.has(to)) gone.set(to, new Set());
  for (const area of covered) gone.get(to)?.add(firstKey(to, area));
  const down = target.top - source.top;
  const along = target.left - source.left;
  const deletes = [...gone].flatMap(([sheet, keys]) =>
    [...keys].map((key): Step => ({ kind: 'work', tracked: true, items: 1, bytes: 0, run: () => merges(sheet).delete(key) })),
  );
  const sets = moving.map((area): Step => {
    const first = `${to.rows.at(area.top + down)}:${to.cols.at(area.left + along)}`;
    const last = `${to.rows.at(area.bottom + down)}:${to.cols.at(area.right + along)}`;
    return { kind: 'work', tracked: true, items: 2, bytes: 0, run: () => merges(to).set(first, last) };
  });
  return [...deletes, ...sets];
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
  const merges = mergeSteps(move);
  if (typeof merges === 'string') return refused(merges);

  const grids: Grids = { raw: book.raw, view: (id) => views.find(id) as SheetView };
  const movedFrom: MovedFrom = { sheet: from.id, area: source };
  const movedTo: CellPosition = { sheet: to.id, row: target.top, col: target.left };
  const down = target.top - source.top;
  const along = target.left - source.left;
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

  const touched = places(context, move);
  if (!touched) return refused('cellStyles');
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
    if (value !== undefined) clearedCells.push([oldKey, null]);
    if (ownId !== undefined) clearedStyles.push([oldKey, null]);
  }

  // Formulas that stay where they are and refer to the moved cells.
  const elsewhere: Step[] = [];
  for (const sheetId of book.raw.order) {
    const sheet = book.sheet(sheetId) as SheetMirror;
    const writes: Write[] = [];
    for (const [key, value] of sheet.cells.values) {
      if (typeof value !== 'object' && !(typeof value === 'string' && value.startsWith('='))) continue;
      const at = positionOf(sheet, key);
      if (!at || (sheet === from && holds(source, at.row, at.col)) || (sheet === to && holds(target, at.row, at.col))) continue;
      const next = rewritten(value, { sheet: sheetId, ...at });
      if (next === value) continue;
      writes.push([key, next]);
      written.push(next);
    }
    if (writes.length > 0) elsewhere.push({ kind: 'entries', sheet: sheetId, list: 'cells', writes });
  }
  const names: Step[] = [];
  for (const [key, formula] of book.raw.names) {
    const scope = key.includes('/') ? key.slice(0, key.indexOf('/')) : '';
    // A name stands in no cell, so it is never among the moved ones.
    const next = rewrite(formula, { sheet: scope, row: 0, col: 0 });
    if (next === formula) continue;
    written.push(next);
    names.push({ kind: 'work', tracked: true, items: 2, bytes: key.length + next.length, run: () => book.roots.names.set(key, next) });
  }

  // A longer sheet name or id can push a formula past its limit.
  for (const value of written) {
    const reason = cellRefusal(value);
    if (reason) return refused(reason);
  }
  const grows = (kind: 'cells' | 'cellStyles', changes: [SheetMirror, Write[]][]) => {
    let added = 0;
    for (const [sheet, writes] of changes) {
      for (const [key, value] of writes) added += (value === null ? 0 : 1) - sheet[kind].holding(key).length;
    }
    if (added <= 0) return false;
    let held = 0;
    for (const sheet of book.all.values()) held += sheet[kind].items;
    return held + added > (kind === 'cells' ? MAX_CELLS : MAX_CELL_STYLES);
  };
  if (grows('cells', [[to, targetCells], [from, clearedCells]])) return refused('cells');
  if (grows('cellStyles', [[to, targetStyles], [from, clearedStyles]])) return refused('cellStyles');

  const table = [...styles].map(
    ([id, style]): Step => ({
      kind: 'work',
      tracked: false,
      items: 1,
      bytes: canonical(style).length + id.length,
      run: () => book.setStyle(id, style),
    }),
  );
  return {
    steps: [
      ...table,
      // The target is written before the source is cleared, so that nothing is ever missing.
      { kind: 'entries', sheet: to.id, list: 'cells', writes: targetCells },
      { kind: 'entries', sheet: to.id, list: 'cellStyles', writes: targetStyles },
      { kind: 'entries', sheet: from.id, list: 'cells', writes: clearedCells },
      { kind: 'entries', sheet: from.id, list: 'cellStyles', writes: clearedStyles },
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
