/** What the menu of the headers and the cells offers for the selected rows and columns. */
import { visibleAreas } from '../filter/hiddenSelection';
import { columnName } from '../grid/columnName';
import type { GridAxisName, GridMenu } from '../grid/types';
import type { SheetView } from '../model/types';
import type { Controller } from './controller';
import { sortEntries } from './sortEntries';

export interface LineEntry {
  label: string;
  run(): void;
}

/** Groups are drawn apart. No entry acts once another sheet is the one shown. */
export function lineEntries(c: Controller, target: GridMenu['target'], resize: (axis: GridAxisName) => void): LineEntry[][] {
  const sheet = c.sheetId;
  const here = ({ label, run }: LineEntry): LineEntry => ({ label, run: () => void (c.sheetId === sheet && run()) });
  return entriesFor(c, target, resize).map((group) => group.map(here));
}

function entriesFor(c: Controller, target: GridMenu['target'], resize: (axis: GridAxisName) => void): LineEntry[][] {
  const view = c.view();
  const { area } = c.selection();
  if (target === 'corner') return [[...showAll(c, view), ...unfreeze(c, 'Unfreeze', true, true)]];
  const actions = c.workbook!.model.actions;
  const sheet = view.id;
  const frozen = c.workbook!.model.raw.sheets.get(sheet)!;
  const run = (action: Parameters<Controller['run']>[0]) => () => c.run(action, 'cell');

  const lines = (axis: GridAxisName) => {
    const row = axis === 'row';
    const [from, to] = row ? [area.top, area.bottom] : [area.left, area.right];
    const count = to - from + 1;
    const named = (n: number) => `${n} ${row ? 'row' : 'column'}${n === 1 ? '' : 's'}`;
    const noun = named(count);
    // A deletion takes the rows in view only, and says how many those are.
    const inView = () => visibleAreas(c, view, area);
    const removed = row ? inView().reduce((n, part) => n + part.bottom - part.top + 1, 0) : count;
    const insert = (before: number) => run(() => (row ? actions.insertRows : actions.insertCols)(sheet, before, count));
    return {
      from,
      to,
      count,
      noun,
      insert: [
        { label: `Insert ${noun} ${row ? 'above' : 'left'}`, run: insert(from) },
        { label: `Insert ${noun} ${row ? 'below' : 'right'}`, run: insert(to + 1) },
      ],
      remove: {
        label: `Delete ${named(removed)}`,
        run: run(() => (row ? actions.deleteRowAreas(sheet, inView()) : actions.deleteCols(sheet, from, to))),
      },
    };
  };

  if (target === 'cells') {
    const rows = lines('row');
    const cols = lines('col');
    return [
      [...rows.insert, ...cols.insert],
      [rows.remove, cols.remove],
      sortEntries(c, target),
      [
        { label: 'Freeze up to here', run: run(() => actions.freeze(sheet, area.bottom, area.right)) },
        ...unfreeze(c, 'Unfreeze', true, true),
      ],
    ];
  }

  const row = target === 'row';
  const { from, to, count, noun, insert, remove } = lines(target);
  const plural = count === 1 ? '' : 's';
  // Hidden lines beside the selection are meant too: they cannot be selected on their own.
  const isHidden = (line: number) => (row ? view.rowHidden(line) : view.colHidden(line));
  const total = row ? view.rowCount : view.colCount;
  let first = from;
  let last = to;
  while (first > 1 && isHidden(first - 1)) first -= 1;
  while (last < total && isHidden(last + 1)) last += 1;
  let anyHidden = false;
  for (let line = first; line <= last && !anyHidden; line += 1) anyHidden = isHidden(line);

  return [
    insert,
    sortEntries(c, target),
    [
      remove,
      { label: `Hide ${noun}`, run: run(() => (row ? actions.hideRows : actions.hideCols)(sheet, from, to)) },
      ...(anyHidden
        ? [{ label: row ? 'Show rows' : 'Show columns', run: run(() => (row ? actions.showRows : actions.showCols)(sheet, first, last)) }]
        : []),
    ],
    [
      { label: `Resize ${row ? 'row' : 'column'}${plural}…`, run: () => resize(target) },
      { label: row ? 'Automatic height' : 'Automatic width', run: () => c.fit(target, from, to) },
    ],
    [
      row
        ? { label: `Freeze up to row ${to}`, run: run(() => actions.freeze(sheet, to, frozen.frozenCols)) }
        : { label: `Freeze up to column ${columnName(to)}`, run: run(() => actions.freeze(sheet, frozen.frozenRows, to)) },
      ...unfreeze(c, row ? 'Unfreeze rows' : 'Unfreeze columns', row, !row),
    ],
  ];
}

function unfreeze(c: Controller, label: string, rows: boolean, cols: boolean): LineEntry[] {
  const { model } = c.workbook!;
  const { frozenRows, frozenCols } = model.raw.sheets.get(c.sheetId)!;
  if (!((rows && frozenRows > 0) || (cols && frozenCols > 0))) return [];
  const action = () => model.actions.freeze(c.sheetId, rows ? 0 : frozenRows, cols ? 0 : frozenCols);
  return [{ label, run: () => c.run(action, 'cell') }];
}

function showAll(c: Controller, view: SheetView): LineEntry[] {
  const { actions } = c.workbook!.model;
  const entry = (label: string, count: number, hidden: (line: number) => boolean, action: typeof actions.showRows): LineEntry[] => {
    for (let line = 1; line <= count; line += 1) {
      if (hidden(line)) return [{ label, run: () => c.run(() => action(view.id, 1, count), 'cell') }];
    }
    return [];
  };
  return [
    ...entry('Show all rows', view.rowCount, (line) => view.rowHidden(line), actions.showRows),
    ...entry('Show all columns', view.colCount, (line) => view.colHidden(line), actions.showCols),
  ];
}
