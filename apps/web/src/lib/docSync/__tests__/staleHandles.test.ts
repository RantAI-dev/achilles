// A handle kept from before a change of person, or before `destroyAll`, touches nothing.
import { describe, expect, test } from 'bun:test';
import { append } from './support/docs';
import { Harness } from './support/harness';

async function takenOver() {
  const h = new Harness();
  const tab = h.tab();
  const sessions = tab.sessions();
  const ada = sessions.open('ada', 'asset-1', 'Weekly plan');
  await h.settle();
  const bob = sessions.open('bob', 'asset-1', 'Weekly plan');
  await h.settle();
  h.room.holdAcks();
  append(bob.session.getSnapshot().doc!, 0, ' from bob');
  await h.settle();
  return { h, tab, sessions, ada, bob };
}

describe('the handle of the person before', () => {
  test('leaves the session of the next person listed', async () => {
    const { h, tab, sessions, ada } = await takenOver();
    ada.release();
    await h.advance(300);
    expect(sessions.needsLeaveQuestion()).toBe(true);
    expect(sessions.unsent().map((entry) => entry.unsent)).toEqual([1]);
    expect(tab.conn().closedByClient).toBe(false);
  });

  test('leaves that session reachable, so it ends with its person', async () => {
    const { h, tab, sessions, ada } = await takenOver();
    ada.release();
    await h.advance(300);
    const bobSocket = tab.conn();
    sessions.open('ada', 'asset-1', 'Weekly plan');
    await h.settle();
    expect(bobSocket.closedByClient).toBe(true);
  });

  test('does nothing after destroyAll either', async () => {
    const h = new Harness();
    const sessions = h.tab().sessions();
    const old = sessions.open('ada', 'asset-1', 'Weekly plan');
    await h.settle();
    sessions.destroyAll();
    const next = sessions.open('ada', 'asset-1', 'Weekly plan');
    await h.settle();
    old.release();
    await h.advance(300);
    expect(sessions.open('ada', 'asset-1', 'Weekly plan').session).toBe(next.session);
  });
});
