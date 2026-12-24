/**
 * The members of the filter as the model and the text functions will have them, in memory, over a
 * real editor: the stored value by ids, the actions of several areas and the matching.
 */
import { act } from '@testing-library/react';
import type { FilterCell, FilterCondition, SheetFilter } from '../../../model/filterTypes';
import type { Area, ActionReturn, RawChange, SheetActions, SheetModel, SheetView } from '../../../model/types';
import { Controller } from '../../../screen/controller';
import { StandInText } from '../../../screen/__tests__/support/standInText';
import type { Workbook } from '../../../screen/workbook';

export interface Stored {
  top: string;
  left: string;
  right: string;
  /** Left out: the filter runs to the last row. */
  bottom?: string;
  cols: Map<string, FilterCondition>;
}

const lower = (text: string) => text.toLowerCase();

/** Enough of the codec's matching for these tests. */
export function matches({ hide, show, if: test }: FilterCondition, [text, number]: FilterCell): boolean {
  if (hide?.includes(text) || (show && !show.includes(text))) return false;
  if (!test) return true;
  if (test.is === 'empty') return text === '';
  if (test.is === 'notEmpty') return text !== '';
  if (test.is === 'contains') return lower(text).includes(lower(test.value));
  if (test.is === 'textIs') return lower(text) === lower(test.value);
  if (test.is === 'gt') return number !== null && number > test.value;
  if (test.is === 'between') return number !== null && number >= test.value && number <= test.to;
  if (test.is === 'dateAfter') return number !== null && Math.floor(number) > test.value;
  throw new Error(`the fake does not match ${test.is}`);
}

export class FakeText extends StandInText {
  matching = true;
  filterCells = (condition: FilterCondition, cells: readonly FilterCell[]): boolean[] | null =>
    this.matching && this.getSnapshot() === 'ready' ? cells.map((cell) => matches(condition, cell)) : null;
}

export class FakeFilter {
  readonly stored = new Map<string, Stored>();
  /** The writes the screen made, the newest last. */
  readonly calls: unknown[][] = [];
  /** The last editor that attached. */
  controller!: Controller;
  model!: SheetModel;
  /** Set before the editor is mounted: filters by position, made into ids once the model is there. */
  private readonly given: { area: Area; open: boolean; cols: [number, FilterCondition][] }[] = [];
  private readonly listeners = new Set<(changes: RawChange[], origin: 'mine' | 'other') => void>();
  private readonly shown = new Map<string, { key: string; filter: SheetFilter }>();

  /** A filter the sheet holds when it opens. */
  holds(area: Area, cols: [number, FilterCondition][] = [], open = false): this {
    this.given.push({ area, open, cols });
    return this;
  }

  private byIds(view: SheetView, area: Area, open: boolean, cols: [number, FilterCondition][]): Stored {
    return {
      top: view.rowAt(area.top)!,
      left: view.colAt(area.left)!,
      right: view.colAt(area.right)!,
      bottom: open ? undefined : view.rowAt(area.bottom)!,
      cols: new Map(cols.map(([col, condition]) => [view.colAt(col)!, condition])),
    };
  }

  /** By rule R10, and the same object while nothing about it changed. */
  private read(view: SheetView): SheetFilter | null {
    const held = this.stored.get(view.id);
    if (!held) return null;
    const top = view.rowOf(held.top);
    const left = view.colOf(held.left);
    const right = view.colOf(held.right);
    const bottom = held.bottom === undefined ? view.rowCount : view.rowReach(held.bottom)?.through;
    if (top === null || left === null || right === null || bottom === undefined || bottom < top) return null;
    const cols = [...held.cols].flatMap(([id, condition]): [number, FilterCondition][] => {
      const col = view.colOf(id);
      return col === null || col < left || col > right ? [] : [[col, condition]];
    });
    const key = JSON.stringify([top, left, bottom, right, cols]);
    const before = this.shown.get(view.id);
    if (before?.key === key) return before.filter;
    const filter = { area: { top, left, bottom, right }, cols: new Map(cols) };
    this.shown.set(view.id, { key, filter });
    return filter;
  }

