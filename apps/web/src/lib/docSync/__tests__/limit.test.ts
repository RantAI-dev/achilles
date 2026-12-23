import { describe, expect, test } from 'bun:test';
import type { DocNotice, DocSession } from '../types';
import { addParagraph, append, linesOf } from './support/docs';
import { Harness, joined, type Tab } from './support/harness';
import * as wire from './support/wire';

const docOf = (session: DocSession) => session.getSnapshot().doc!;
const hellos = (tab: Tab, socket: number) => tab.sockets[socket].conn.framesOf(wire.TAG.hello);
/** The time between each socket and the one before it. A refusal ends a socket as it opens. */
const gaps = (tab: Tab, from = 1) => tab.sockets.slice(from).map((socket, i) => socket.createdAt - tab.sockets[from + i - 1].createdAt);

async function until(h: Harness, done: () => boolean, within = 30 * 60_000) {
  for (let waited = 0; !done(); waited += 100) {
    if (waited > within) throw new Error('it did not happen');
    await h.advance(100);
  }
}

async function refusedAtLoad(limit: 'onAuth' | 'onHello', random = 0.5) {
  const h = new Harness();
  h.room.limit = limit;
  const tab = h.tab();
  tab.random = random;
  const session = tab.open();
  await h.settle();
  return { h, tab, session };
}

// Plan 24.
describe('the attempt after a refusal for a limit', () => {
  test.each([0, 0.999])('waits a moment (%p)', async (random) => {
    const { h, tab } = await refusedAtLoad('onAuth', random);
    await until(h, () => tab.sockets.length === 2);
    const [wait] = gaps(tab);
    expect(wait).toBeGreaterThanOrEqual(1_000);
    expect(wait).toBeLessThanOrEqual(2_000);
  });

  test('sends auth and holds HELLO', async () => {
    const { h, tab, session } = await refusedAtLoad('onHello');
    h.room.limit = null;
    await until(h, () => tab.sockets.length === 2);
    const opened = tab.sockets[1].createdAt;
    await h.advance(opened + 1_900 - h.clock.now());
    expect(tab.sockets[1].conn.frames.map((frame) => frame.text)).toEqual([true]);
    await h.advance(200);
    expect(hellos(tab, 1)[0].at - opened).toBe(2_000);
    expect(session.getSnapshot().phase).toBe('live');
  });
});

// Plan 25.
describe('too many documents open', () => {
  test('pauses and says so', async () => {
    const { h, tab, session } = await refusedAtLoad('onAuth');
    await h.advance(3_000);
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('paused');
    expect(shot.notice).toEqual({ kind: 'documentLimit' });
    expect(shot.editable).toBe(false);
    expect(linesOf(shot.doc!)).toEqual(['Shared plan', 'Second point']);
    expect(hellos(tab, 1)).toEqual([]);
  });

  test.each([0, 0.999])('looks again now and then (%p)', async (random) => {
    const { h, tab } = await refusedAtLoad('onAuth', random);
    await h.advance(5 * 60_000);
    const waits = gaps(tab, 2);
    expect(waits.length).toBeGreaterThan(3);
    for (const wait of waits) {
      expect(wait).toBeGreaterThanOrEqual(20_000);
      expect(wait).toBeLessThanOrEqual(40_000);
    }
  });

  test('looks again when another tab closes a document', async () => {
    const { h, tab, session } = await refusedAtLoad('onAuth', 0.999);
    await h.advance(3_000);
    const sockets = tab.sockets.length;
    h.room.limit = null;
    h.tab().deps.peers.socketClosed();
    // The probe itself holds HELLO, so it is looked for by its socket.
    await h.advance(1_000);
    expect(tab.sockets.length).toBe(sockets + 1);
    await h.advance(2_100);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().editable).toBe(true);
  });

  /** A live editor whose socket is lost and then finds no place. */
  async function lostItsPlace() {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    const doc = docOf(session);
    h.room.limit = 'onAuth';
    h.room.drop();
    await h.settle();
    append(doc, 0, ' waiting');
    return { h, tab, session, doc };
  }

  test('a lost live socket keeps the editor for a while without a notice', async () => {
    const { h, tab, session, doc } = await lostItsPlace();
    await h.advance(60_000);
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('reconnecting');
    expect(shot.notice).toBeNull();
    expect(shot.editable).toBe(true);
    const waits = gaps(tab, 3);
    expect(waits.length).toBeGreaterThan(3);
    for (const wait of waits) {
      expect(wait).toBeGreaterThanOrEqual(5_000);
      expect(wait).toBeLessThanOrEqual(10_000);
    }
    expect(shot.doc).toBe(doc);
  });

  test('and then pauses with the document and the queue kept', async () => {
    const { h, session, doc } = await lostItsPlace();
    await h.advance(2 * 60_000);
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('paused');
    expect(shot.notice).toEqual({ kind: 'documentLimit' });
    expect(shot.editable).toBe(false);
    expect(shot.doc).toBe(doc);
    expect(shot.unsent).toBe(1);
    h.room.limit = null;
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().doc).toBe(doc);
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan waiting');
  });
});

