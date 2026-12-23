import { describe, expect, test } from 'bun:test';
import type { DocSession, UnsentText } from '../types';
import { createUnsentTextStore } from '../unsentText';
import { append, linesOf, pmLines } from './support/docs';
import { Harness, joined, type Tab } from './support/harness';
import { MemoryStorage } from './support/storage';

const docOf = (session: DocSession) => session.getSnapshot().doc!;
const stored = (tab: Tab) => tab.store.list(tab.userId);
const storedLines = (tab: Tab) => stored(tab).map((entry) => pmLines(entry.blocks));

async function away() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  tab.setOnline(false);
  h.room.drop();
  await h.settle();
  return { h, tab, session, doc: docOf(session) };
}

// Plan 30.
describe('text kept while it is unsent', () => {
  test('keeps the touched blocks with what names them', async () => {
    const { h, tab, doc } = await away();
    append(doc, 1, ' unsent');
    await h.advance(300);
    const entries = stored(tab);
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatchObject({ userId: 'ada', assetId: 'asset-1', title: 'Weekly plan' });
    expect(entries[0].savedAt).toBe(tab.saves.at(-1)!.at);
    expect(pmLines(entries[0].blocks)).toEqual(['Second point unsent']);
  });

  test('saves only so often while typing, and ends on the last text', async () => {
    const { h, tab, doc } = await away();
    for (let i = 0; i < 60; i += 1) {
      append(doc, 0, 'a');
      await h.advance(50);
    }
    const times = tab.saves.map((save) => save.at);
    expect(times.length).toBeGreaterThan(5);
    for (let i = 1; i < times.length; i += 1) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(300);
    await h.advance(300);
    expect(storedLines(tab)).toEqual([[`Shared plan${'a'.repeat(60)}`]]);
  });

  test('saves at once when the page is hidden', async () => {
    const { h, tab, doc } = await away();
    append(doc, 0, ' first');
    await h.advance(300);
    append(doc, 0, ' middle');
    append(doc, 0, ' last');
    tab.setVisible(false);
    await h.settle();
    expect(storedLines(tab)).toEqual([['Shared plan first middle last']]);
  });

  test('keeps a change that was sent and not yet acknowledged', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    h.room.holdAcks();
    append(docOf(session), 0, ' in flight');
    await h.advance(300);
    expect(storedLines(tab)).toEqual([['Shared plan in flight']]);
  });

  test('is removed when everything is acknowledged', async () => {
    const { h, tab, doc } = await away();
    append(doc, 0, ' gone soon');
    await h.advance(300);
    tab.setOnline(true);
    await h.advance(300);
    expect(stored(tab)).toEqual([]);
  });

  test('keeps an open recovery in the same entry until it is dismissed', async () => {
    const { h, tab, session, doc } = await away();
    append(doc, 0, ' refused');
    h.room.nextUpdate({ refuse: 4400 });
    tab.setOnline(true);
    await h.advance(5_000);
    expect(storedLines(tab)).toEqual([['Shared plan refused']]);
    session.continueEditing();
    await h.settle();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(docOf(session), 1, ' queued');
    await h.advance(300);
    expect(stored(tab).length).toBe(1);
    expect(storedLines(tab)[0].sort()).toEqual(['Second point queued', 'Shared plan refused']);
    tab.setOnline(true);
    await h.advance(5_000);
    expect(storedLines(tab)).toEqual([['Shared plan refused']]);
    session.dismissRecovery();
    await h.advance(300);
    expect(stored(tab)).toEqual([]);
  });

  test('destroy removes nothing unsent', async () => {
    const { h, tab, session, doc } = await away();
    append(doc, 0, ' left behind');
    await h.advance(300);
    session.destroy();
    await h.advance(60_000);
    expect(storedLines(tab)).toEqual([['Shared plan left behind']]);
  });

  test('a full storage does not stop the session', async () => {
    const { h, tab, session, doc } = await away();
    tab.storage.full = true;
    append(doc, 0, ' still here');
    tab.setVisible(false);
    await h.advance(1_000);
    expect(tab.saves.at(-1)!.stored).toBe(false);
    expect(session.getSnapshot().unsent).toBe(1);
    tab.setVisible(true);
    tab.setOnline(true);
    await h.advance(1_000);
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan still here');
  });

  test('gives the queued text to copy while it is queued', async () => {
    const { h, tab, session, doc } = await away();
    expect(session.unsentCopy()).toBeNull();
    append(doc, 1, ' copy me');
    const copy = session.unsentCopy()!;
    expect(pmLines(copy.blocks)).toEqual(['Second point copy me']);
    expect(copy.deletionsLost).toBe(false);
    tab.setOnline(true);
    await h.settle();
    expect(session.unsentCopy()).toBeNull();
  });
});

