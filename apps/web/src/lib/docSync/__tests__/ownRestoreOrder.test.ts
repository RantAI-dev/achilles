// An own restore against a refused sign-in, against somebody else's conflict, and after `destroy`.
import { describe, expect, test } from 'bun:test';
import type { DocSession, DocSnapshot } from '../types';
import { linesOf } from './support/docs';
import { Harness, httpError, joined, type Tab } from './support/harness';

const docOf = (session: DocSession) => session.getSnapshot().doc!;

async function live() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  return { h, tab, session };
}

/** Every restore notice the session showed, once per time it appeared. */
function restoredSaid(session: DocSession): string[] {
  const said: string[] = [];
  let last: DocSnapshot['notice'] = null;
  session.subscribe(() => {
    const { notice } = session.getSnapshot();
    if (notice !== last && notice?.kind === 'restored') said.push(notice.by);
    last = notice;
  });
  return said;
}

async function expectOnlyRetryJoins(h: Harness, tab: Tab, session: DocSession) {
  const sockets = tab.sockets.length;
  await h.advance(10 * 60_000);
  tab.setOnline(false);
  tab.setOnline(true);
  await h.settle();
  expect(tab.sockets.length).toBe(sockets);
  expect(session.getSnapshot().phase).toBe('stopped');
  session.retry();
  await h.advance(10_000);
  expect(session.getSnapshot().phase).toBe('live');
  expect(linesOf(docOf(session))).toEqual(linesOf(h.room.doc));
}

describe('an own restore after a refused sign-in', () => {
  test('loads nothing into a socket when the read of its conflict was refused', async () => {
    const { h, tab, session } = await live();
    session.restoreStarted();
    tab.failState(httpError(401, 'unauthenticated'));
    h.room.restore(h.room.snapshot());
    await h.settle();
    expect(session.getSnapshot().phase).toBe('stopped');
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    expect(session.getSnapshot().generation).toBe(2);
    await expectOnlyRetryJoins(h, tab, session);
  });

  test('does not run the probe a paused document had coming', async () => {
    const { h, tab, session } = await live();
    h.room.limit = 'onAuth';
    h.room.drop();
    await h.advance(3 * 60_000);
    expect(session.getSnapshot().phase).toBe('paused');
    session.restoreStarted();
    tab.failState(httpError(401, 'unauthenticated'));
    h.room.restore(h.room.snapshot());
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    expect(session.getSnapshot().phase).toBe('stopped');
    h.room.limit = null;
    // A second restore from the history panel reads again; the probe noted before must stay dropped.
    session.restoreStarted();
    session.restoreSettled({ kind: 'restored', generation: 2 });
    await h.settle();
    await expectOnlyRetryJoins(h, tab, session);
  });
});

describe("an own restore behind somebody else's", () => {
  async function theirsThenMine(settleBeforeTheirs: boolean) {
    const context = await live();
    const { h, tab, session } = context;
    const said = restoredSaid(session);
    session.restoreStarted();
    if (settleBeforeTheirs) {
      h.room.restore(h.room.snapshot());
      session.restoreSettled({ kind: 'restored', generation: 3 });
      await h.settle();
    } else {
      h.room.restore(h.room.snapshot());
      await h.settle();
      session.restoreSettled({ kind: 'restored', generation: 3 });
      await h.settle();
    }
    expect(session.getSnapshot().generation).toBe(2);
    const reads = tab.reads.length;
    h.room.restore(h.room.snapshot());
    await h.settle();
    expect(session.getSnapshot().generation).toBe(3);
    expect(tab.reads.length).toBe(reads + 1);
    return { ...context, said };
  }

  test('is said once and as mine when theirs loaded before the outcome', async () => {
    const { said } = await theirsThenMine(false);
    expect(said).toEqual(['me']);
  });

  test('is said once and as mine when theirs loads after the outcome', async () => {
    const { said } = await theirsThenMine(true);
    expect(said).toEqual(['me']);
  });
});

test('a restore that settles after destroy starts nothing', async () => {
  const { h, tab, session } = await live();
  h.room.end(h.room.last(), 4401);
  await h.settle();
  session.restoreStarted();
  session.destroy();
  const calls = tab.calls.length;
  session.restoreSettled({ kind: 'restored', generation: 2 });
  session.restoreStarted();
  session.restoreSettled({ kind: 'restored', generation: 2 });
  await h.advance(10 * 60_000);
  expect(tab.calls.length).toBe(calls);
});
