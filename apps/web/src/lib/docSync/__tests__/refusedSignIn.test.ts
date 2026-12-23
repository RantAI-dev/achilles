// A refused change stays refused when the read of the fresh copy meets a refused sign-in.
import { describe, expect, test } from 'bun:test';
import type { DocSession } from '../types';
import { append, linesOf } from './support/docs';
import { Harness, httpError, joined, type Tab } from './support/harness';

const docOf = (session: DocSession) => session.getSnapshot().doc!;

async function refusedThenSignedOut() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  tab.failState(httpError(401, 'unauthenticated'));
  h.room.nextUpdate({ refuse: 4400 });
  append(docOf(session), 0, ' refused');
  await h.settle();
  expect(session.getSnapshot().phase).toBe('stopped');
  return { h, tab, session };
}

async function expectStillRefused(h: Harness, tab: Tab, session: DocSession) {
  await h.settle();
  const sockets = tab.sockets.length;
  await h.advance(10 * 60_000);
  expect(tab.sockets.length).toBe(sockets);
  expect(session.getSnapshot().phase).toBe('readOnly');
  expect(session.getSnapshot().notice).toEqual({ kind: 'changeRefused', why: 'invalid' });
  expect(linesOf(docOf(session))).toEqual(linesOf(h.room.doc));
  session.continueEditing();
  await h.advance(10_000);
  expect(session.getSnapshot().phase).toBe('live');
}

describe('a refused change whose fresh copy met a refused sign-in', () => {
  test('is shown read only after retry, until the person goes on', async () => {
    const { h, tab, session } = await refusedThenSignedOut();
    session.retry();
    await expectStillRefused(h, tab, session);
  });

  test('is shown read only after an own restore, until the person goes on', async () => {
    const { h, tab, session } = await refusedThenSignedOut();
    session.restoreStarted();
    session.restoreSettled({ kind: 'restored', generation: 1 });
    await expectStillRefused(h, tab, session);
  });
});
