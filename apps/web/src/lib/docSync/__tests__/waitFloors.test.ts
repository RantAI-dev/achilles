// A wait the server asked for is not cut short by the page coming online or into view.
import { describe, expect, test } from 'bun:test';
import { Harness, httpError, joined, type Tab } from './support/harness';

const busy = () => httpError(503, 'unavailable', 30);

const hideAndShow = (tab: Tab) => {
  tab.setVisible(false);
  tab.setVisible(true);
};
const offAndOn = (tab: Tab) => {
  tab.setOnline(false);
  tab.setOnline(true);
};

async function refusedJoin() {
  const h = new Harness();
  const tab = h.tab();
  h.room.limit = 'onHello';
  const session = tab.open();
  await h.advance(10_000);
  expect(session.getSnapshot().notice).toEqual({ kind: 'temporarilyUnavailable' });
  h.room.limit = null;
  return { h, tab, session };
}

describe('Retry-After', () => {
  test.each([
    ['hidden and shown', hideAndShow],
    ['offline and online', offAndOn],
  ])('holds when the page is %s', async (_name, change) => {
    const h = new Harness();
    const tab = h.tab();
    tab.failState(busy());
    const session = tab.open();
    await h.advance(1_000);
    change(tab);
    await h.advance(27_000);
    expect(tab.reads.length).toBe(1);
    await h.advance(5_000);
    expect(tab.reads.length).toBe(2);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('that came due while offline runs on coming online', async () => {
    const h = new Harness();
    const tab = h.tab();
    tab.failState(busy());
    const session = tab.open();
    await h.advance(1_000);
    tab.setOnline(false);
    await h.advance(60_000);
    expect(tab.reads.length).toBe(1);
    tab.setOnline(true);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
  });
});

describe('a refused join', () => {
  test('keeps its five minutes through a network change', async () => {
    const { h, tab, session } = await refusedJoin();
    const sockets = tab.sockets.length;
    offAndOn(tab);
    await h.advance(4 * 60_000);
    expect(tab.sockets.length).toBe(sockets);
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('is left at once by retry', async () => {
    const { h, tab, session } = await refusedJoin();
    const sockets = tab.sockets.length;
    session.retry();
    await h.settle();
    expect(tab.sockets.length).toBe(sockets + 1);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('keeps its five minutes over an own restore', async () => {
    const { h, tab, session } = await refusedJoin();
    const sockets = tab.sockets.length;
    session.restoreStarted();
    h.room.restore(h.room.snapshot());
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    offAndOn(tab);
    await h.advance(4 * 60_000);
    expect(tab.sockets.length).toBe(sockets);
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().generation).toBe(2);
  });
});

test('a limit on a live document keeps its two seconds through a network change', async () => {
  const h = new Harness();
  const tab = h.tab();
  await joined(h, tab);
  h.room.end(h.room.last(), 4429);
  await h.settle();
  offAndOn(tab);
  await h.advance(1_900);
  expect(tab.sockets.length).toBe(1);
  await h.advance(200);
  expect(tab.sockets.length).toBe(2);
});

test('another tab closing a document does not shorten a Retry-After', async () => {
  const h = new Harness();
  const tab = h.tab();
  h.room.limit = 'onAuth';
  const session = tab.open();
  await h.advance(5_000);
  expect(session.getSnapshot().phase).toBe('paused');
  tab.failState(busy());
  session.restoreStarted();
  h.room.restore(h.room.snapshot());
  session.restoreSettled({ kind: 'restored', generation: 2 });
  await h.settle();
  const reads = tab.reads.length;
  const sockets = tab.sockets.length;
  h.tab().deps.peers.socketClosed();
  await h.advance(25_000);
  expect(tab.reads.length).toBe(reads);
  expect(tab.sockets.length).toBe(sockets);
});

describe('an own restore while the read of the last one waits', () => {
  async function restoredTwice(firstRead: unknown) {
    const h = new Harness();
    const tab = h.tab();
    h.room.limit = 'onAuth';
    const session = tab.open();
    await h.advance(5_000);
    expect(session.getSnapshot().phase).toBe('paused');
    tab.failState(firstRead);
    const restore = async (generation: number) => {
      session.restoreStarted();
      h.room.restore(h.room.snapshot());
      session.restoreSettled({ kind: 'restored', generation });
      await h.settle();
    };
    await restore(2);
    const reads = tab.reads.length;
    await restore(3);
    h.room.limit = null;
    return { h, tab, session, reads };
  }

  test('leaves a Retry-After in place, and that read says it', async () => {
    const { h, tab, session, reads } = await restoredTwice(busy());
    await h.advance(27_000);
    expect(tab.reads.length).toBe(reads);
    await h.advance(5_000);
    expect(tab.reads.length).toBe(reads + 1);
    expect(session.getSnapshot().generation).toBe(3);
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'me' });
  });

  test('brings a read without one forward', async () => {
    const { tab, session, reads } = await restoredTwice(httpError(503, 'unavailable'));
    expect(tab.reads.length).toBe(reads + 1);
    expect(session.getSnapshot().generation).toBe(3);
  });
});
