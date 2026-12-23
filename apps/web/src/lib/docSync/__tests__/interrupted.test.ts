// What happens while something else is under way: a slow read, a lost network, a restore in a paused document.
import { describe, expect, test } from 'bun:test';
import { createUnsentTextStore } from '../unsentText';
import { append, linesOf, pmLines } from './support/docs';
import { Harness, joined, type Tab } from './support/harness';
import { MemoryStorage } from './support/storage';

const docOf = (session: { getSnapshot(): { doc: unknown } }) => session.getSnapshot().doc as Parameters<typeof append>[0];

/** The next state reads wait until the returned function runs. */
function holdReads(tab: Tab): () => void {
  const read = tab.deps.readState;
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  tab.deps.readState = async (assetId, signal) => {
    await gate;
    return read(assetId, signal);
  };
  return open;
}

async function live() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  return { h, tab, session, doc: docOf(session) };
}

describe('while the fresh copy of a refused change loads', () => {
  test('the old document cannot be edited and the change still counts as unsent', async () => {
    const { h, tab, session, doc } = await live();
    const release = holdReads(tab);
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.editable).toBe(false);
    expect(shot.unsent > 0 || shot.recovery !== null).toBe(true);
    release();
    await h.settle();
    expect(pmLines(session.getSnapshot().recovery!.blocks)).toEqual(['Shared plan refused']);
  });

  test('the text is in the store all the time', async () => {
    const { h, tab, doc } = await live();
    holdReads(tab);
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    tab.setVisible(false);
    await h.advance(1_000);
    expect(tab.store.list('ada').map((entry) => pmLines(entry.blocks))).toEqual([['Shared plan refused']]);
  });

  test('a change made in that moment is not sent into the fresh copy', async () => {
    const { h, tab, session, doc } = await live();
    const release = holdReads(tab);
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.settle();
    append(doc, 0, ' later');
    release();
    await h.settle();
    session.continueEditing();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan');
    expect(pmLines(session.getSnapshot().recovery!.blocks)).toEqual(['Shared plan refused later']);
  });

  test('a copy that could not be read again is never joined', async () => {
    const { h, tab, session, doc } = await live();
    tab.failState(new Error('network'), 1);
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.settle();
    session.continueEditing();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(docOf(session))).toEqual(linesOf(h.room.doc));
  });
});

describe('a network that goes away', () => {
  test('joins again after it is back, also when the socket never reported its end', async () => {
    const { h, tab, session, doc } = await live();
    h.room.holdAcks();
    append(doc, 0, ' on the way');
    tab.setOnline(false);
    await h.advance(60_000);
    h.room.releaseAcks();
    tab.setOnline(true);
    await h.advance(20_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().unsent).toBe(0);
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan on the way');
  });

  test('does not leave a paused document paused for ever', async () => {
    const { h, tab, session } = await live();
    h.room.limit = 'onAuth';
    h.room.drop();
    await h.advance(3 * 60_000);
    expect(session.getSnapshot().phase).toBe('paused');
    tab.setOnline(false);
    await h.advance(2 * 60_000);
    h.room.limit = null;
    tab.setOnline(true);
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('an open socket from before is replaced, because it may be dead', async () => {
    const { h, tab, session } = await live();
    const sockets = tab.sockets.length;
    tab.setOnline(false);
    tab.setOnline(true);
    await h.advance(1_000);
    expect(tab.sockets.length).toBe(sockets + 1);
    expect(session.getSnapshot().phase).toBe('live');
  });
});

test('a paused document joins by itself after an own restore', async () => {
  const { h, session } = await live();
  const before = h.room.snapshot();
  h.room.limit = 'onAuth';
  h.room.drop();
  await h.advance(3 * 60_000);
  session.restoreStarted();
  h.room.restore(before);
  session.restoreSettled({ kind: 'restored', generation: 2 });
  await h.settle();
  h.room.limit = null;
  await h.advance(60_000);
  expect(session.getSnapshot().phase).toBe('live');
});

describe('text left by an earlier page', () => {
  const left = { userId: 'ada', assetId: 'asset-1', title: 'Weekly plan', blocks: [{ type: 'paragraph' }], savedAt: 5 };

  test('stays while the same document is edited again, until it is discarded', async () => {
    const h = new Harness();
    const tab = h.tab();
    createUnsentTextStore(tab.storage, 'earlier page').save(left);
    const session = await joined(h, tab);
    append(docOf(session), 0, ' new');
    tab.setVisible(false);
    await h.advance(1_000);
    expect(tab.store.list('ada')).toEqual([left]);
    tab.store.discard(left);
    expect(tab.store.list('ada')).toEqual([]);
  });

  test('of somebody else is deleted when the first document opens', async () => {
    const h = new Harness();
    const storage = h.tab('ada').storage;
    createUnsentTextStore(storage, 'earlier page').save(left);
    const tab = h.tab('grace');
    tab.deps.unsentText = createUnsentTextStore(storage);
    tab.sessions().open('grace', 'asset-2', 'Notes');
    expect(storage.keys()).toEqual([]);
  });

  test('two pages do not overwrite each other', () => {
    const storage = new MemoryStorage();
    createUnsentTextStore(storage, 'one').save(left);
    createUnsentTextStore(storage, 'two').save({ ...left, savedAt: 6 });
    expect(createUnsentTextStore(storage, 'three').list('ada').map((entry) => entry.savedAt).sort()).toEqual([5, 6]);
  });
});

test('not every text is stored while the last change is not', async () => {
  const h = new Harness();
  const tab = h.tab();
  const sessions = tab.sessions();
  const { session } = sessions.open('ada', 'asset-1', 'Weekly plan');
  await h.settle();
  tab.setOnline(false);
  h.room.drop();
  await h.settle();
  append(docOf(session), 0, ' one');
  await h.advance(300);
  expect(sessions.allStored()).toBe(true);
  append(docOf(session), 0, ' two');
  const stored = () => tab.store.list('ada').flatMap((entry) => pmLines(entry.blocks));
  expect(sessions.allStored() ? stored() : ['asked']).not.toEqual(['Shared plan one']);
});
