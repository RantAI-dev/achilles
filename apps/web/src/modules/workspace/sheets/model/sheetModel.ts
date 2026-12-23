// The model of one sheet document: what it reads as, kept up to date with every change.
import * as Y from 'yjs';
import { BookMirror } from './bookMirror';
import { SHEET_SEED } from './seed';
import { viewsOf } from './sheetView';
import type { RawChange, SheetModel, SheetModelOptions, SheetTab, SheetView } from './types';

type Origin = 'mine' | 'other';
type Listener = Parameters<SheetModel['subscribe']>[0];

/** A document nothing was ever written to. */
const isEmpty = (doc: Y.Doc): boolean => doc.store.clients.size === 0;

export function createSheetModel(doc: Y.Doc, _options: SheetModelOptions): Pick<SheetModel, 'raw' | 'sheets' | 'view' | 'subscribe' | 'destroy'> {
  // An empty document reads as the seed, so the mirror reads a private copy of it until then.
  let seeded = !isEmpty(doc);
  const standIn = () => {
    const seed = new Y.Doc();
    Y.applyUpdate(seed, SHEET_SEED);
    return seed;
  };
  const book = new BookMirror(seeded ? doc : standIn());
  const views = viewsOf(book);
  const listeners = new Set<Listener>();
  const queue: [RawChange[], Origin][] = [];
  let telling = false;

  const follow = (transaction: Y.Transaction) => {
    let changes: RawChange[];
    if (seeded) changes = book.apply(transaction.changed as Map<unknown, Set<string | null>>);
    else {
      if (isEmpty(doc)) return;
      seeded = true;
      book.load(doc);
      changes = [{ kind: 'book' }, ...book.raw.order.map((sheet) => ({ kind: 'sheet' as const, sheet }))];
    }
    if (changes.length > 0) queue.push([changes, 'other']);
  };
  // Listeners run after Yjs is done, so that one may write to the document.
  const tell = () => {
    if (telling) return;
    telling = true;
    for (let next = queue.shift(); next; next = queue.shift()) {
      for (const listener of listeners) listener(...next);
    }
    telling = false;
  };
  doc.on('afterTransaction', follow);
  doc.on('afterAllTransactions', tell);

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
    destroy() {
      doc.off('afterTransaction', follow);
      doc.off('afterAllTransactions', tell);
      listeners.clear();
    },
  };
}
