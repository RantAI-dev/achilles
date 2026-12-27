// The model of one sheet document: what it reads as, kept up to date with every change, and the
// actions a person writes with.
import * as Y from 'yjs';
import { setCells } from './actions/cells';
import { setFilter, setFilterColumn } from './actions/filter';
import { clearFormat, setStyle } from './actions/format';
import { deleteLines, deleteRowAreas, hideLines, insertLines, resizeLines } from './actions/lines';
import { freeze, merge, unmerge } from './actions/merges';
import { moveCells } from './actions/move';
import type { Context, Prepared } from './actions/plan';
import { addSheet, colorSheet, deleteSheet, duplicateSheet, moveSheet, renameSheet, setSheetState } from './actions/sheets';
import { sortRows } from './actions/sort';
import { BookMirror, rootsOf } from './bookMirror';
import { avoidSeedClient } from './ids';
import { sizeOf, transactions } from './plan';
import { type Run, Runner } from './runner';
import { SHEET_SEED } from './seed';
import { viewsOf } from './sheetView';
import { History } from './undo';
import type { ActionResult, ActionReturn, RawChange, SheetActions, SheetModel, SheetModelOptions, SheetTab, SheetView } from './types';

type Origin = 'mine' | 'other';
type Listener = Parameters<SheetModel['subscribe']>[0];

/** More items than this and an action is split over time: ten transactions. */
const LARGE_ITEMS = 4_000;
const LARGE_TRANSACTIONS = 10;

/** A document nothing was ever written to. */
const isEmpty = (doc: Y.Doc): boolean => doc.store.clients.size === 0;

