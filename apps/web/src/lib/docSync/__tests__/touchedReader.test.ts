// A document that is not text, such as a sheet, names its own reader for the work that was not saved.
// The documents here hold a Map of cells and an Array of rows, and no `default` fragment.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { PmNode } from '../../docCodec';
import type { DocSession, TouchedReader } from '../types';
import { pmLines } from './support/docs';
import { Harness } from './support/harness';

const ROOTS = ['cells', 'rows'];
const cellsOf = (doc: Y.Doc) => doc.getMap<string>('cells');
const rowsOf = (doc: Y.Doc) => doc.getArray<string>('rows');
const rootsOf = (doc: Y.Doc) => [...doc.share.keys()].sort();

const line = (value: string): PmNode => ({ type: 'paragraph', content: [{ type: 'text', text: value }] });

/** One paragraph for each live cell or row that an update inserted. */
const readSheet: TouchedReader = (doc, updates) => {
  const cells = cellsOf(doc);
  const rows = rowsOf(doc);
  const out: PmNode[] = [];
  for (const update of updates) {
    for (const struct of Y.decodeUpdate(update).structs) {
      const item = Y.getItem(doc.store, struct.id);
      if (!(item instanceof Y.Item) || item.deleted) continue;
      if (item.parent === cells && item.parentSub !== null) {
        out.push(line(`${item.parentSub}=${cells.get(item.parentSub)}`));
      } else if (item.parent === rows) {
        out.push(line(`row ${item.content.getContent().join(',')}`));
      }
    }
  }
  return out;
};

/** A reader that notes the documents it was given. */
function watched(read: TouchedReader = readSheet) {
  const docs: Y.Doc[] = [];
  const touched: TouchedReader = (doc, updates) => {
    docs.push(doc);
    return read(doc, updates);
  };
  return { touched, docs };
}

const docOf = (session: DocSession) => session.getSnapshot().doc!;

function sheet() {
  const h = new Harness({ lines: [] });
  cellsOf(h.room.doc).set('A1', 'Budget');
  rowsOf(h.room.doc).push(['first']);
  const tab = h.tab();
  const sessions = tab.sessions();
  const open = (touched: TouchedReader) => sessions.open(tab.userId, 'asset-1', 'Budget', { touched });
  const stored = () => tab.store.list(tab.userId).map((entry) => pmLines(entry.blocks));
  /** The network goes away, so what is typed next stays unsent. */
  const cutOff = async () => {
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
  };
  return { h, tab, sessions, open, stored, cutOff };
}

async function live(touched: TouchedReader) {
  const s = sheet();
  const held = s.open(touched);
  await s.h.settle();
  expect(held.session.getSnapshot().phase).toBe('live');
  return { ...s, ...held };
}

