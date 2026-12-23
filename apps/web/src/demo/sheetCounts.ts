// The counts the limits of a sheet are about, kept by difference: of an update only the batches,
// maps and roots it touched are read, each by its length.
import * as Y from 'yjs';
import {
  MAX_AXIS_IDS,
  MAX_CELL_STYLES,
  MAX_CELLS,
  MAX_DELETED_IDS,
  MAX_MERGES,
  MAX_NAMES,
  MAX_ORDER,
  MAX_PROPS,
  MAX_SHEET_COLS,
  MAX_SHEET_ROWS,
  MAX_SHEETS,
  MAX_STYLES,
} from '../modules/workspace/sheets/model/limits';
import { LISTS, type Schema, type Totals, type Type } from './sheetSchema';

const MAX_BATCH_ITEMS = 8_192;

const LIMITS: Totals = {
  cells: MAX_CELLS,
  cellStyles: MAX_CELL_STYLES,
  props: MAX_PROPS,
  axisIds: MAX_AXIS_IDS,
  deletedIds: MAX_DELETED_IDS,
  merges: MAX_MERGES,
};

/** A limit refuses only what adds to what it counts. */
export const grewPast = (before: number, after: number, limit: number): boolean => after > before && after > limit;

export interface Touched {
  /** The batches and merges maps written to, and the roots. */
  types: ReadonlySet<Type>;
  /** How many batches were made inside each batch. */
  nested: ReadonlyMap<Type, number>;
  /** The keys of `sheets` filled for the first time. */
  sheets: readonly string[];
}

export class Counts {
  /** The keys of `sheets`: a sheet once made stays. */
  readonly sheetIds = new Set<string>();
  private readonly totals: Totals = { cells: 0, cellStyles: 0, props: 0, axisIds: 0, deletedIds: 0, merges: 0 };
  /** The live items of each batch, and how many of them are batches. */
  private readonly batches = new Map<Type, { length: number; nested: number }>();
  private readonly merges = new Map<Type, number>();
  private readonly axes = new Map<Type, [rows: number, cols: number]>();
  private readonly roots = { order: 0, styles: 0, names: 0 };

  /** Reads the whole document once. One past a limit still loads. */
  constructor(private readonly schema: Schema) {
    const types = new Set<Type>(Object.values(schema.roots) as unknown as Type[]);
    const nested = new Map<Type, number>();
    const batch = (held: Y.Array<unknown>) => {
      const type = held as unknown as Type;
      types.add(type);
      const node = schema.nodeOf(type);
      if (node?.at !== 'batch' || node.kind.axis === undefined) return;
      for (let item = held._start; item; item = item.right) {
        if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
        nested.set(type, (nested.get(type) ?? 0) + 1);
        batch(item.content.type as unknown as Y.Array<unknown>);
      }
    };
    const sheets = [...schema.roots.sheets._map.keys()];
    for (const id of sheets) {
      const sheet = schema.roots.sheets.get(id);
      if (!(sheet instanceof Y.Map)) continue;
      for (const name of LISTS.keys()) {
        const list: unknown = sheet.get(name);
        if (!(list instanceof Y.Array)) continue;
        for (const held of list.toArray()) if (held instanceof Y.Array) batch(held);
      }
      const merges: unknown = sheet.get('merges');
      if (merges instanceof Y.Map) types.add(merges as unknown as Type);
    }
    this.take({ types, nested, sheets });
  }

  /** Counts what changed, and says whether the change passed a limit. */
  take({ types, nested, sheets }: Touched): boolean {
    const before = { ...this.totals };
    const roots = { ...this.roots };
    const axesBefore = new Map<Type, [number, number]>();
    let past = false;
    for (const type of types) {
      if (type === (this.schema.roots.order as unknown)) this.roots.order = this.schema.roots.order.length;
      else if (type === (this.schema.roots.styles as unknown)) this.roots.styles = this.schema.roots.styles.size;
      else if (type === (this.schema.roots.names as unknown)) this.roots.names = this.schema.roots.names.size;
      const node = this.schema.nodeOf(type);
      if (node?.at === 'merges') {
        const size = (type as unknown as Y.Map<unknown>).size;
        this.totals.merges += size - (this.merges.get(type) ?? 0);
        this.merges.set(type, size);
      }
      if (node?.at !== 'batch') continue;
      const held = this.batches.get(type) ?? { length: 0, nested: 0 };
      const now = { length: (type as unknown as Y.Array<unknown>).length, nested: held.nested + (nested.get(type) ?? 0) };
      const change = now.length - now.nested - (held.length - held.nested);
      past ||= grewPast(held.length, now.length, MAX_BATCH_ITEMS);
      this.batches.set(type, now);
      this.totals[node.kind.total] += change;
      if (node.kind.axis === undefined) continue;
      const axes = this.axes.get(node.sheet) ?? [0, 0];
      if (!axesBefore.has(node.sheet)) axesBefore.set(node.sheet, [...axes]);
      axes[node.kind.axis] += change;
      this.axes.set(node.sheet, axes);
    }
    for (const id of sheets) this.sheetIds.add(id);
    for (const [sheet, [rows, cols]] of axesBefore) {
      const [nowRows, nowCols] = this.axes.get(sheet)!;
      past ||= grewPast(rows, nowRows, MAX_SHEET_ROWS) || grewPast(cols, nowCols, MAX_SHEET_COLS);
    }
    return (
      past ||
      (Object.keys(LIMITS) as (keyof Totals)[]).some((total) => grewPast(before[total], this.totals[total], LIMITS[total])) ||
      grewPast(roots.order, this.roots.order, MAX_ORDER) ||
      grewPast(roots.styles, this.roots.styles, MAX_STYLES) ||
      grewPast(roots.names, this.roots.names, MAX_NAMES) ||
      (sheets.length > 0 && this.sheetIds.size > MAX_SHEETS)
    );
  }
}