export function createSheetModel(doc: Y.Doc, options: SheetModelOptions): SheetModel {
  // An empty document reads as the seed, so the mirror reads a private copy of it until then.
  let seeded = !isEmpty(doc);
  const standIn = () => {
    const seed = new Y.Doc();
    Y.applyUpdate(seed, SHEET_SEED);
    return seed;
  };
  const origins = { tracked: Symbol('sheet edit'), structure: Symbol('sheet structure') };
  const history = new History(rootsOf(doc), origins.tracked);
  const book = new BookMirror(seeded ? doc : standIn());
  const views = viewsOf(book);
  const context: Context = { book, views };
  const listeners = new Set<Listener>();
  const queue: [RawChange[], Origin][] = [];
  const runner = new Runner(options);
  let telling = false;

  const isMine = (origin: unknown) => origin === origins.tracked || origin === origins.structure || origin === history.origin;
  const follow = (transaction: Y.Transaction) => {
    let changes: RawChange[];
    if (seeded) changes = book.apply(transaction.changed as Map<unknown, Set<string | null>>);
    else {
      if (isEmpty(doc)) return;
      seeded = true;
      book.load(doc);
      changes = [{ kind: 'book' }, ...book.raw.order.map((sheet) => ({ kind: 'sheet' as const, sheet }))];
    }
    if (changes.length > 0) queue.push([changes, isMine(transaction.origin) ? 'mine' : 'other']);
  };
  // Listeners run after Yjs is done, so that one may write to the document.
  const tell = () => {
    if (telling) return;
    telling = true;
    for (let next = queue.shift(); next; next = queue.shift()) {
      for (const listener of listeners) {
        try {
          listener(...next);
        } catch (error) {
          // Thrown again from a timer, so it is reported and neither the others nor the action stop.
          setTimeout(() => {
            throw error;
          }, 0);
        }
      }
    }
    telling = false;
  };

  /** The seed's exact bytes go in before the first edit of an empty document. True when they did. */
  const beforeWriting = (): boolean => {
    avoidSeedClient(doc);
    if (seeded) return false;
    // The stand-in shows the same already, so there is nothing to tell.
    seeded = true;
    Y.applyUpdate(doc, SHEET_SEED, origins.structure);
    book.load(doc);
    return true;
  };

  const submit = (prepare: () => Prepared, group?: number): ActionReturn => {
    if (runner.gone) return { dropped: true };
    if (!options.editable()) return { readOnly: true };
    const prepared = prepare();
    if ('refused' in prepared) return prepared;
    return runner.submit((): Run | ActionResult => {
      let planned = prepared.plan();
      // Nothing is written, not even the seed, for an action that is refused or changes nothing.
      // A plan made on the stand-in holds its types, so after the seed the plan is made again.
      if (!('refused' in planned) && sizeOf(planned.steps) > 0 && beforeWriting()) planned = prepared.plan();
      if ('refused' in planned) return planned;
      const result: ActionResult = planned.sheet === undefined ? { done: true } : { done: true, sheet: planned.sheet };
      const total = sizeOf(planned.steps);
      if (total === 0) return result;
      history.begin(group);
      const steps = transactions(doc, book, planned.steps, origins, () => history.stopCapturing());
      return { total, large: total > LARGE_ITEMS, steps, result, halt: planned.halt, end: () => history.end() };
    });
  };

  const replay = (kind: 'undo' | 'redo'): ActionReturn =>
    runner.submit(() => {
      const total = history.size(kind);
      if (total === 0) return { done: true };
      avoidSeedClient(doc);
      return { total, large: total > LARGE_TRANSACTIONS, steps: history.replay(kind), result: { done: true }, end: () => {} };
    });

  /** The actions; with `group`, all of them are one step to undo. */
  const actionsFor = (group?: number): SheetActions => {
    const run = (prepare: () => Prepared) => submit(prepare, group);
    return {
      setCells: (sheet, cells) => run(() => setCells(context, sheet, cells)),
      setStyle: (sheet, area, change) => run(() => setStyle(context, sheet, area, change)),
      clearFormat: (sheet, area) => run(() => clearFormat(context, sheet, area)),
      deleteRowAreas: (sheet, areas) => run(() => deleteRowAreas(context, sheet, areas)),
      setFilter: (sheet, area, open) => run(() => setFilter(context, sheet, area, open)),
      setFilterColumn: (sheet, col, condition) => run(() => setFilterColumn(context, sheet, col, condition)),
      insertRows: (sheet, before, count) => run(() => insertLines(context, sheet, 'rows', before, count)),
      insertCols: (sheet, before, count) => run(() => insertLines(context, sheet, 'cols', before, count)),
      deleteRows: (sheet, from, to) => run(() => deleteLines(context, sheet, 'rows', from, to)),
      deleteCols: (sheet, from, to) => run(() => deleteLines(context, sheet, 'cols', from, to)),
      resizeRows: (sheet, from, to, size) => run(() => resizeLines(context, sheet, 'rows', from, to, size)),
      resizeCols: (sheet, from, to, size) => run(() => resizeLines(context, sheet, 'cols', from, to, size)),
      hideRows: (sheet, from, to) => run(() => hideLines(context, sheet, 'rows', from, to, true)),
      hideCols: (sheet, from, to) => run(() => hideLines(context, sheet, 'cols', from, to, true)),
      showRows: (sheet, from, to) => run(() => hideLines(context, sheet, 'rows', from, to, false)),
      showCols: (sheet, from, to) => run(() => hideLines(context, sheet, 'cols', from, to, false)),
      merge: (sheet, area) => run(() => merge(context, sheet, area)),
      unmerge: (sheet, area) => run(() => unmerge(context, sheet, area)),
      freeze: (sheet, rows, cols) => run(() => freeze(context, sheet, rows, cols)),
      addSheet: (name) => run(() => addSheet(context, name)),
      duplicateSheet: (id, name) => run(() => duplicateSheet(context, id, name)),
      renameSheet: (id, name) => run(() => renameSheet(context, id, name)),
      deleteSheet: (id) => run(() => deleteSheet(context, id)),
      moveSheet: (id, to) => run(() => moveSheet(context, id, to)),
      colorSheet: (id, color) => run(() => colorSheet(context, id, color)),
      setSheetState: (id, state) => run(() => setSheetState(context, id, state)),
      moveCells: (sheet, area, toSheet, row, col) => run(() => moveCells(context, sheet, area, toSheet, row, col)),
      sortRows: (sheet, area, order) => run(() => sortRows(context, sheet, area, order)),
    };
  };
  const actions = actionsFor();

  const destroy = () => {
    runner.gone = true;
    doc.off('afterTransaction', follow);
    doc.off('afterAllTransactions', tell);
    doc.off('destroy', destroy);
    history.destroy();
    listeners.clear();
  };
  doc.on('afterTransaction', follow);
  doc.on('afterAllTransactions', tell);
  doc.on('destroy', destroy);

  return {
    get raw() {
      return book.raw;
    },
    sheets(): SheetTab[] {
      const tabs: SheetTab[] = [];
      for (const id of book.raw.order) {
        const sheet = book.raw.sheets.get(id);
        if (!sheet || sheet.state !== 'visible') continue;
        const tab: SheetTab = { id, name: sheet.name ?? 'Sheet', state: sheet.state };
        if (sheet.color !== undefined) tab.color = sheet.color;
        tabs.push(tab);
      }
      return tabs;
    },
    view(sheetId): SheetView {
      const view = views.find(sheetId);
      if (!view) throw new Error(`no sheet ${sheetId}`);
      return view;
    },
    subscribe(run) {
      listeners.add(run);
      return () => listeners.delete(run);
    },
    actions,
    oneStep: () => actionsFor(history.group()),
    undo: () => replay('undo'),
    redo: () => replay('redo'),
    get canUndo() {
      return !runner.gone && options.editable() && history.can('undo');
    },
    get canRedo() {
      return !runner.gone && options.editable() && history.can('redo');
    },
    destroy,
  };
}