describe('a document that names its own reader', () => {
  test('gets no other root before the state has loaded, or after', async () => {
    const { h, tab, open } = sheet();
    const reader = watched();
    tab.failState(new TypeError('offline'));
    const { session } = open(reader.touched);
    await h.settle();
    expect(session.getSnapshot().doc).toBeNull();
    expect(session.unsentCopy()).toBeNull();
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(rootsOf(docOf(session))).toEqual(ROOTS);
    expect(reader.docs).toEqual([]);
  });

  test('offers a refused change back through the reader', async () => {
    const reader = watched();
    const { h, tab, session, cutOff } = await live(reader.touched);
    await cutOff();
    const old = docOf(session);
    cellsOf(old).set('B2', '12');
    h.room.nextUpdate({ refuse: 4400 });
    tab.setOnline(true);
    await h.advance(5_000);

    const { recovery } = session.getSnapshot();
    expect(pmLines(recovery!.blocks)).toEqual(['B2=12']);
    expect(recovery!.deletionsLost).toBe(false);
    const fresh = docOf(session);
    expect(fresh === old).toBe(false);
    expect(reader.docs.length).toBeGreaterThan(0);
    expect(reader.docs.every((doc) => doc === old)).toBe(true);
    expect(rootsOf(old)).toEqual(ROOTS);
    expect(rootsOf(fresh)).toEqual(ROOTS);
  });

  test('saves unsent work to the tab through the reader', async () => {
    const { h, session, stored, cutOff } = await live(readSheet);
    await cutOff();
    const doc = docOf(session);
    rowsOf(doc).push(['second']);
    await h.advance(300);
    expect(stored()).toEqual([['row second']]);
    expect(rootsOf(doc)).toEqual(ROOTS);
  });

  test('gives the unsent copy through the reader and says a value was replaced', async () => {
    const { session, cutOff } = await live(readSheet);
    await cutOff();
    const doc = docOf(session);
    cellsOf(doc).set('A1', 'Costs');
    const copy = session.unsentCopy()!;
    expect(pmLines(copy.blocks)).toEqual(['A1=Costs']);
    expect(copy.deletionsLost).toBe(true);
    expect(rootsOf(doc)).toEqual(ROOTS);
  });

  test('reads lost work from the replaced document, never from the fresh one', async () => {
    const reader = watched();
    const { h, tab, session, cutOff } = await live(reader.touched);
    await cutOff();
    const old = docOf(session);
    cellsOf(old).set('C3', 'late');
    h.room.restore(h.room.snapshot());
    tab.setOnline(true);
    await h.advance(5_000);

    const fresh = docOf(session);
    expect(fresh === old).toBe(false);
    expect(pmLines(session.getSnapshot().recovery!.blocks)).toEqual(['C3=late']);
    expect(reader.docs.every((doc) => doc === old)).toBe(true);
    expect(rootsOf(old)).toEqual(ROOTS);
    expect(rootsOf(fresh)).toEqual(ROOTS);
  });
});

describe('the reader of a shared session', () => {
  const fixed = (name: string): TouchedReader => () => [line(name)];

  test('stays the first one while held, and a later session takes its own', async () => {
    const { h, tab, open, cutOff } = sheet();
    const first = open(fixed('first'));
    await h.settle();
    const second = open(fixed('second'));
    expect(second.session).toBe(first.session);
    await cutOff();
    cellsOf(docOf(second.session)).set('B2', '1');
    expect(pmLines(second.session.unsentCopy()!.blocks)).toEqual(['first']);

    tab.setOnline(true);
    await h.advance(5_000);
    first.release();
    second.release();
    await h.advance(1_000);

    const third = open(fixed('third'));
    await h.settle();
    expect(third.session).not.toBe(first.session);
    await cutOff();
    cellsOf(docOf(third.session)).set('B3', '2');
    expect(pmLines(third.session.unsentCopy()!.blocks)).toEqual(['third']);
  });
});

describe('a reader that throws', () => {
  test('gives an empty copy, keeps what was already offered, and the session goes on', async () => {
    let broken = false;
    const { h, tab, session, stored, cutOff } = await live((doc, updates) => {
      if (broken) throw new Error('bad reader');
      return readSheet(doc, updates);
    });
    await cutOff();
    cellsOf(docOf(session)).set('B2', '12');
    h.room.nextUpdate({ refuse: 4400 });
    tab.setOnline(true);
    await h.advance(5_000);
    session.continueEditing();
    await h.settle();

    broken = true;
    await cutOff();
    cellsOf(docOf(session)).set('A1', 'Costs');
    expect(session.unsentCopy()).toEqual({ blocks: [], deletionsLost: true });
    await h.advance(300);
    expect(stored()).toEqual([['B2=12']]);
    h.room.nextUpdate({ refuse: 4400 });
    tab.setOnline(true);
    await h.advance(5_000);
    const { recovery } = session.getSnapshot();
    expect(pmLines(recovery!.blocks)).toEqual(['B2=12']);
    expect(recovery!.deletionsLost).toBe(true);

    session.continueEditing();
    await h.settle();
    rowsOf(docOf(session)).push(['after']);
    await h.advance(1_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(rowsOf(h.room.doc).toArray()).toEqual(['first', 'after']);
  });
});
