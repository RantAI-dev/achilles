// While the queue drains, what other people write waits.
import { expect, test } from 'bun:test';
import { append, linesOf } from './support/docs';
import { Harness, joined } from './support/harness';

test("another person's update stays unseen until the queue is acknowledged", async () => {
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

  // Bob joins only now and writes a block of his own text, so nothing held back hides it in Yjs.
  const bob = await joined(h, h.tab('bob'));
  append(bob.getSnapshot().doc!, 1, ' from bob');
  await h.settle();
  expect(linesOf(h.room.doc)[1]).toBe('Second point from bob');
  expect(tab.conn().stage).toBe('joined');
  expect(linesOf(doc)[1]).toBe('Second point');

  h.room.releaseAcks();
  await h.settle();
  expect(session.getSnapshot().phase).toBe('live');
  expect(linesOf(doc)).toEqual(['Shared plan mine', 'Second point from bob']);
});
