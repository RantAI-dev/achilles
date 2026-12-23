// A subscriber may destroy the session while it is in the middle of a step: nothing starts after that.
import { describe, expect, test } from 'bun:test';
import type { DocPhase, DocSession } from '../types';
import { append, linesOf } from './support/docs';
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

  test('between two changes that waited for a reconnect, the session goes no further', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    const doc = session.getSnapshot().doc!;
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(doc, 0, ' mine');
    h.room.holdAcks();
    tab.setOnline(true);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('draining');
    h.room.edit(() => append(h.room.doc, 1, ' one'));
    h.room.edit(() => append(h.room.doc, 1, ' two'));
    await h.settle();

    doc.on('afterTransaction', () => {
      if (linesOf(doc)[1].endsWith(' one')) session.destroy();
    });
    h.room.releaseAcks();
    await h.settle();
    expect(linesOf(doc)[1]).toBe('Second point one');
    expect(session.getSnapshot().phase).toBe('draining');
    expect(h.clock.nextDue()).toBe(Infinity);
  });
});
