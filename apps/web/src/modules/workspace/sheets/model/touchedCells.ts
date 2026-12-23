// Which cells a set of updates wrote, to give a person back what the server did not take.
import * as Y from 'yjs';
import { SheetMirror } from './sheetMirror';
import type { StoredCell } from './types';

export interface TouchedCell {
  /** The sheet's id. */
  sheet: string;
  /** The address in A1 notation. */
  cell: string;
  /** The content as stored; a formula keeps its tokens. */
  text: string;
}

/** The address of a cell: row 2 of column 27 is `AA2`. */
export function a1(row: number, col: number): string {
  let letters = '';
  for (let left = col; left > 0; left = Math.floor((left - 1) / 26)) letters = String.fromCharCode(65 + ((left - 1) % 26)) + letters;
  return `${letters}${row}`;
}

function textOf(value: StoredCell): string {
  if (typeof value === 'object') return value.f;
  return typeof value === 'boolean' ? String(value).toUpperCase() : String(value);
}

type Entry = [key: string, value: unknown];

/** For each sheet Map, by key, the values the updates put into its cells and that still stand. */
function written(doc: Y.Doc, updates: readonly Uint8Array[]): Map<Y.Map<unknown>, Map<string, Set<unknown>>> {
  const found = new Map<Y.Map<unknown>, Map<string, Set<unknown>>>();
  for (const update of updates) {
    for (const struct of Y.decodeUpdate(update).structs) {
      if (struct instanceof Y.Skip) continue;
      const { client, clock } = struct.id;
      // What the document does not hold has no cell in it.
      const end = Math.min(clock + struct.length, Y.getState(doc.store, client));
      if (end <= clock) continue;
      const held = doc.store.clients.get(client) as (Y.Item | Y.GC)[];
      for (let i = Y.findIndexSS(held, clock); i < held.length && held[i].id.clock < end; i += 1) {
        const item = held[i];
        if (!(item instanceof Y.Item) || item.deleted) continue;
        // An entry lies in a batch, the batch in `cells`, and that in a sheet Map.
        const list = (item.parent as Y.AbstractType<unknown>)._item;
        const cells = list?.parent as Y.AbstractType<unknown> | undefined;
        if (cells?._item?.parentSub !== 'cells') continue;
        const sheet = cells._item.parent as Y.Map<unknown>;
        // Yjs joins neighbouring items, so only the clocks of the update count.
        const values = item.content.getContent().slice(Math.max(0, clock - item.id.clock), end - item.id.clock);
        for (const entry of values) {
          if (!Array.isArray(entry)) continue;
          const [key, value] = entry as Entry;
          let keys = found.get(sheet);
          if (!keys) found.set(sheet, (keys = new Map()));
          const put = keys.get(key);
          if (put) put.add(value);
          else keys.set(key, new Set([value]));
        }
      }
    }
  }
  return found;
}

/**
 * The live cells of `doc` whose content one of these updates wrote, in the order of the tabs and then
 * of the rows, at most `limit` of them.
 */
export function touchedCells(doc: Y.Doc, updates: readonly Uint8Array[], limit: number): TouchedCell[] {
  // Asking for a root that is not there would create it.
  if (!doc.share.has('order') || !doc.share.has('sheets')) return [];
  const sheets = doc.getMap<Y.Map<unknown>>('sheets');
  const order = [...new Set(doc.getArray<string>('order').toArray())];
  const found = written(doc, updates);
  const out: TouchedCell[] = [];
  for (const id of order) {
    const map = sheets.get(id);
    const keys = map && found.get(map);
    if (!map || !keys) continue;
    const sheet = new SheetMirror(id, map, () => {});
    const cells: { row: number; col: number; text: string }[] = [];
    for (const [key, put] of keys) {
      const value = sheet.cells.values.get(key);
      // Another's later write stands there: that content is not from these updates.
      if (value === undefined || !put.has(value)) continue;
      const [rowId, colId] = key.split(':');
      const row = sheet.rows.numberOf(rowId);
      const col = sheet.cols.numberOf(colId);
      // A cell under a merge stays in the list: it is the person's text, and more text is better than lost text.
      if (row !== null && col !== null) cells.push({ row, col, text: textOf(value) });
    }
    cells.sort((a, b) => a.row - b.row || a.col - b.col);
    for (const { row, col, text } of cells) {
      if (out.length >= limit) return out;
      out.push({ sheet: id, cell: a1(row, col), text });
    }
  }
  return out;
}
