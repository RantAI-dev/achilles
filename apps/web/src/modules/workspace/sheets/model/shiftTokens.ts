// What formulas become when they are copied or their cells are moved. A token holds ids, so a
// reference is first resolved to live positions (rule R5) and then written again.
import { MAX_REF_COL, MAX_REF_ROW } from './limits';
import { type Coord, mapTokens, type Reference, type Token, writeToken } from './tokens';
import type { Area, CellPosition, Reach, SheetModel, SheetView } from './types';

/** The sheets a formula's references point into. */
export type Grids = Pick<SheetModel, 'raw' | 'view'>;

export type AxisName = 'row' | 'col';

const REF = '#REF!';

const reachOf = (view: SheetView, axis: AxisName, { at }: Coord): Reach | null => {
  // `#n` stands for the n-th live id, or that far past the end.
  if (typeof at === 'number') return { before: at - 1, through: at };
  return axis === 'row' ? view.rowReach(at) : view.colReach(at);
};

/** The number of one row or column of a cell reference. */
function single(view: SheetView, axis: AxisName, coord: Coord): number | null {
  const reach = reachOf(view, axis, coord);
  return reach && reach.through > reach.before ? reach.through : null;
}

/** The numbers of the two ends of a range on one axis, in the order they are written. */
function span(view: SheetView, axis: AxisName, first: Coord, last: Coord): [number, number] | null {
  const a = reachOf(view, axis, first);
  const b = reachOf(view, axis, last);
  if (!a || !b) return null;
  // The smaller end moves forward to the next live id and the larger back to the previous one.
  const low = Math.min(a.before, b.before) + 1;
  const high = Math.max(a.through, b.through);
  if (low > high) return null;
  return a.through < b.through || (a.through === b.through && a.before <= b.before) ? [low, high] : [high, low];
}

/** The rows and columns a reference points at, as positions; an axis it leaves open is absent. */
export interface Positions {
  rows?: number[];
  cols?: number[];
}

export function positionsOf(view: SheetView, reference: Reference): Positions | null {
  if (reference.shape === 'cell') {
    const row = single(view, 'row', reference.first.row);
    const col = single(view, 'col', reference.first.col);
    return row === null || col === null ? null : { rows: [row], cols: [col] };
  }
  if (reference.shape === 'rows') {
    const rows = span(view, 'row', reference.first, reference.last);
    return rows && { rows };
  }
  if (reference.shape === 'cols') {
    const cols = span(view, 'col', reference.first, reference.last);
    return cols && { cols };
  }
  const rows = span(view, 'row', reference.first.row, reference.last.row);
  const cols = span(view, 'col', reference.first.col, reference.last.col);
  return rows && cols && { rows, cols };
}

/** The reference with each part replaced: `part` gets the part, its axis and which end it is. */
function mapParts(reference: Reference, part: (coord: Coord, axis: AxisName, end: number) => Coord | null): Reference | null {
  const failed: true[] = [];
  const one = (coord: Coord, axis: AxisName, end: number): Coord => {
    const out = part(coord, axis, end);
    if (!out) failed.push(true);
    return out ?? coord;
  };
  let next: Reference;
  if (reference.shape === 'cell') {
    next = { shape: 'cell', first: { row: one(reference.first.row, 'row', 0), col: one(reference.first.col, 'col', 0) } };
  } else if (reference.shape === 'range') {
    next = {
      shape: 'range',
      first: { row: one(reference.first.row, 'row', 0), col: one(reference.first.col, 'col', 0) },
      last: { row: one(reference.last.row, 'row', 1), col: one(reference.last.col, 'col', 1) },
    };
  } else {
    const axis = reference.shape === 'rows' ? 'row' : 'col';
    next = { shape: reference.shape, first: one(reference.first, axis, 0), last: one(reference.last, axis, 1) };
  }
  return failed.length > 0 ? null : next;
}

/** The part that stands at position `n` of a view: an id, `#n` past the end, or nothing. */
export function coordAt(view: SheetView, axis: AxisName, n: number, absolute: boolean): Coord | null {
  if (n < 1 || n > (axis === 'row' ? MAX_REF_ROW : MAX_REF_COL)) return null;
  const count = axis === 'row' ? view.rowCount : view.colCount;
  if (n > count) return { absolute, at: n };
  return { absolute, at: (axis === 'row' ? view.rowAt(n) : view.colAt(n)) as string };
}

