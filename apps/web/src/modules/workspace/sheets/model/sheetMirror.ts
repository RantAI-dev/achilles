// One sheet as stored, kept up to date from its Yjs types.
import * as Y from 'yjs';
import { AxisTree } from './axisTree';
import { EntryList } from './entryList';
import { resolveFilter, sameFilter } from './filterResolve';
import { isFilter } from './filterRule';
import type { SheetFilter } from './filterTypes';
import { MAX_FROZEN } from './limits';
import { MergeBoxes } from './mergeBoxes';
import type { Area, AxisProps, RawChange, RawSheet, StoredCell } from './types';

export const ID_LISTS = ['rows', 'cols', 'deletedRows', 'deletedCols'] as const;
export const ENTRY_LISTS = ['rowProps', 'colProps', 'cells', 'cellStyles'] as const;
export type EntryKind = (typeof ENTRY_LISTS)[number];

export class SheetMirror {
  readonly raw: RawSheet;
  readonly rows: AxisTree;
  readonly cols: AxisTree;
  readonly rowProps: EntryList<AxisProps>;
  readonly colProps: EntryList<AxisProps>;
  readonly cells: EntryList<StoredCell>;
  readonly cellStyles: EntryList<string>;
  private readonly merged = new Map<string, string>();
  private readonly types: unknown[];
  private boxes: MergeBoxes | null = null;
  private used: Area | null | undefined;
  private resolved: SheetFilter | null = null;
  /** The stored filter or an axis changed since `resolved` was made. */
  private unresolved = true;
  /** An axis, a field or a merge changed since the last `settle`. */
  private reshaped = false;

  constructor(
    readonly id: string,
    readonly map: Y.Map<unknown>,
    adopt: (type: unknown) => void,
  ) {
    adopt(map);
    this.types = [...ID_LISTS, ...ENTRY_LISTS, 'merges'].map((key) => map.get(key));
    const list = (key: string): Y.Array<unknown> => {
      const found = map.get(key);
      // A sheet without one of its lists cannot come from the server; read it as empty.
      return found instanceof Y.Array ? found : new Y.Doc().getArray(key);
    };
    this.rows = new AxisTree(list('rows'), list('deletedRows'), adopt, adopt);
    this.cols = new AxisTree(list('cols'), list('deletedCols'), adopt, adopt);
    this.rowProps = new EntryList(list('rowProps'), adopt);
    this.colProps = new EntryList(list('colProps'), adopt);
    this.cells = new EntryList(list('cells'), adopt, true);
    this.cellStyles = new EntryList(list('cellStyles'), adopt, true);
    const merges = map.get('merges');
    if (merges) adopt(merges);
    this.readMerges();
    const { rows, cols } = this;
    this.raw = {
      state: 'visible',
      frozenRows: 0,
      frozenCols: 0,
      get rows() {
        return rows.list();
      },
      get cols() {
        return cols.list();
      },
      get deletedRows() {
        return rows.deleted.list();
      },
      get deletedCols() {
        return cols.deleted.list();
      },
      rowProps: this.rowProps.values,
      colProps: this.colProps.values,
      cells: this.cells.values,
      cellStyles: this.cellStyles.values,
      merges: this.merged,
    };
    this.readFields();
    this.reshaped = false;
  }

  /** Whether the sheet Map still holds the lists this mirror reads. */
  current(): boolean {
    return [...ID_LISTS, ...ENTRY_LISTS, 'merges'].every((key, i) => this.map.get(key) === this.types[i]);
  }

  /** Reads one of the sheet's types again after it changed. */
  refresh(type: unknown): void {
    if (type === this.map) this.readFields();
    else if (type === this.map.get('merges')) this.readMerges();
    else if (type instanceof Y.Array) {
      for (const axis of [this.rows, this.cols]) {
        if (axis.holds(type)) axis.refresh(type);
        else if (axis.deleted.holds(type)) axis.deleted.refresh(type);
        else continue;
        this.moved();
        return;
      }
      const entries = [this.rowProps, this.colProps, this.cells, this.cellStyles].find((list) => list.holds(type));
      entries?.refresh(type);
    }
  }