// Plan 31.
describe('the store', () => {
  const entry = (userId: string, assetId: string, text = 'words'): UnsentText => ({
    userId,
    assetId,
    title: `Title of ${assetId}`,
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    savedAt: 5,
  });
  const byAsset = (entries: UnsentText[]) => [...entries].sort((a, b) => a.assetId.localeCompare(b.assetId));

  function setup() {
    const storage = new MemoryStorage();
    storage.setItem('achilles.theme', 'dark');
    return { storage, store: createUnsentTextStore(storage) };
  }

  test('keeps one key for each person and document', () => {
    const { storage, store } = setup();
    expect(store.save(entry('ada', 'a'))).toBe(true);
    store.save(entry('ada', 'b'));
    store.save(entry('grace', 'a'));
    store.save(entry('ada', 'a', 'newer words'));
    expect(storage.keys().length).toBe(4);
    expect(byAsset(store.list('ada'))).toEqual([entry('ada', 'a', 'newer words'), entry('ada', 'b')]);
    expect(store.list('grace')).toEqual([entry('grace', 'a')]);
  });

  test('is read again by a new store', () => {
    const { storage, store } = setup();
    store.save(entry('ada', 'a'));
    expect(createUnsentTextStore(storage).list('ada')).toEqual([entry('ada', 'a')]);
  });

  test('removes one entry', () => {
    const { store } = setup();
    store.save(entry('ada', 'a'));
    store.save(entry('ada', 'b'));
    store.remove('ada', 'a');
    expect(store.list('ada')).toEqual([entry('ada', 'b')]);
  });

  test('removes what anyone else left and nothing more', () => {
    const { storage, store } = setup();
    store.save(entry('ada', 'a'));
    store.save(entry('grace', 'a'));
    store.save(entry('linus', 'b'));
    store.removeOthers('ada');
    expect(store.list('ada')).toEqual([entry('ada', 'a')]);
    expect(store.list('grace')).toEqual([]);
    expect(store.list('linus')).toEqual([]);
    expect(storage.keys().length).toBe(2);
    expect(storage.getItem('achilles.theme')).toBe('dark');
  });

  test('a full storage answers false', () => {
    const { storage, store } = setup();
    storage.full = true;
    expect(store.save(entry('ada', 'a'))).toBe(false);
    expect(store.list('ada')).toEqual([]);
  });

  test('a blocked storage never throws', () => {
    const { storage, store } = setup();
    storage.blocked = true;
    expect(store.save(entry('ada', 'a'))).toBe(false);
    expect(store.list('ada')).toEqual([]);
    expect(() => store.remove('ada', 'a')).not.toThrow();
    expect(() => store.removeOthers('ada')).not.toThrow();
  });

  test('no storage at all answers false', () => {
    const store = createUnsentTextStore(null);
    expect(store.save(entry('ada', 'a'))).toBe(false);
    expect(store.list('ada')).toEqual([]);
    expect(() => store.remove('ada', 'a')).not.toThrow();
    expect(() => store.removeOthers('ada')).not.toThrow();
  });

  test('a value that does not parse is deleted and skipped', () => {
    const { storage, store } = setup();
    store.save(entry('ada', 'a'));
    const before = new Set(storage.keys());
    store.save(entry('ada', 'b'));
    const damaged = storage.keys().find((key) => !before.has(key))!;
    storage.setItem(damaged, '{"userId":');
    expect(store.list('ada')).toEqual([entry('ada', 'a')]);
    expect(storage.keys()).not.toContain(damaged);
  });
});