const viewOf = (model: Grids, sheetId: string): SheetView | undefined =>
  model.raw.sheets.has(sheetId) ? model.view(sheetId) : undefined;

/**
 * What a formula copied from one cell to another becomes: every part without `$` moves by the
 * distance between the two cells.
 */
export function shiftFormula(stored: string, from: CellPosition, to: CellPosition, model: Grids): string {
  return mapTokens(stored, (token) => shiftToken(token, stored, from, to, model));
}

function shiftToken(token: Token, stored: string, from: CellPosition, to: CellPosition, model: Grids): string {
  const kept = stored.slice(token.start, token.end);
  // A token without a sheet means the formula's own: the source before, the target after.
  const source = viewOf(model, token.sheet ?? from.sheet);
  const target = viewOf(model, token.sheet ?? to.sheet);
  const positions = source && positionsOf(source, token.reference);
  // A reference that reads as #REF! stays as it is.
  if (!source || !target || !positions) return kept;
  const next = mapParts(token.reference, (coord, axis, end) => {
    const distance = coord.absolute ? 0 : axis === 'row' ? to.row - from.row : to.col - from.col;
    if (distance === 0 && source === target) return coord;
    const at = (axis === 'row' ? positions.rows : positions.cols) as number[];
    return coordAt(target, axis, at[end] + distance, coord.absolute);
  });
  return next ? writeToken(token.sheet, next) : REF;
}

export interface MovedFrom {
  sheet: string;
  area: Area;
}

function liesWithin(positions: Positions, area: Area, view: SheetView): boolean {
  const inside = (at: number[] | undefined, low: number, high: number, count: number): boolean =>
    // An axis the reference leaves open is the whole of it.
    at ? at.every((n) => n >= low && n <= high) : low <= 1 && high >= count;
  return inside(positions.rows, area.top, area.bottom, view.rowCount) && inside(positions.cols, area.left, area.right, view.colCount);
}

/**
 * What a formula in the cell `own` becomes after a cut and paste of `movedFrom` to `movedTo`: a
 * reference wholly in the moved area points to its new place, all others keep pointing where they did.
 */
export function moveReferences(
  stored: string,
  own: CellPosition,
  movedFrom: MovedFrom,
  movedTo: CellPosition,
  model: Grids,
): string {
  const { area } = movedFrom;
  const moves =
    own.sheet === movedFrom.sheet && own.row >= area.top && own.row <= area.bottom && own.col >= area.left && own.col <= area.right;
  const home = moves ? movedTo.sheet : own.sheet;
  return mapTokens(stored, (token) => {
    const kept = stored.slice(token.start, token.end);
    const sheet = token.sheet ?? own.sheet;
    const source = viewOf(model, sheet);
    const positions = source && positionsOf(source, token.reference);
    if (!source || !positions) return kept;
    if (sheet === movedFrom.sheet && liesWithin(positions, area, source)) {
      const target = viewOf(model, movedTo.sheet);
      if (!target) return kept;
      const next = mapParts(token.reference, (coord, axis, end) => {
        const at = (axis === 'row' ? positions.rows : positions.cols) as number[];
        const distance = axis === 'row' ? movedTo.row - area.top : movedTo.col - area.left;
        return coordAt(target, axis, at[end] + distance, coord.absolute);
      });
      if (!next) return REF;
      return writeToken(token.sheet === null && home === movedTo.sheet ? null : movedTo.sheet, next);
    }
    // A formula that leaves its sheet has to name the sheet it still refers to.
    return token.sheet === null && home !== own.sheet ? writeToken(own.sheet, token.reference) : kept;
  });
}

/**
 * A formula of the sheet `from`, as it reads in a copy of it: references into the sheet point at the
 * same positions of the copy, whose ids are `rows` and `cols` by position.
 */
export function copiedFormula(
  stored: string,
  from: SheetView,
  copy: { sheet: string; rows: readonly string[]; cols: readonly string[] },
): string {
  return mapTokens(stored, (token) => {
    if (token.sheet !== null && token.sheet !== from.id) return stored.slice(token.start, token.end);
    const positions = positionsOf(from, token.reference);
    if (!positions) return REF;
    const next = mapParts(token.reference, (coord, axis, end) => {
      const n = ((axis === 'row' ? positions.rows : positions.cols) as number[])[end];
      const ids = axis === 'row' ? copy.rows : copy.cols;
      return { absolute: coord.absolute, at: ids[n - 1] ?? n };
    });
    return writeToken(token.sheet === null ? null : copy.sheet, next as Reference);
  });
}
