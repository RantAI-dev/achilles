import { describe, expect, test } from 'bun:test';
import type { DocSession } from '../types';
import { createStateTurn } from '../stateTurn';
import { append, linesOf } from './support/docs';
import { Harness } from './support/harness';

const docOf = (session: DocSession) => session.getSnapshot().doc!;

async function setup() {
  const h = new Harness();
  const tab = h.tab();
  const sessions = tab.sessions();
  const open = async (assetId = 'asset-1', title = 'Weekly plan', userId = 'ada') => {
    const handle = sessions.open(userId, assetId, title);
    await h.settle();
    return handle;
  };
  return { h, tab, sessions, open };
}

// Plan 32.
describe('sharing and closing', () => {
  test('two opens of one document share a session', async () => {
    const { tab, open } = await setup();
    const first = await open();
    const second = await open();
    expect(second.session).toBe(first.session);
    expect(tab.sockets.length).toBe(1);
  });

  test('one release of two keeps it open', async () => {
    const { h, tab, open } = await setup();
    const first = await open();
    await open();
    first.release();
    await h.advance(60_000);
    expect(tab.conn().closedByClient).toBe(false);
  });

  test('after the last release a session with nothing unsent closes soon', async () => {
    const { h, tab, open } = await setup();
    const handle = await open();
    handle.release();
    await h.advance(200);
    expect(tab.conn().closedByClient).toBe(false);
    await h.advance(100);
    expect(tab.conn().closedByClient).toBe(true);
    const again = await open();
    expect(again.session).not.toBe(handle.session);
  });

  test('a session opened again before it closed is the same one', async () => {
    const { h, tab, open } = await setup();
    const first = await open();
    first.release();
    await h.advance(100);
    const second = await open();
    await h.advance(1_000);
    expect(second.session).toBe(first.session);
    expect(tab.conn().closedByClient).toBe(false);
  });

  test('releasing one handle twice does not release the other', async () => {
    const { h, tab, open } = await setup();
    const first = await open();
    await open();
    first.release();
    first.release();
    await h.advance(1_000);
    expect(tab.conn().closedByClient).toBe(false);
  });

  test('unsent changes go on until they are acknowledged', async () => {
    const { h, tab, sessions, open } = await setup();
    const handle = await open();
    h.room.holdAcks();
    append(docOf(handle.session), 0, ' late');
    handle.release();
    await h.advance(5_000);
    expect(tab.conn().closedByClient).toBe(false);
    expect(sessions.unsent()).toEqual([{ assetId: 'asset-1', title: 'Weekly plan', unsent: 1, recovery: null }]);
    h.room.releaseAcks();
    await h.advance(1_000);
    expect(tab.conn().closedByClient).toBe(true);
    expect(sessions.unsent()).toEqual([]);
  });

  test('a session with a recovery stays listed', async () => {
    const { h, sessions, open } = await setup();
    const handle = await open();
    h.room.nextUpdate({ refuse: 4400 });
    append(docOf(handle.session), 0, ' refused');
    await h.advance(5_000);
    handle.release();
    await h.advance(60_000);
    const [listed, ...rest] = sessions.unsent();
    expect(rest).toEqual([]);
    expect(listed).toMatchObject({ assetId: 'asset-1', title: 'Weekly plan', unsent: 0 });
    expect(listed.recovery).toEqual(handle.session.getSnapshot().recovery);
    expect(listed.recovery).not.toBeNull();
    expect((await open()).session).toBe(handle.session);
  });

  test('a session with a notice for the person is kept', async () => {
    const { h, open } = await setup();
    const handle = await open();
    h.room.end(h.room.last(), 4401);
    await h.settle();
    handle.release();
    await h.advance(60_000);
    const again = await open();
    expect(again.session).toBe(handle.session);
    expect(again.session.getSnapshot().notice).toEqual({ kind: 'connectionRefused' });
  });
});

