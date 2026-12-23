// The merges that stand in a sheet (reading rule R6), and which one covers a cell.
import type { AxisTree } from './axisTree';
import { MAX_MERGED_CELLS } from './limits';
import { splitKey } from './tokens';
import type { Area } from './types';

export const sizeOf = (area: Area): number => (area.bottom - area.top + 1) * (area.right - area.left + 1);

export const overlaps = (a: Area, b: Area): boolean =>
  a.top <= b.bottom && b.top <= a.bottom && a.left <= b.right && b.left <= a.right;

/** The area of a stored merge on the live grid: its last corner shrinks as in rule R5. */
export function mergeArea(first: string, last: string, rows: AxisTree, cols: AxisTree): Area | null {
  const from = splitKey(first);
  const to = splitKey(last);
  if (!from || !to) return null;
  const [firstRow, firstCol] = from;
  const [lastRow, lastCol] = to;
  const top = rows.numberOf(firstRow);
  const left = cols.numberOf(firstCol);
  if (top === null || left === null) return null;
  const bottom = rows.reach(lastRow)?.through;
  const right = cols.reach(lastCol)?.through;
  if (bottom === undefined || right === undefined || bottom < top || right < left) return null;
  return { top, left, bottom, right };
}

/** Blocks of rows and columns, so that a lookup reads only the merges near the cell. */
const ROWS = 64;
const COLS = 16;
const blockOf = (row: number, col: number): number => Math.floor(row / ROWS) * 2048 + Math.floor(col / COLS);

export class MergeBoxes {
  private constructor(
    readonly areas: readonly Area[],
    private readonly blocks: Map<number, Area[]>,
  ) {}

  static of(merges: ReadonlyMap<string, string>, rows: AxisTree, cols: AxisTree): MergeBoxes {
    const candidates: Area[] = [];
    for (const [first, last] of merges) {
      const area = mergeArea(first, last, rows, cols);
      if (area && sizeOf(area) > 1) candidates.push(area);
    }
    candidates.sort((a, b) => a.top - b.top || a.left - b.left);
    const areas: Area[] = [];
    const blocks = new Map<number, Area[]>();
    let covered = 0;
    for (const area of candidates) {
      if (covered + sizeOf(area) > MAX_MERGED_CELLS) continue;
      const near = blocksOf(area);
      if (near.some((block) => blocks.get(block)?.some((other) => overlaps(area, other)))) continue;
      covered += sizeOf(area);
      areas.push(area);
      for (const block of near) {
        const held = blocks.get(block);
        if (held) held.push(area);
        else blocks.set(block, [area]);
      }
    }
    return new MergeBoxes(areas, blocks);
  }

  at(row: number, col: number): Area | undefined {
    return this.blocks
      .get(blockOf(row, col))
      ?.find((area) => row >= area.top && row <= area.bottom && col >= area.left && col <= area.right);
  }

  /** A cell under a merge, other than its first, is not part of the grid. */
  covers(row: number, col: number): boolean {
    const area = this.at(row, col);
    return area !== undefined && (area.top !== row || area.left !== col);
  }
}

function blocksOf(area: Area): number[] {
  const out: number[] = [];
  for (let row = area.top - (area.top % ROWS); row <= area.bottom; row += ROWS) {
    for (let col = area.left - (area.left % COLS); col <= area.right; col += COLS) out.push(blockOf(row, col));
  }
  return out;
}
