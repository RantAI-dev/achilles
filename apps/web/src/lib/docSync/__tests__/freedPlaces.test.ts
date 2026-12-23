// Tabs are told of a socket that closed only when its end may have freed a place.
import { describe, expect, test } from 'bun:test';
import { Harness, joined } from './support/harness';

describe('a join refused at auth', () => {
  test('does not wake the other tabs, so two of them do not wake each other for ever', async () => {
    const h = new Harness();
    h.room.limit = 'onAuth';
    const tabs = [h.tab(), h.tab()];
    for (const tab of tabs) tab.open();
    await h.advance(5 * 60_000);
    for (const tab of tabs) {
      expect(tab.socketCloses).toBe(0);
      // A first try, its probe, and then one every 20 to 40 s.
      expect(tab.sockets.length).toBeLessThan(15);
    }
  });

  test('a tab that frees a place still wakes the other at once', async () => {
    const h = new Harness();
    const [ada, waiting] = [h.tab(), h.tab()];
    const open = await joined(h, ada);
    h.room.limit = 'onAuth';
    const session = waiting.open();
    await h.advance(5_000);
    expect(session.getSnapshot().phase).toBe('paused');
    h.room.limit = null;
    const sockets = waiting.sockets.length;
    open.destroy();
    await h.advance(1_000);
    expect(ada.socketCloses).toBe(1);
    expect(waiting.sockets.length).toBe(sockets + 1);
    await h.advance(2_100);
    expect(session.getSnapshot().phase).toBe('live');
  });
});