// Plan 32.
describe('what the list says', () => {
  test('lists only documents with something to say, and tells subscribers', async () => {
    const { h, sessions, open } = await setup();
    let told = 0;
    const leave = sessions.subscribe(() => (told += 1));
    await open('asset-1', 'Weekly plan');
    const other = await open('asset-2', 'Roadmap');
    expect(sessions.unsent()).toEqual([]);
    h.room.holdAcks();
    const before = told;
    append(docOf(other.session), 0, ' x');
    await h.settle();
    expect(told).toBeGreaterThan(before);
    expect(sessions.unsent()).toEqual([{ assetId: 'asset-2', title: 'Roadmap', unsent: 1, recovery: null }]);
    const sent = told;
    h.room.releaseAcks();
    await h.settle();
    expect(told).toBeGreaterThan(sent);
    expect(sessions.unsent()).toEqual([]);
    leave();
    const left = told;
    append(docOf(other.session), 0, ' y');
    await h.settle();
    expect(told).toBe(left);
  });

  test('asks before leaving while something is unsent', async () => {
    const { h, sessions, open } = await setup();
    const { session } = await open();
    expect(sessions.needsLeaveQuestion()).toBe(false);
    h.room.holdAcks();
    append(docOf(session), 0, ' x');
    expect(sessions.needsLeaveQuestion()).toBe(true);
    await h.settle();
    h.room.releaseAcks();
    await h.settle();
    expect(sessions.needsLeaveQuestion()).toBe(false);
  });

  test('asks before leaving while a recovery is open', async () => {
    const { h, sessions, open } = await setup();
    const { session } = await open();
    h.room.nextUpdate({ refuse: 4400 });
    append(docOf(session), 0, ' x');
    await h.advance(5_000);
    expect(sessions.needsLeaveQuestion()).toBe(true);
    session.dismissRecovery();
    expect(sessions.needsLeaveQuestion()).toBe(false);
  });

  test('says whether every such text is stored', async () => {
    const { h, tab, sessions, open } = await setup();
    const { session } = await open();
    expect(sessions.allStored()).toBe(true);
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(docOf(session), 0, ' x');
    await h.advance(300);
    expect(sessions.allStored()).toBe(true);
    tab.storage.full = true;
    append(docOf(session), 0, ' y');
    await h.advance(300);
    expect(sessions.allStored()).toBe(false);
  });

  test('destroyAll closes every socket', async () => {
    const { h, tab, sessions, open } = await setup();
    await open('asset-1');
    await open('asset-2');
    sessions.destroyAll();
    await h.advance(60_000);
    expect(tab.sockets.map((socket) => socket.conn.closedByClient)).toEqual([true, true]);
    expect(sessions.unsent()).toEqual([]);
  });

  test('another person gets none of what was there', async () => {
    const { h, tab, sessions, open } = await setup();
    const { session } = await open();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(docOf(session), 0, ' of ada');
    await h.advance(300);
    expect(tab.store.list('ada').length).toBe(1);
    tab.userId = 'grace';
    const other = sessions.open('grace', 'asset-1', 'Weekly plan');
    tab.setOnline(true);
    await h.advance(5_000);
    expect(other.session).not.toBe(session);
    expect(tab.store.list('ada')).toEqual([]);
    expect(sessions.unsent()).toEqual([]);
    expect(linesOf(docOf(other.session))).toEqual(linesOf(h.room.doc));
  });
});

// Plan 3: state reads run one at a time.
describe('the turn of state reads', () => {
  test.each([null, 'locks'] as const)('lets the next one start when the one before is done (%p)', async (kind) => {
    // A stand-in for Web Locks: one holder at a time.
    let held: Promise<unknown> = Promise.resolve();
    const locks = {
      request: (_name: string, ...rest: unknown[]) => {
        const next = held.then(rest.at(-1) as () => Promise<unknown>);
        held = next.catch(() => {});
        return next;
      },
    } as unknown as LockManager;
    const turn = createStateTurn(kind === 'locks' ? locks : null);
    const order: string[] = [];
    let finish = () => {};
    const first = turn(() => {
      order.push('first');
      return new Promise<void>((_resolve, reject) => (finish = () => reject(new Error('refused'))));
    });
    const second = turn(async () => {
      order.push('second');
      return 2;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['first']);
    finish();
    await expect(first).rejects.toThrow('refused');
    expect(await second).toBe(2);
  });
});
