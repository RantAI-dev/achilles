import { MAX_CELLS } from '../limits';
import type { Write } from '../plan';
import type { StoredCell } from '../types';
import { cellRefusal } from '../validate';
import { type Context, type Prepared, refused, within } from './plan';

type Cell = readonly [row: number, col: number, value: StoredCell | null];

export function setCells({ book }: Context, sheetId: string, cells: readonly Cell[]): Prepared {
  const sheet = book.sheet(sheetId);
  if (!sheet) return refused('sheet');
  const { rows, cols } = sheet;
  const byPosition = new Map<string, Cell>();
  for (const cell of cells) {
    const [row, col, value] = cell;
    if (!within(row, rows.count) || !within(col, cols.count)) return refused('area');
    const reason = value === null || value === '' ? null : cellRefusal(value);
    if (reason) return refused(reason);
    byPosition.set(`${row}:${col}`, cell);
  }
  // In row order, so that a split paste arrives from the top.
  const writes: Write[] = [...byPosition.values()]
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .map(([row, col, value]) => [`${rows.at(row)}:${cols.at(col)}`, value === '' ? null : value]);
  return {
    plan() {
      const target = book.sheet(sheetId);
      if (!target) return refused('sheet');
      const { cells: list } = target;
      const changes = writes.filter(([key, value]) => value !== list.values.get(key) && !(value === null && !list.values.has(key)));
      // Clears first, so that the count never stands higher than it ends.
      changes.sort((a, b) => Number(a[1] !== null) - Number(b[1] !== null));
      let added = 0;
      for (const [key, value] of changes) added += (value === null ? 0 : 1) - list.holding(key).length;
      let held = 0;
      for (const other of book.all.values()) held += other.cells.items;
      if (added > 0 && held + added > MAX_CELLS) return refused('cells');
      return { steps: [{ kind: 'entries', sheet: sheetId, list: 'cells', writes: changes }] };
    },
  };
}
