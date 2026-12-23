// A subscriber may destroy the session while it is in the middle of a step: nothing starts after that.
import { describe, expect, test } from 'bun:test';
import type { DocPhase, DocSession } from '../types';
import { append } from './support/docs';
import { Harness, joined } from './support/harness';

const steps: [string, DocPhase, (h: Harness, session: DocSession) => void][] = [
  [
    'a refused change',
    'loading',
    (h, session) => {
      h.room.nextUpdate({ refuse: 4400 });
      append(session.getSnapshot().doc!, 0, ' refused');
    },
  ],
  ['a conflict', 'loading', (h) => h.room.end(h.room.last(), 4409)],
  ['a refetch', 'reconnecting', (h) => h.room.end(h.room.last(), 4409, 'state_refetch')],
  ['a refused sign-in', 'stopped', (h) => h.room.end(h.room.last(), 4401)],
  ['a lost connection', 'reconnecting', (h) => h.room.drop()],
];

describe('destroyed by a subscriber', () => {
  test.each(steps)('in the middle of %s, the session starts nothing', async (_name, phase, happen) => {
    const h = new Harness();
    const tab = h.tab();
    let asked = 0;
    tab.deps.sessionAlive = async () => {
      asked += 1;
      return true;
    };
    const session = await joined(h, tab);
    let calls: number | null = null;
    session.subscribe(() => {
      if (session.getSnapshot().phase !== phase) return;
      calls = tab.calls.length;
      session.destroy();
    });
    happen(h, session);
    await h.settle();
    expect(calls).not.toBeNull();
    expect(tab.calls.length).toBe(Number(calls));
    expect(asked).toBe(0);
    expect(h.clock.nextDue()).toBe(Infinity);
  });
});