  private tell(sheet: string, origin: 'mine' | 'other'): void {
    for (const run of this.listeners) run([{ kind: 'sheet', sheet }], origin);
  }

  /** Another person writes the whole value. */
  async others(area: Area | null, cols: [number, FilterCondition][] = [], open = false): Promise<void> {
    const view = this.controller.view();
    if (area) this.stored.set(view.id, this.byIds(view, area, open, cols));
    else this.stored.delete(view.id);
    await act(async () => this.tell(view.id, 'other'));
  }

  install(model: SheetModel): void {
    this.model = model;
    this.listeners.clear();
    const view = model.view.bind(model);
    const patched = new WeakSet<SheetView>();
    model.view = (sheetId) => {
      const found = view(sheetId);
      if (!patched.has(found)) {
        patched.add(found);
        found.filter = () => this.read(found);
      }
      return found;
    };
    const first = model.raw.order[0];
    for (const { area, open, cols } of this.given.splice(0)) this.stored.set(first, this.byIds(model.view(first), area, open, cols));
    const subscribe = model.subscribe.bind(model);
    model.subscribe = (run) => {
      this.listeners.add(run);
      const off = subscribe(run);
      return () => {
        this.listeners.delete(run);
        off();
      };
    };
    const oneStep = model.oneStep.bind(model);
    model.oneStep = () => this.actions(oneStep(), oneStep);
    Object.assign(model.actions, this.actions({ ...model.actions }, oneStep));
  }

  private actions(real: SheetActions, oneStep: () => SheetActions): SheetActions {
    const done: ActionReturn = { done: true };
    const areas = (given: Area | readonly Area[]) => ('top' in given ? [given] : given);
    const several = (given: Area | readonly Area[], write: (step: SheetActions, area: Area) => ActionReturn): ActionReturn => {
      if ('top' in given) return write(real, given);
      const step = oneStep();
      for (const area of given) write(step, area);
      return done;
    };
    return {
      ...real,
      setStyle: (sheet, given, change) => {
        this.calls.push(['setStyle', areas(given), change]);
        return several(given, (step, area) => step.setStyle(sheet, area, change));
      },
      clearFormat: (sheet, given) => {
        this.calls.push(['clearFormat', areas(given)]);
        return several(given, (step, area) => step.clearFormat(sheet, area));
      },
      deleteRowAreas: (sheet, given) => {
        this.calls.push(['deleteRowAreas', given]);
        const step = oneStep();
        for (const area of [...given].sort((a, b) => b.top - a.top)) step.deleteRows(sheet, area.top, area.bottom);
        return done;
      },
      setFilter: (sheet, area, open) => {
        this.calls.push(['setFilter', area, open]);
        if (area) this.stored.set(sheet, this.byIds(this.model.view(sheet), area, !!open, []));
        else this.stored.delete(sheet);
        this.tell(sheet, 'mine');
        return done;
      },
      setFilterColumn: (sheet, col, condition) => {
        this.calls.push(['setFilterColumn', col, condition]);
        const held = this.stored.get(sheet);
        const id = this.model.view(sheet).colAt(col);
        if (!held || id === undefined) return { refused: 'area' };
        const cols = new Map(held.cols);
        if (condition) cols.set(id, condition);
        else cols.delete(id);
        this.stored.set(sheet, { ...held, cols });
        this.tell(sheet, 'mine');
        return done;
      },
    };
  }
}

/** Every editor mounted until the returned call reads and writes its filter through `fake()`. */
export function fakeFilters(fake: () => FakeFilter): () => void {
  const attach = Controller.prototype.attach;
  Controller.prototype.attach = function (this: Controller, workbook: Workbook) {
    fake().controller = this;
    fake().install(workbook.model);
    attach.call(this, workbook);
  };
  return () => {
    Controller.prototype.attach = attach;
  };
}
