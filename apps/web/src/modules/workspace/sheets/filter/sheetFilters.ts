/**
 * Which rows the filters of one open document hide. They are worked out when a sheet opens, when its
 * filter changes, after a sort, an undo or a redo of this person and on request. An edit neither
 * hides nor shows a row: it puts the filter out of date.
 */
import { selectCell } from '../grid/selection';
import { same as sameValue } from '../model/entryList';
import type { SheetFilter } from '../model/filterTypes';
import type { RawChange, SheetView } from '../model/types';
import type { Controller } from '../screen/controller';
import type { Workbook } from '../screen/workbook';
import { changedSince, filterRows, filterSpan, type FilterRows } from './filterRows';

export interface FilterStatus {
  filter: SheetFilter;
  /** Of the rows below the header. */
  shown: number;
  total: number;
  waiting: boolean;
  failed: boolean;
  stale: boolean;
}

interface Sheet {
  /** The stored filter the rows were worked out for, and the columns it then had a condition on. */
  stored: unknown;
  conditions: string;
  /** To be worked out again at the next look. */
  due: boolean;
  /** The ids of those columns. */
  cols: ReadonlySet<string>;
  failing: ReadonlySet<string>;
  /** Null until the columns could be read. */
  seen: FilterRows['seen'] | null;
  locale: string | undefined;
  waiting: boolean;
  failed: boolean;
  stale: boolean;
  /** Something that may put it out of date happened since the last look. */
  dirty: boolean;
  /** The look for that waits for the calculation. */
  unsure: boolean;
  /** The rows the grid leaves out, by id, and what they were made from. */
  hidden: ReadonlySet<string>;
  from: [failing: ReadonlySet<string>, filter: SheetFilter | null, edited: string | null] | null;
  /** What the screen was last told. */
  said: string;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The ids of the columns that have a condition where the filter stands now. Rows that others insert
 * or delete move the filter without changing it: what they leave stored alone says that.
 */
const conditionsOf = (view: SheetView, filter: SheetFilter | null): string[] =>
  [...(filter?.cols.keys() ?? [])].map((col) => view.colAt(col)!).sort();

const same = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id));

export class SheetFilters {
  private readonly sheets = new Map<string, Sheet>();
  private readonly off: (() => void)[];
  private timer = 0;
  /** The calculation or the text functions spoke, so what waited for them may go on. */
  private woken = false;

  constructor(
    private readonly c: Controller,
    private readonly workbook: Workbook,
  ) {
    workbook.filtered = (sheetId, rowId) => this.sheets.get(sheetId)?.hidden.has(rowId) ?? false;
    this.off = [
      c.signal.subscribe(() => this.schedule()),
      workbook.model.subscribe((changes) => this.changed(changes)),
      workbook.calc.subscribe((changed) => {
        for (const { sheet, keys } of changed) this.touch(sheet, keys);
        this.wake();
      }),
      c.text.subscribe(() => this.wake()),
    ];
    // At once, so that a sheet that can be read opens without the rows it hides.
    this.look();
  }

  destroy(): void {
    window.clearTimeout(this.timer);
    for (const off of this.off) off();
  }

  /** Whether the filter leaves the row out. */
  hides(view: SheetView, row: number): boolean {
    const id = view.rowAt(row);
    return id !== undefined && this.workbook.filtered(view.id, id);
  }

  /** The rows it leaves out, as they stand now, top down. */
  hiddenRows(view: SheetView): number[] {
    const rows: number[] = [];
    for (const id of this.hiddenIds(view.id)) {
      const row = view.rowOf(id);
      if (row !== null) rows.push(row);
    }
    return rows.sort((a, b) => a - b);
  }

  /** Those rows by id; another set once other rows are left out. */
  hiddenIds(sheetId: string): ReadonlySet<string> {
    return this.sheets.get(sheetId)?.hidden ?? NONE;
  }

  status(sheetId: string): FilterStatus | null {
    const view = this.c.view(sheetId);
    const filter = view.filter();
    if (!filter) return null;
    const held = this.sheets.get(sheetId);
    const { top, bottom } = filterSpan(view, filter);
    const total = Math.max(0, bottom - top + 1);
    let hidden = 0;
    for (const id of held?.hidden ?? NONE) {
      const row = view.rowOf(id);
      if (row !== null && row >= top && row <= bottom) hidden += 1;
    }
    const { waiting = false, failed = false, stale = false } = held ?? {};
    return { filter, total, shown: total - hidden, waiting, failed, stale };
  }

  /** Works the rows out again: of one sheet, or of all as they are next looked at. */
  apply(sheetId?: string): void {
    for (const [id, held] of this.sheets) if (sheetId === undefined || id === sheetId) held.due = true;
    this.look();
  }

  private schedule(): void {
    this.timer ||= window.setTimeout(() => {
      this.timer = 0;
      this.look();
    }, 0);
  }

  private wake(): void {
    this.woken = true;
    this.schedule();
  }

