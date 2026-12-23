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

const ways = [
  [
    'throws',
    (): PmNode[] => {
      throw new Error('bad reader');
    },
  ],
  ['returns nothing', () => undefined as unknown as PmNode[]],
] as const;

/** A live document whose reader can be broken and mended, then cut off so that changes stay unsent. */
async function failing(fail: () => PmNode[]) {
  const state = { broken: false };
  const s = await live((doc, updates) => (state.broken ? fail() : readSheet(doc, updates)));
  await s.cutOff();
  const set = async (key: string, value: string) => {
    cellsOf(docOf(s.session)).set(key, value);
    await s.h.advance(300);
  };
  return { ...s, state, set };
}

describe('the tab keeps the text read well when the reader fails later', () => {
  for (const [way, fail] of ways) {
    test(`when it ${way}: keeps them, says not stored, and writes all again on a good read`, async () => {
      const { sessions, stored, state, set } = await failing(fail);
      await set('A1', 'Costs');
      expect(stored()).toEqual([['A1=Costs']]);
      expect(sessions.allStored()).toBe(true);

      state.broken = true;
      await set('B2', '1');
      expect(stored()).toEqual([['A1=Costs']]);
      expect(sessions.allStored()).toBe(false);

      state.broken = false;
      await set('B3', '2');
      expect(stored()).toEqual([['A1=Costs', 'B2=1', 'B3=2']]);
      expect(sessions.allStored()).toBe(true);
    });
  }

  test('keeps them after the blocks of an open recovery', async () => {
    const { h, tab, session, sessions, stored, cutOff, state, set } = await failing(ways[0][1]);
    cellsOf(docOf(session)).set('B2', '12');
    h.room.nextUpdate({ refuse: 4400 });
    tab.setOnline(true);
    await h.advance(5_000);
    session.continueEditing();
    await h.settle();
    await cutOff();
    await set('A1', 'Costs');
    expect(stored()).toEqual([['B2=12', 'A1=Costs']]);

    state.broken = true;
    await set('B3', '2');
    expect(stored()).toEqual([['B2=12', 'A1=Costs']]);
    expect(sessions.allStored()).toBe(false);
  });

  test('says not stored when the first read fails', async () => {
    const { sessions, stored, state, set } = await failing(ways[0][1]);
    state.broken = true;
    await set('B2', '1');
    expect(stored()).toEqual([[]]);
    expect(sessions.allStored()).toBe(false);

    state.broken = false;
    await set('B3', '2');
    expect(stored()).toEqual([['B2=1', 'B3=2']]);
    expect(sessions.allStored()).toBe(true);
  });

  test('drops them once the queue is empty', async () => {
    const { h, tab, stored, cutOff, state, set } = await failing(ways[0][1]);
    await set('A1', 'Costs');
    tab.setOnline(true);
    await h.advance(5_000);
    expect(stored()).toEqual([]);

    await cutOff();
    state.broken = true;
    await set('B2', '1');
    expect(stored()).toEqual([[]]);
  });

  test('keeps them when the session is destroyed and the reader returns nothing', async () => {
    const { session, sessions, stored, state, set } = await failing(ways[1][1]);
    await set('A1', 'Costs');
    state.broken = true;
    cellsOf(docOf(session)).set('B2', '1');
    expect(session.unsentCopy()).toEqual({ blocks: [line('A1=Costs')], deletionsLost: true });
    expect(() => sessions.destroyAll()).not.toThrow();
    expect(stored()).toEqual([['A1=Costs']]);
  });

  test('says something is missing from a recovery it never read well', async () => {
    const { h, tab, session, state } = await failing(ways[1][1]);
    state.broken = true;
    // A new cell: nothing is deleted, so only the failed read can say that something is missing.
    cellsOf(docOf(session)).set('B2', '1');
    h.room.nextUpdate({ refuse: 4400 });
    tab.setOnline(true);
    await h.advance(5_000);
    expect(session.getSnapshot().recovery).toEqual({ blocks: [], deletionsLost: true });
  });
});

describe('the recovery of a reader that fails after a good read', () => {
  type Failing = Awaited<ReturnType<typeof failing>>;
  const offered = { blocks: [line('A1=Costs')], deletionsLost: true };

  /** `A1=Costs` is in the tab, then the reader breaks. */
  async function savedThenBroken() {
    const s = await failing(ways[0][1]);
    await s.set('A1', 'Costs');
    s.state.broken = true;
    return s;
  }

  /** The person comes back online: what was read well is offered and kept in the tab. */
  async function comesBack({ h, tab, session, sessions, stored }: Failing) {
    tab.setOnline(true);
    await h.advance(30_000);
    expect(session.getSnapshot().recovery).toEqual(offered);
    expect(stored()).toEqual([['A1=Costs']]);
    expect(sessions.allStored()).toBe(true);
  }

  test('offers the kept blocks when the server refuses the change, and only that once', async () => {
    const s = await savedThenBroken();
    s.h.room.nextUpdate({ refuse: 4400 });
    await comesBack(s);

    s.session.dismissRecovery();
    s.session.continueEditing();
    await s.h.settle();
    await s.cutOff();
    await s.set('B3', '2');
    expect(s.stored()).toEqual([[]]);
  });

  test('offers the kept blocks when a restore replaces the document', async () => {
    const s = await savedThenBroken();
    s.h.room.restore(s.h.room.snapshot());
    await comesBack(s);
  });

  test('keeps them while the fresh state cannot be had', async () => {
    const s = await savedThenBroken();
    s.h.room.nextUpdate({ refuse: 4400 });
    s.tab.failState(new TypeError('offline'), 3);
    await comesBack(s);
  });

  test('gives the kept blocks to copy and says something may be missing', async () => {
    const s = await savedThenBroken();
    await s.set('B2', '1');
    expect(s.session.unsentCopy()).toEqual(offered);
  });
});
