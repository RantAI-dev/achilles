// Ending a session ends the whole of it, whatever a part of it throws.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { append } from './support/docs';
import { Harness, joined, type Tab } from './support/harness';

let reported: ReturnType<typeof spyOn<Console, 'error'>> | null = null;
afterEach(() => reported?.mockRestore());

const fail = () => {
  throw new Error('secret words of Weekly plan');
};

const breaks: [string, (tab: Tab) => void][] = [
  [
    'the last save throws',
    (tab) => {
      const { save } = tab.store;
      tab.store.save = () => {
        tab.store.save = save;
        return fail();
      };
    },
  ],
  ['closing the socket throws', (tab) => void (tab.sockets[0].close = fail)],
];

describe('destroying a session', () => {
  test.each(breaks)('when %s, nothing of it stays at work', async (_name, breakIt) => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    h.room.holdAcks();
    const doc = session.getSnapshot().doc!;
    append(doc, 0, ' typed');
    await h.settle();
    breakIt(tab);
    reported = spyOn(console, 'error').mockImplementation(() => {});

    session.destroy();
    // One report, with nothing of the document or the error in it.
    expect(reported.mock.calls).toEqual([['Closing a document session: one step failed.']]);
    expect(tab.closeListeners.size).toBe(0);
    const saves = tab.saves.length;
    append(doc, 0, ' after');
    await h.advance(60_000);
    expect(tab.saves.length).toBe(saves);
  });

  test('saves the text before it ends, also when a later step throws', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    h.room.holdAcks();
    append(session.getSnapshot().doc!, 0, ' typed');
    await h.settle();
    tab.sockets[0].close = fail;
    reported = spyOn(console, 'error').mockImplementation(() => {});

    session.destroy();
    expect(tab.store.list('ada').map((entry) => entry.assetId)).toEqual(['asset-1']);
  });
});
