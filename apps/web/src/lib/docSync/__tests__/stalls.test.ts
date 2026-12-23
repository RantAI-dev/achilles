// Calls and sockets that never answer, and what a person sees while something is under way.
import { describe, expect, test } from 'bun:test';
import type { DocSession } from '../types';
import { append, linesOf, pmLines } from './support/docs';
import { Harness, httpError, joined, type Tab } from './support/harness';

const docOf = (session: DocSession) => session.getSnapshot().doc!;

async function live() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  return { h, tab, session, doc: docOf(session) };
}

/** The next `times` calls of a dependency never answer. Says what signal each one got. */
function hang(tab: Tab, name: 'readState' | 'fetchTicket', times = 1): AbortSignal[] {
  const call = tab.deps[name] as (assetId: string, signal: AbortSignal) => Promise<never>;
  const signals: AbortSignal[] = [];
  tab.deps[name] = ((assetId: string, signal: AbortSignal) => {
    if (signals.length >= times) return call(assetId, signal);
    signals.push(signal);
    return new Promise<never>(() => {});
  }) as never;
  return signals;
}

describe('coming online with an open socket', () => {
  test('does not count as a failed attempt of the change in flight', async () => {
    const { h, tab, session, doc } = await live();
    h.room.holdAcks();
    append(doc, 0, ' waiting');
    await h.settle();
    const sockets = tab.sockets.length;
    for (let i = 0; i < 8; i += 1) {
      tab.setOnline(false);
      tab.setOnline(true);
      await h.advance(1_000);
    }
    expect(tab.sockets.length).toBe(sockets + 8);
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().unsent).toBe(1);
    h.room.releaseAcks();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().unsent).toBe(0);
  });
});

