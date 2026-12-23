// The browser asks before the page closes only while text would be lost.
import { describe, expect, test } from 'bun:test';
import { askBeforeLosingText } from '../leaveGuard';
import type { DocSession } from '../types';
import { createUnsentTextStore } from '../unsentText';
import { append } from './support/docs';
import { Harness } from './support/harness';
import { MemoryStorage } from './support/storage';

/** Holds the listeners the guard adds, as a window would. */
function page() {
  const listeners = new Set<(event: BeforeUnloadEvent) => void>();
  return {
    listeners,
    target: {
      addEventListener: (type: string, run: unknown) => {
        if (type === 'beforeunload') listeners.add(run as (event: BeforeUnloadEvent) => void);
      },
      removeEventListener: (type: string, run: unknown) => {
        if (type === 'beforeunload') listeners.delete(run as (event: BeforeUnloadEvent) => void);
      },
    } as unknown as Window,
    asks() {
      let asked = false;
      for (const run of listeners) run({ preventDefault: () => (asked = true) } as unknown as BeforeUnloadEvent);
      return asked;
    },
  };
}

async function setup() {
  const h = new Harness();
  const tab = h.tab();
  const storage = new MemoryStorage();
  const sessions = (await import('../sessions')).createDocSessions({
    ...tab.deps,
    unsentText: createUnsentTextStore(storage),
  });
  const win = page();
  askBeforeLosingText(sessions, win.target);
  const handle = sessions.open('ada', 'asset-1', 'Weekly plan');
  await h.settle();
  const doc = () => (handle.session as DocSession).getSnapshot().doc!;
  const goAway = async () => {
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
  };
  return { h, tab, storage, sessions, win, doc, goAway, session: handle.session };
}

describe('leaving the page', () => {
  test('nothing is listened for while there is nothing unsent', async () => {
    const { win } = await setup();
    expect(win.listeners.size).toBe(0);
  });

  test('asks while a change is not in the store yet, and stops once it is', async () => {
    const { h, win, doc, goAway } = await setup();
    await goAway();
    append(doc(), 0, ' typed');
    await h.settle();
    expect(win.listeners.size).toBe(1);
    expect(win.asks()).toBe(true);
    await h.advance(300);
    expect(win.listeners.size).toBe(0);
  });

  test('asks while the store refuses the text', async () => {
    const { h, win, doc, goAway, storage } = await setup();
    await goAway();
    storage.full = true;
    append(doc(), 0, ' typed');
    await h.advance(1_000);
    expect(win.listeners.size).toBe(1);
    expect(win.asks()).toBe(true);
  });

  test('follows the store: it lets go when a later write succeeds', async () => {
    const { h, win, doc, goAway, storage } = await setup();
    await goAway();
    storage.full = true;
    append(doc(), 0, ' typed');
    await h.advance(1_000);
    expect(win.listeners.size).toBe(1);
    storage.full = false;
    append(doc(), 0, ' more');
    await h.advance(1_000);
    expect(win.listeners.size).toBe(0);
  });

  test('lets go when the server has everything', async () => {
    const { h, tab, win, doc, goAway, storage } = await setup();
    await goAway();
    storage.full = true;
    append(doc(), 0, ' typed');
    await h.advance(1_000);
    expect(win.listeners.size).toBe(1);
    tab.setOnline(true);
    await h.advance(2_000);
    expect(win.listeners.size).toBe(0);
  });

  test('does not ask for a session that ended with its text stored', async () => {
    const { h, tab, win, doc, session } = await setup();
    h.room.holdAcks();
    append(doc(), 0, ' typed');
    await h.settle();
    expect(win.listeners.size).toBe(1);
    await h.advance(300);
    tab.alive = false;
    h.room.endSession('ada');
    await h.settle();
    expect(session.getSnapshot().notice?.kind).toBe('signedOut');
    expect(session.getSnapshot().unsent).toBe(1);
    expect(win.listeners.size).toBe(0);
  });

  test('takes the listener away with the sessions', async () => {
    const { h, win, sessions, doc, goAway, storage } = await setup();
    await goAway();
    storage.full = true;
    append(doc(), 0, ' typed');
    await h.advance(1_000);
    expect(win.listeners.size).toBe(1);
    sessions.destroyAll();
    expect(win.listeners.size).toBe(0);
  });
});