  private touch(sheetId: string, keys: readonly string[]): void {
    const held = this.sheets.get(sheetId);
    if (held && keys.some((key) => held.cols.has(key.slice(key.indexOf(':') + 1)))) held.dirty = true;
  }

  private changed(changes: RawChange[]): void {
    for (const change of changes) {
      if (change.kind === 'book') for (const held of this.sheets.values()) held.dirty = true;
      else if (change.kind === 'sheet') {
        const held = this.sheets.get(change.sheet);
        if (held) held.dirty = true;
      } else this.touch(change.sheet, change.set.map(([key]) => key));
    }
    this.schedule();
  }

  /** Brings the open sheet up to what happened. */
  private look(): void {
    const { woken } = this;
    this.woken = false;
    if (!this.c.workbook) return;
    const view = this.c.view();
    const filter = view.filter();
    let held = this.sheets.get(view.id);
    if (!held && !filter) return;
    if (!held || this.outdated(held, view, filter) || (held.waiting && woken)) {
      this.sheets.set(view.id, (held = this.work(view, filter, held)));
    } else if (filter && held.seen && !held.stale && (held.dirty || (held.unsure && woken))) {
      this.check(held, view, filter, held.seen);
    }
    this.settle(held, view, filter);
  }

  private stored(sheetId: string): unknown {
    return this.workbook.model.raw.sheets.get(sheetId)?.filter;
  }

  /** Whether the filter itself changed since the rows were worked out, or they are asked for again. */
  private outdated(held: Sheet, view: SheetView, filter: SheetFilter | null): boolean {
    const conditions = conditionsOf(view, filter).join(' ');
    // A filter without conditions hides nothing, whatever range it has.
    return held.due || held.conditions !== conditions || (conditions !== '' && !sameValue(held.stored, this.stored(view.id)));
  }

  private work(view: SheetView, filter: SheetFilter | null, before: Sheet | undefined): Sheet {
    const cols = conditionsOf(view, filter);
    const held: Sheet = {
      stored: this.stored(view.id),
      conditions: cols.join(' '),
      due: false,
      cols: new Set(cols),
      failing: NONE,
      seen: null,
      locale: this.workbook.model.raw.locale,
      waiting: false,
      failed: false,
      stale: false,
      dirty: false,
      unsure: false,
      hidden: before?.hidden ?? NONE,
      from: before?.from ?? null,
      said: before?.said ?? '',
    };
    if (!filter || filter.cols.size === 0) return held;
    const found = filterRows(this.c, view, filter);
    // Until it can be read the rows stay as they were, so that an open sheet does not flicker.
    if (found === 'wait') return { ...held, failing: before?.failing ?? NONE, waiting: true };
    if (found === 'failed') return { ...held, failed: true };
    return { ...held, ...found };
  }

  private check(held: Sheet, view: SheetView, filter: SheetFilter, seen: FilterRows['seen']): void {
    held.dirty = false;
    held.unsure = false;
    const changed = this.workbook.model.raw.locale !== held.locale || changedSince(this.c, view, filter, seen);
    if (changed === 'wait') held.unsure = true;
    else held.stale = changed;
  }

  /** Tells the grid and the screen what became of the rows. The row of an open edit stays until it ends. */
  private settle(held: Sheet, view: SheetView, filter: SheetFilter | null): void {
    const { edit } = this.c.editing;
    const edited = edit?.sheet === view.id ? edit.row : null;
    const [failing, was, wasEdited] = held.from ?? [];
    let moved = false;
    if (failing !== held.failing || was !== filter || wasEdited !== edited) {
      held.from = [held.failing, filter, edited];
      const hidden = new Set<string>();
      if (filter) {
        for (const id of held.failing) {
          const row = view.rowOf(id);
          if (row !== null && row > filter.area.top && row <= filter.area.bottom && id !== edited) hidden.add(id);
        }
      }
      if (!same(hidden, held.hidden)) {
        this.c.grid?.keepTopRow();
        held.hidden = hidden;
        this.workbook.source(view.id).notify('layout');
        moved = true;
      }
    }
    const said = JSON.stringify([held.conditions, held.waiting, held.failed, held.stale, held.hidden.size]);
    const news = said !== held.said;
    held.said = said;
    if (moved) this.leaveHidden(view);
    if (moved || news) this.c.emit();
  }

  /** The active cell goes on to the next row that shows below it, else above. */
  private leaveHidden(view: SheetView): void {
    const { active } = this.c.selection();
    if (!this.hides(view, active.row)) return;
    const shows = (row: number) => !view.rowHidden(row) && !this.hides(view, row);
    let row = active.row + 1;
    while (row <= view.rowCount && !shows(row)) row += 1;
    if (row > view.rowCount) for (row = active.row - 1; row > 1 && !shows(row); row -= 1);
    this.c.place(selectCell(view.merges, { row, col: active.col }));
  }
}
