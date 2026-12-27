// An ERROR frame whose close has not arrived yet: the client has ended the socket on the ERROR.
import { describe, expect, test } from 'bun:test';
import type { DocSession } from '../types';
import { append, linesOf } from './support/docs';
import { Harness, httpError, joined, type Tab } from './support/harness';
import * as wire from './support/wire';

const docOf = (session: DocSession) => session.getSnapshot().doc!;

/** The server says why, and its close is still on the way. */
function announce(tab: Tab, code: string): void {
  tab.sockets[tab.sockets.length - 1].onClose = null;
  tab.conn().send(wire.jsonFrame(wire.TAG.error, { code }));
}

/** A live document with one change the server has not answered. */
async function waitingForAck() {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  h.room.holdAcks();
  append(docOf(session), 0, ' refused');
  await h.settle();
  return { h, tab, session };
}

const updatesSent = (h: Harness) => h.room.connections.flatMap((conn) => conn.updates()).length;

type Ending = [string, (h: Harness, tab: Tab, session: DocSession) => Promise<void>, (tab: Tab) => void];

const asIs = () => {};

const endings: Ending[] = [
  ['the ACK timer', async (h) => h.advance(31_000), asIs],
  [
    'coming online',
    async (h, tab) => {
      tab.setOnline(false);
      tab.setOnline(true);
      await h.settle();
    },
    asIs,
  ],
  [
    'retry',
    async (h, _tab, session) => {
      session.retry();
      await h.settle();
    },
    // `retry` reaches a refusal only while its fresh copy is still being read.
    (tab) => tab.failState(httpError(503, 'unavailable')),
  ],
];

describe('a refused change is not sent again', () => {
  test.each(endings)('when %s comes before the close', async (_name, end, before) => {
    const { h, tab, session } = await waitingForAck();
    before(tab);
    announce(tab, 'invalid_request');
    await h.settle();
    const sent = updatesSent(h);
    await end(h, tab, session);
    await h.advance(60_000);
    expect(updatesSent(h)).toBe(sent);
    expect(session.getSnapshot().phase).toBe('readOnly');
    expect(session.getSnapshot().notice).toEqual({ kind: 'changeRefused', why: 'invalid' });
    expect(session.getSnapshot().unsent).toBe(0);
  });

  test('when continueEditing comes before the close', async () => {
    const { h, tab, session } = await waitingForAck();
    announce(tab, 'invalid_request');
    await h.settle();
    const sent = updatesSent(h);
    // The refusal is known before the person can say anything, so this is their choice to go on.
    expect(session.getSnapshot().phase).toBe('readOnly');
    expect(session.getSnapshot().notice).toEqual({ kind: 'changeRefused', why: 'invalid' });
    session.continueEditing();
    await h.advance(60_000);
    expect(updatesSent(h)).toBe(sent);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().unsent).toBe(0);
  });
});

describe('other codes keep their meaning when the client ends the socket', () => {
  test('a conflict loads the new document', async () => {
    const { h, tab, session } = await waitingForAck();
    h.room.generation = 2;
    announce(tab, 'conflict');
    await h.settle();
    await h.advance(31_000);
    expect(session.getSnapshot().generation).toBe(2);
    expect(session.getSnapshot().notice).toEqual({ kind: 'restored', by: 'someone' });
  });

  test('a refused sign-in waits for the person', async () => {
    const { h, tab, session } = await waitingForAck();
    announce(tab, 'unauthenticated');
    await h.settle();
    tab.setOnline(false);
    tab.setOnline(true);
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('stopped');
    expect(tab.sockets.length).toBe(1);
    expect(session.getSnapshot().unsent).toBe(1);
  });

  test('lost access keeps the words the room had saved', async () => {
    const { h, tab, session } = await waitingForAck();
    h.room.setRole('ada', 'viewer', { close: false });
    announce(tab, 'permission_denied');
    await h.settle();
    await h.advance(31_000);
    expect(session.getSnapshot().notice).toEqual({ kind: 'accessLost', canRead: true });
    expect(session.getSnapshot().unsent).toBe(0);
    // The room had saved the change and only its ACK was missing, so the fresh copy holds it.
    expect(linesOf(docOf(session))[0]).toBe('Shared plan refused');
  });

  test('a timeout is a lost connection, and the change is sent again', async () => {
    const { h, tab, session } = await waitingForAck();
    h.room.releaseAcks(0);
    announce(tab, 'timeout');
    await h.settle();
    tab.setOnline(false);
    tab.setOnline(true);
    await h.settle();
    h.room.releaseAcks();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(h.room.doc)).toEqual(['Shared plan refused', 'Second point']);
  });

  test('a limit before SYNC is not turned into a lost connection', async () => {
    const h = new Harness();
    const tab = h.tab();
    h.room.holdSync();
    const session = tab.open();
    await h.settle();
    announce(tab, 'rate_limited');
    await h.settle();
    await h.advance(1_600);
    // The next attempt is a probe: its socket is open and HELLO is held.
    expect(tab.sockets.length).toBe(2);
    expect(tab.conn().framesOf(wire.TAG.hello)).toEqual([]);
    h.room.releaseSync();
    await h.advance(10_000);
    expect(session.getSnapshot().phase).toBe('live');
  });
});

test('a refused sign-in on a probe still counts when an own restore drops the probe', async () => {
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
  announce(tab, 'unauthenticated');
  await h.settle();
  const sockets = tab.sockets.length;
  session.restoreStarted();
  session.restoreSettled({ kind: 'restored', generation: 1 });
  h.room.releaseSync();
  await h.advance(10 * 60_000);
  expect(tab.sockets.length).toBe(sockets);
  expect(session.getSnapshot().phase).toBe('stopped');
});
