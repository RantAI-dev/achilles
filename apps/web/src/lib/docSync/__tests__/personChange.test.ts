// A change of person is over before the list tells anybody, whatever a subscriber then does.
import { expect, test } from 'bun:test';
import type { DocSessions } from '../sessions';
import { append } from './support/docs';
import { Harness } from './support/harness';

test('a subscriber that opens the document of the person before does not hand it to the next one', async () => {
  const h = new Harness();
  const tab = h.tab();
  const sessions = tab.sessions();
  const ada = sessions.open('ada', 'asset-1', 'Weekly plan');
  await h.settle();
  h.room.holdAcks();
  append(ada.session.getSnapshot().doc!, 0, ' from ada');
  await h.advance(1_000);

  expect(tab.store.list('ada')).toHaveLength(1);

  const again: ReturnType<DocSessions['open']>[] = [];
  let textLeft: number | null = null;
  sessions.subscribe(() => {
    if (again.length > 0 || sessions.unsent().length > 0) return;
    textLeft = tab.store.list('ada').length;
    again.push(sessions.open('ada', 'asset-1', 'Weekly plan'));
  });
  const bob = sessions.open('bob', 'asset-1', 'Weekly plan');
  await h.settle();

  expect(again).toHaveLength(1);
  expect(Number(textLeft)).toBe(0);
  expect(bob.session).not.toBe(again[0].session);
  expect(bob.session).not.toBe(ada.session);
});
