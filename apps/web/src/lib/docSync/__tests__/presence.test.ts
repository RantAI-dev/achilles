import { describe, expect, test } from 'bun:test';
import type { PeerAwareness } from '../types';
import { Harness, joined, type Tab } from './support/harness';
import * as wire from './support/wire';

/** The states of the awareness frames of one socket, null for a clear. */
const states = (tab: Tab, socket = tab.sockets.length - 1) =>
  tab.sockets[socket].conn
    .framesOf(wire.TAG.awareness)
    .map((frame) => (frame.bytes.length === 1 ? null : (JSON.parse(wire.fromUtf8(frame.bytes.slice(1))) as unknown)));

async function live() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  await h.advance(1_000);
  return { h, tab, session };
}

// Plan 29.
describe('sending awareness', () => {
  test('sends a frame at most ten times a second and ends on the last state', async () => {
    const { h, tab, session } = await live();
    for (let i = 0; i < 100; i += 1) {
      session.setAwareness({ caret: i });
      await h.advance(10);
    }
    expect(states(tab).length).toBeLessThanOrEqual(11);
    expect(states(tab).length).toBeGreaterThanOrEqual(9);
    await h.advance(200);
    expect(states(tab).at(-1)).toEqual({ caret: 99 });
  });

  test('of states set together, the last wins', async () => {
    const { h, tab, session } = await live();
    for (const caret of [1, 2, 3]) session.setAwareness({ caret });
    await h.advance(200);
    expect(states(tab).length).toBeLessThanOrEqual(2);
    expect(states(tab).at(-1)).toEqual({ caret: 3 });
  });

  test('a clear goes at once and nothing older follows it', async () => {
    const { h, tab, session } = await live();
    session.setAwareness({ caret: 1 });
    session.setAwareness({ caret: 2 });
    session.setAwareness(null);
    await h.settle();
    expect(states(tab).at(-1)).toBeNull();
    await h.advance(1_000);
    expect(states(tab).at(-1)).toBeNull();
  });

  test('sends the state again after every SYNC', async () => {
    const { h, tab, session } = await live();
    session.setAwareness({ caret: 7 });
    await h.advance(500);
    for (const socket of [1, 2]) {
      h.room.drop();
      await h.advance(20_000);
      expect(states(tab, socket)).toEqual([{ caret: 7 }]);
    }
  });

  test('a state set while away arrives after the SYNC', async () => {
    const { h, tab, session } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    session.setAwareness({ caret: 9 });
    await h.advance(1_000);
    tab.setOnline(true);
    await h.advance(1_000);
    expect(states(tab)).toEqual([{ caret: 9 }]);
    expect(h.room.invalid).toBe(0);
  });

  test('a state the server would refuse for its length is not sent', async () => {
    const { h, tab, session } = await live();
    session.setAwareness({ note: 'n'.repeat(10_000) });
    await h.advance(1_000);
    expect(states(tab).filter((state) => state !== null)).toEqual([]);
    expect(tab.sockets.length).toBe(1);
    expect(session.getSnapshot().phase).toBe('live');
  });
});

// Plan 29.
describe('receiving', () => {
  const peer: PeerAwareness = { connId: 'c-9', userId: 'grace', displayName: 'Grace', role: 'editor', state: { caret: 2 } };

  test('gives every AWARENESS frame until the listener leaves', async () => {
    const { h, session } = await live();
    const seen: PeerAwareness[] = [];
    const leave = session.onAwareness((next) => seen.push(next));
    h.room.awareness(peer);
    h.room.awareness({ ...peer, state: null });
    await h.settle();
    expect(seen).toEqual([peer, { ...peer, state: null }]);
    leave();
    h.room.awareness(peer);
    await h.settle();
    expect(seen.length).toBe(2);
  });

  test('gives COMMENTS frames, and null after each SYNC but the first', async () => {
    const h = new Harness();
    const session = h.tab().open();
    const seen: (string | null)[] = [];
    const leave = session.onComments((threadId) => seen.push(threadId));
    await h.settle();
    expect(seen).toEqual([]);
    h.room.comment('thread-1', 'created');
    await h.settle();
    expect(seen).toEqual(['thread-1']);
    h.room.drop();
    await h.advance(5_000);
    expect(seen).toEqual(['thread-1', null]);
    leave();
    h.room.comment('thread-2', 'updated');
    await h.settle();
    expect(seen.length).toBe(2);
  });
});