describe('a call without an answer', () => {
  test('a state read is aborted after a minute and tried again', async () => {
    const h = new Harness();
    const tab = h.tab();
    const signals = hang(tab, 'readState');
    const session = tab.open();
    await h.advance(59_000);
    expect(signals[0].aborted).toBe(false);
    await h.advance(20_000);
    expect(signals[0].aborted).toBe(true);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('a state read does not hold the turn of the next document', async () => {
    const h = new Harness();
    const tab = h.tab();
    hang(tab, 'readState');
    tab.open('asset-1');
    const second = tab.open('asset-2');
    await h.advance(90_000);
    expect(second.getSnapshot().phase).toBe('live');
  });

  test('a ticket is aborted after a minute and tried again', async () => {
    const h = new Harness();
    const tab = h.tab();
    const signals = hang(tab, 'fetchTicket');
    const session = tab.open();
    await h.advance(90_000);
    expect(signals[0].aborted).toBe(true);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('a socket that does not open is given up after 20 s', async () => {
    const h = new Harness();
    const tab = h.tab();
    tab.holdOpen = true;
    const session = tab.open();
    await h.advance(19_000);
    expect(tab.sockets.length).toBe(1);
    expect(tab.conn().closedByClient).toBe(false);
    await h.advance(3_000);
    expect(tab.sockets[0].conn.closedByClient).toBe(true);
    expect(tab.sockets.length).toBe(2);
    tab.openSockets();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('the question whether the session is alive counts as no answer after a minute', async () => {
    const { h, tab, session } = await live();
    tab.deps.sessionAlive = () => new Promise<boolean>(() => {});
    h.room.end(h.room.last(), 4401);
    await h.advance(61_000);
    expect(session.getSnapshot().notice).toEqual({ kind: 'connectionRefused' });
  });

  test('the read of a fresh copy after a refusal offers the words back and goes on', async () => {
    const { h, tab, session, doc } = await live();
    hang(tab, 'readState');
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.advance(90_000);
    expect(session.getSnapshot().phase).toBe('readOnly');
    expect(pmLines(session.getSnapshot().recovery!.blocks)).toEqual(['Shared plan refused']);
  });
});

describe('while something is under way', () => {
  const never = () => new Promise<never>(() => {});

  test('a refused change is named at once, before the fresh copy', async () => {
    const { h, tab, session, doc } = await live();
    tab.deps.readState = never;
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.settle();
    expect(session.getSnapshot().phase).toBe('loading');
    expect(session.getSnapshot().notice).toEqual({ kind: 'changeRefused', why: 'invalid' });
  });

  test('a refused sign-in locks the editor before the server says why', async () => {
    const { h, tab, session } = await live();
    tab.deps.sessionAlive = never;
    h.room.end(h.room.last(), 4401);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('stopped');
    expect(session.getSnapshot().editable).toBe(false);
  });

  test('a refetch keeps the editor open', async () => {
    const { h, tab, session } = await live();
    tab.deps.readState = never;
    h.room.end(h.room.last(), 4409, 'state_refetch');
    await h.settle();
    expect(session.getSnapshot().phase).toBe('reconnecting');
    expect(session.getSnapshot().editable).toBe(true);
  });

  test('a retry after a refused sign-in of the fresh read reads it before joining', async () => {
    const { h, tab, session, doc } = await live();
    tab.failState(httpError(401, 'unauthenticated'));
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.settle();
    const reads = tab.reads.length;
    session.retry();
    await h.settle();
    expect(tab.reads.length).toBe(reads + 1);
    expect(docOf(session)).not.toBe(doc);
    expect(linesOf(docOf(session))).toEqual(linesOf(h.room.doc));
  });

  test('a fresh read that is refused for good is tried again on continueEditing', async () => {
    const { h, tab, session, doc } = await live();
    tab.failState(httpError(422, 'invalid_request'));
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.settle();
    expect(session.getSnapshot().phase).toBe('readOnly');
    session.continueEditing();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(docOf(session))).toEqual(linesOf(h.room.doc));
  });

  test('typing just before the session is destroyed is kept', async () => {
    const { h, tab, session, doc } = await live();
    h.room.holdAcks();
    append(doc, 0, ' last words');
    session.destroy();
    expect(tab.store.list('ada').map((entry) => pmLines(entry.blocks))).toEqual([['Shared plan last words']]);
  });
});

describe('an own restore while a fresh copy is wanted', () => {
  test('a paused document asks at its own pace when the state is refused', async () => {
    const { h, tab, session } = await live();
    const before = h.room.snapshot();
    h.room.limit = 'onAuth';
    h.room.drop();
    await h.advance(3 * 60_000);
    tab.failState(httpError(422, 'invalid_request'), Infinity);
    const reads = tab.reads.length;
    session.restoreStarted();
    h.room.restore(before);
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.advance(5 * 60_000);
    expect(tab.reads.length).toBeGreaterThan(reads + 1);
    expect(tab.reads.length).toBeLessThan(reads + 30);
  });

  test('a copy read before the restore is not the one a refused change shows', async () => {
    const { h, tab, session, doc } = await live();
    const read = tab.deps.readState;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    tab.deps.readState = async (assetId, signal) => {
      const state = await read(assetId, signal);
      if (first) {
        first = false;
        await gate;
      }
      return state;
    };
    h.room.nextUpdate({ refuse: 4400 });
    append(doc, 0, ' refused');
    await h.settle();
    const before = h.room.snapshot();
    session.restoreStarted();
    h.room.restore(before);
    session.restoreSettled({ kind: 'restored', generation: 2 });
    release();
    await h.settle();
    expect(session.getSnapshot().generation).toBe(2);
    expect(session.getSnapshot().phase).toBe('readOnly');
    expect(pmLines(session.getSnapshot().recovery!.blocks)).toEqual(['Shared plan refused']);
  });
});

describe('a notice that was dismissed', () => {
  test('does not come back while the document stays paused', async () => {
    const h = new Harness();
    h.room.limit = 'onAuth';
    const session = h.tab().open();
    await h.advance(5_000);
    expect(session.getSnapshot().notice).toEqual({ kind: 'documentLimit' });
    session.dismissNotice();
    await h.advance(5 * 60_000);
    expect(session.getSnapshot().phase).toBe('paused');
    expect(session.getSnapshot().notice).toBeNull();
  });
});

describe('the role after access was lowered', () => {
  test('is unknown until the next SYNC', async () => {
    const { h, session, doc } = await live();
    h.room.nextUpdate({ refuse: 4403 });
    append(doc, 0, ' refused');
    await h.settle();
    for (let more = 0; more < 3; more += 1) {
      h.room.end(h.room.last(), 4403);
      await h.settle();
    }
    expect(session.getSnapshot().role).toBeNull();
    session.continueEditing();
    await h.settle();
    expect(session.getSnapshot().role).toBe('editor');
  });
});

test('a conflict that repeats for the copy already here is asked about ever more slowly', async () => {
  const { h, tab, session, doc } = await live();
  const current = h.room.generation;
  const read = tab.deps.readState;
  tab.deps.readState = async (assetId, signal) => ({ ...(await read(assetId, signal)), generation: current });
  h.room.generation = current + 1;
  h.room.end(h.room.last(), 4409);
  append(doc, 0, ' kept');
  const reads = tab.reads.length;
  await h.advance(30_000);
  expect(tab.reads.length - reads).toBeLessThan(10);
  h.room.generation = current;
  await h.advance(20_000);
  expect(session.getSnapshot().phase).toBe('live');
  expect(linesOf(h.room.doc)[0]).toBe('Shared plan kept');
});
