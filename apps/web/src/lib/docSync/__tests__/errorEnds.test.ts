// An ERROR frame is the end of its socket: nothing waits for the close, which may come late.
import { describe, expect, test } from 'bun:test';
import { Harness, type Tab } from './support/harness';
import * as wire from './support/wire';

/** The server says why. The returned call delivers its close, later. */
function announce(tab: Tab, code: string): (close: number) => void {
  const socket = tab.sockets[tab.sockets.length - 1];
  const close = socket.onClose;
  socket.onClose = null;
  tab.conn().send(wire.jsonFrame(wire.TAG.error, { code }));
  return (closeCode) => close?.(closeCode);
}

/** A document that waits for a free place, with its probe open and HELLO sent. */
async function pausedWithProbe() {
  const h = new Harness();
  const tab = h.tab();
  h.room.limit = 'onAuth';
  const session = tab.open();
  await h.advance(5_000);
  expect(session.getSnapshot().phase).toBe('paused');
  h.room.limit = null;
  h.room.holdSync();
  h.tab().deps.peers.socketClosed();
  await h.advance(3_000);
  expect(tab.conn().framesOf(wire.TAG.hello)).toHaveLength(1);
  return { h, tab, session };
}

describe('the client ends the socket on the ERROR frame', () => {
  test('a probe told to refetch still joins when an own restore settles before the close', async () => {
    const { h, tab, session } = await pausedWithProbe();
    session.restoreStarted();
    announce(tab, 'state_refetch');
    await h.settle();
    session.restoreSettled({ kind: 'restored', generation: 1 });
    h.room.releaseSync();
    await h.advance(60_000);
    tab.setOnline(false);
    tab.setOnline(true);
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('a probe refused before its HELLO sends none and reads as the document limit', async () => {
    const h = new Harness();
    const tab = h.tab();
    h.room.limit = 'onAuth';
    const session = tab.open();
    await h.settle();
    h.room.limit = null;
    await h.advance(1_600);
    const probe = tab.conn();
    const close = announce(tab, 'rate_limited');
    await h.advance(3_000);
    close(4429);
    await h.settle();
    expect(probe.framesOf(wire.TAG.hello)).toEqual([]);
    expect(probe.closedByClient).toBe(true);
    expect(session.getSnapshot().phase).toBe('paused');
    expect(session.getSnapshot().notice).toEqual({ kind: 'documentLimit' });
  });
});