  /** What changed since the last call. */
  settle(): RawChange[] {
    const out: RawChange[] = [];
    const props = this.rowProps.settle().length + this.colProps.settle().length;
    if (this.reshaped || props > 0) out.push({ kind: 'sheet', sheet: this.id });
    const cells = this.cells.settle();
    const cellStyles = this.cellStyles.settle();
    if (cells.length > 0) out.push({ kind: 'cells', sheet: this.id, set: cells });
    if (cellStyles.length > 0) out.push({ kind: 'cellStyles', sheet: this.id, set: cellStyles });
    if (this.reshaped || cells.length > 0 || cellStyles.length > 0) this.used = undefined;
    this.reshaped = false;
    return out;
  }

  /** The style table changed, so an own style may count now, or no longer. */
  restyled(): void {
    this.used = undefined;
  }

  merges(): MergeBoxes {
    this.boxes ??= MergeBoxes.of(this.merged, this.rows, this.cols);
    return this.boxes;
  }

  filter(): SheetFilter | null {
    if (this.unresolved) {
      const next = this.raw.filter ? resolveFilter(this.raw.filter, this.rows, this.cols) : null;
      // The one handed out stays while it says the same.
      if (!sameFilter(this.resolved, next)) this.resolved = next;
      this.unresolved = false;
    }
    return this.resolved;
  }

  usedArea(styled: (styleId: string) => boolean): Area | null {
    if (this.used !== undefined) return this.used;
    let area: Area | null = null;
    const hold = (top: number, left: number, bottom: number, right: number) => {
      area = area
        ? { top: Math.min(area.top, top), left: Math.min(area.left, left), bottom: Math.max(area.bottom, bottom), right: Math.max(area.right, right) }
        : { top, left, bottom, right };
    };
    for (const list of [this.cells, this.cellStyles] as const) {
      const counts = (key: string) => list !== this.cellStyles || styled(this.cellStyles.values.get(key) as string);
      for (const [rowId, keys] of list.lines?.rows ?? []) {
        const row = this.rows.numberOf(rowId);
        if (row === null) continue;
        for (const key of keys) {
          const col = this.cols.numberOf(key.slice(key.indexOf(':') + 1));
          if (col === null || !counts(key)) continue;
          hold(row, col, row, col);
          break;
        }
      }
      for (const [colId, keys] of list.lines?.cols ?? []) {
        const col = this.cols.numberOf(colId);
        if (col === null) continue;
        for (const key of keys) {
          const row = this.rows.numberOf(key.slice(0, key.indexOf(':')));
          if (row === null || !counts(key)) continue;
          hold(row, col, row, col);
          break;
        }
      }
    }
    for (const merge of this.merges().areas) hold(merge.top, merge.left, merge.bottom, merge.right);
    this.used = area;
    return area;
  }

  private moved(): void {
    this.reshaped = true;
    this.unresolved = true;
    this.boxes = null;
  }

  private readFields(): void {
    const { map, raw } = this;
    // The server takes no document with a field of another type: here it reads as if it were not there.
    const text = (key: string): string | undefined => {
      const value = map.get(key);
      return typeof value === 'string' ? value : undefined;
    };
    const frozen = (key: string): number => {
      const value = map.get(key);
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_FROZEN ? value : 0;
    };
    const filter = map.get('filter');
    const fields = {
      filter: isFilter(filter) ? filter : undefined,
      name: text('name'),
      state: map.get('state') === 'hidden' ? ('hidden' as const) : ('visible' as const),
      color: text('color'),
      frozenRows: frozen('frozenRows'),
      frozenCols: frozen('frozenCols'),
    };
    for (const [key, value] of Object.entries(fields)) {
      if (raw[key as keyof typeof fields] === value) continue;
      this.reshaped = true;
      if (key === 'filter') this.unresolved = true;
    }
    Object.assign(raw, fields);
  }

  private readMerges(): void {
    const merges = this.map.get('merges');
    this.merged.clear();
    if (merges instanceof Y.Map) {
      for (const [first, last] of merges.entries()) if (typeof last === 'string') this.merged.set(first, last);
    }
    this.boxes = null;
    this.reshaped = true;
  }

}