// Plan 26.
describe('a join that is refused', () => {
  async function refusedJoin() {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    const doc = docOf(session);
    const notices: (DocNotice['kind'] | undefined)[] = [];
    session.subscribe(() => notices.push(session.getSnapshot().notice?.kind));
    h.room.limit = 'onHello';
    h.room.drop();
    await h.settle();
    addParagraph(doc, 'waiting');
    await until(h, () => session.getSnapshot().phase === 'paused', 30_000);
    return { h, tab, session, doc, notices };
  }

  test('pauses as unavailable and never as too many documents', async () => {
    const { h, session, doc, notices } = await refusedJoin();
    const shot = session.getSnapshot();
    expect(shot.notice).toEqual({ kind: 'temporarilyUnavailable' });
    expect(shot.editable).toBe(false);
    expect(shot.doc).toBe(doc);
    expect(shot.unsent).toBe(1);
    await h.advance(20 * 60_000);
    expect(notices).not.toContain('documentLimit');
  });

  test('tries a normal join again after five minutes, and not before', async () => {
    const { h, tab, session } = await refusedJoin();
    const sockets = tab.sockets.length;
    const refusedAt = hellos(tab, sockets - 1)[0].at;
    await h.advance(refusedAt + 299_000 - h.clock.now());
    expect(tab.sockets.length).toBe(sockets);
    h.room.limit = null;
    await h.advance(2_000);
    expect(tab.sockets.length).toBe(sockets + 1);
    expect(hellos(tab, sockets)[0].at).toBe(tab.sockets[sockets].createdAt);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toBeNull();
    expect(linesOf(h.room.doc)).toContain('waiting');
  });
});

// Plan 27.
describe('a limit on a live socket', () => {
  async function limited(lines?: string[]) {
    const h = new Harness({ lines });
    const tab = h.tab();
    tab.random = 0;
    const session = await joined(h, tab);
    const at = h.clock.now();
    h.room.end(h.room.last(), 4429);
    await h.settle();
    return { h, tab, session, at };
  }

  test('reconnects like a lost connection, but not at once', async () => {
    const { h, tab, session, at } = await limited();
    expect(session.getSnapshot().phase).toBe('reconnecting');
    expect(session.getSnapshot().editable).toBe(true);
    await h.advance(1_900);
    expect(tab.sockets.length).toBe(1);
    await h.advance(1_100);
    expect(tab.sockets.length).toBe(2);
    expect(hellos(tab, 1)[0].at).toBe(tab.sockets[1].createdAt);
    expect(tab.sockets[1].createdAt - at).toBeGreaterThanOrEqual(2_000);
    expect(session.getSnapshot().phase).toBe('live');
  });

  async function framesAfterTyping(h: Harness, tab: Tab, session: DocSession) {
    await h.advance(2_000);
    const start = h.clock.now();
    const sent = () => tab.conn().frames.filter((frame) => !frame.text && frame.at >= start).length;
    for (let i = 0; i < 200; i += 1) append(docOf(session), 0, 'a');
    await h.settle();
    await h.advance(3_000);
    expect(sent()).toBeLessThanOrEqual(40 + 20 * 3);
    await h.advance(20_000);
    expect(session.getSnapshot().unsent).toBe(0);
  }

  test('halves the pace', async () => {
    const { h, tab, session } = await limited(['']);
    await framesAfterTyping(h, tab, session);
  });

  test('halves the pace for the rest of the session', async () => {
    const { h, tab, session } = await limited(['']);
    await h.advance(60_000);
    h.room.drop();
    await h.advance(60_000);
    await framesAfterTyping(h, tab, session);
  });
});

// Plan 28.
describe('telling the other tabs', () => {
  async function live() {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    expect(tab.socketCloses).toBe(0);
    return { h, tab, session };
  }

  test('once when the connection is lost', async () => {
    const { h, tab } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    expect(tab.socketCloses).toBe(1);
  });

  test('once when the server ends the socket', async () => {
    const { h, tab } = await live();
    h.room.end(h.room.last(), 4403);
    await h.settle();
    expect(tab.socketCloses).toBe(1);
  });

  test('once when the client gives the socket up', async () => {
    const { h, tab } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    h.room.holdSync();
    tab.setOnline(true);
    await h.advance(15_100);
    expect(tab.sockets[1].conn.closedByClient).toBe(true);
    expect(tab.socketCloses).toBe(2);
  });

  test('once when the session is destroyed', async () => {
    const { h, tab, session } = await live();
    session.destroy();
    await h.advance(60_000);
    expect(tab.conn().closedByClient).toBe(true);
    expect(tab.socketCloses).toBe(1);
    expect(tab.sockets.length).toBe(1);
  });
});
