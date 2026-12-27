// A listener that comes late is told who is there: the last state of each connection.
import { describe, expect, test } from 'bun:test';
import type { PeerAwareness } from '../types';
import { Harness, joined } from './support/harness';

const peer = (connId: string, caret: number | null): PeerAwareness => ({
  connId,
  userId: `user-${connId}`,
  displayName: `Name of ${connId}`,
  role: 'editor',
  state: caret === null ? null : { caret },
});

async function live() {
  const h = new Harness();
  const session = await joined(h, h.tab());
  const tell = async (next: PeerAwareness) => {
    h.room.awareness(next);
    await h.settle();
  };
  const told = () => {
    const seen: PeerAwareness[] = [];
    session.onAwareness((next) => seen.push(next))();
    return seen;
  };
  return { h, session, tell, told };
}

describe('a listener that comes after others spoke', () => {
  test('is told the last state of each connection at once', async () => {
    const { session, tell, told } = await live();
    session.onAwareness(() => {});
    await tell(peer('a', 1));
    await tell(peer('b', 2));
    await tell(peer('a', 3));
    expect(told()).toEqual([peer('a', 3), peer('b', 2)]);
  });

  test('is told what came before anybody listened', async () => {
    const { tell, told } = await live();
    await tell(peer('a', 1));
    expect(told()).toEqual([peer('a', 1)]);
  });

  test('is not told of a connection that left', async () => {
    const { tell, told } = await live();
    await tell(peer('a', 1));
    await tell(peer('b', 2));
    await tell(peer('a', null));
    expect(told()).toEqual([peer('b', 2)]);
  });

  test('is told nothing of the join before', async () => {
    const { h, session, tell, told } = await live();
    await tell(peer('a', 1));
    h.room.holdSync();
    h.room.drop();
    await h.advance(20_000);
    expect(session.getSnapshot().phase).not.toBe('live');
    expect(told()).toEqual([]);
    h.room.releaseSync();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(told()).toEqual([]);
  });

  test('one that fails does not keep the others from hearing', async () => {
    const { tell, told, session } = await live();
    await tell(peer('a', 1));
    expect(() =>
      session.onAwareness(() => {
        throw new Error('listener');
      }),
    ).not.toThrow();
    expect(told()).toEqual([peer('a', 1)]);
  });
});
