// The live grid of one sheet, read through its mirror.
import type { BookMirror } from './bookMirror';
import type { SheetFilter } from './filterTypes';
import type { SheetMirror } from './sheetMirror';
import type { Area, AxisProps, Reach, SheetStyle, SheetView, SheetViews, StoredCell } from './types';

class View implements SheetView {
  private last: SheetMirror;

  constructor(
    private readonly book: BookMirror,
    readonly id: string,
    mirror: SheetMirror,
  ) {
    this.last = mirror;
  }

  /** The sheet as it is now; a view of a deleted sheet goes on reading what is left of it. */
  private get sheet(): SheetMirror {
    this.last = this.book.all.get(this.id) ?? this.last;
    return this.last;
  }

  get rowCount(): number {
    return this.sheet.rows.count;
  }
  get colCount(): number {
    return this.sheet.cols.count;
  }
  rowAt(row: number): string | undefined {
    return this.sheet.rows.at(row);
  }
  colAt(col: number): string | undefined {
    return this.sheet.cols.at(col);
  }
  rowOf(id: string): number | null {
    return this.sheet.rows.numberOf(id);
  }
  colOf(id: string): number | null {
    return this.sheet.cols.numberOf(id);
  }
  rowReach(id: string): Reach | null {
    return this.sheet.rows.reach(id);
  }
  colReach(id: string): Reach | null {
    return this.sheet.cols.reach(id);
  }

  cellAt(row: number, col: number): StoredCell | undefined {
    const key = this.keyAt(row, col);
    if (key === null || this.sheet.merges().covers(row, col)) return undefined;
    return this.sheet.cells.values.get(key);
  }

  styleAt(row: number, col: number): SheetStyle | undefined {
    const rowId = this.rowAt(row);
    const colId = this.colAt(col);
    if (rowId === undefined || colId === undefined) return undefined;
    const sheet = this.sheet;
    // Rule R7: an unknown style id is no style.
    const known = (styleId: string | undefined) => (styleId === undefined ? undefined : this.book.raw.styles.get(styleId));
    return (
      known(sheet.cellStyles.values.get(`${rowId}:${colId}`)) ??
      known(sheet.rowProps.values.get(rowId)?.style) ??
      known(sheet.colProps.values.get(colId)?.style)
    );
  }

  rowSize(row: number): number | undefined {
    return this.rowProps(row)?.size;
  }
  colSize(col: number): number | undefined {
    return this.colProps(col)?.size;
  }
  rowHidden(row: number): boolean {
    return this.rowProps(row)?.hidden === true;
  }
  colHidden(col: number): boolean {
    return this.colProps(col)?.hidden === true;
  }

  get merges(): readonly Area[] {
    return this.sheet.merges().areas;
  }

  filter(): SheetFilter | null {
    return this.sheet.filter();
  }

  usedArea(): Area | null {
    return this.sheet.usedArea((styleId) => this.book.raw.styles.has(styleId));
  }

  private keyAt(row: number, col: number): string | null {
    const rowId = this.rowAt(row);
    const colId = this.colAt(col);
    return rowId === undefined || colId === undefined ? null : `${rowId}:${colId}`;
  }

  private rowProps(row: number): AxisProps | undefined {
    const id = this.rowAt(row);
    return id === undefined ? undefined : this.sheet.rowProps.values.get(id);
  }

  private colProps(col: number): AxisProps | undefined {
    const id = this.colAt(col);
    return id === undefined ? undefined : this.sheet.colProps.values.get(id);
  }
}

export function viewsOf(book: BookMirror): SheetViews {
  const views = new Map<string, View>();
  return {
    find(sheetId) {
      const mirror = book.sheet(sheetId);
      if (!mirror) return undefined;
      let view = views.get(sheetId);
      if (!view) views.set(sheetId, (view = new View(book, sheetId, mirror)));
      return view;
    },
  };
}
