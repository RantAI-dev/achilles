import { describe, expect, test } from 'bun:test';
import { addParagraph, append, linesOf, ownUpdates, paragraph } from './support/docs';
import { Harness, httpError, joined, type Tab } from './support/harness';
import { SERVER_ORIGIN } from '../types';
import * as wire from './support/wire';

const LINES = ['Shared plan', 'Second point'];

async function live(random = 0.5) {
  const h = new Harness();
  const tab = h.tab();
  tab.random = random;
  const session = await joined(h, tab);
  return { h, tab, session, doc: session.getSnapshot().doc! };
}

/** Advances until the tab opens one more socket, and says how long that took. */
async function nextSocket(h: Harness, tab: Tab, within = 120_000): Promise<number> {
  const count = tab.sockets.length;
  const from = h.clock.now();
  for (let waited = 0; tab.sockets.length === count; waited += 50) {
    if (waited > within) throw new Error(`no new socket within ${within} ms`);
    await h.advance(50);
  }
  return tab.sockets[count].createdAt - from;
}

// Plan 5.
describe('a silent server', () => {
  test('a SYNC that does not come ends the socket', async () => {
    const h = new Harness();
    h.room.holdSync();
    const tab = h.tab();
    const session = tab.open();
    await h.advance(14_900);
    expect(tab.sockets.length).toBe(1);
    expect(tab.conn().closedByClient).toBe(false);
    await h.advance(200);
    expect(tab.sockets[0].conn.closedByClient).toBe(true);
    expect(session.getSnapshot().phase).toBe('joining');
    await h.advance(2_000);
    expect(tab.sockets.length).toBe(2);
    h.room.releaseSync();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('an ACK that does not come ends the socket, and the change goes again', async () => {
    const { h, tab, session, doc } = await live();
    const emitted = ownUpdates(doc, SERVER_ORIGIN);
    h.room.holdAcks();
    addParagraph(doc, 'unanswered');
    await h.advance(29_900);
    expect(tab.conn().closedByClient).toBe(false);
    await h.advance(200);
    expect(tab.sockets[0].conn.closedByClient).toBe(true);
    expect(session.getSnapshot().phase).toBe('reconnecting');
    expect(session.getSnapshot().unsent).toBe(1);
    h.room.releaseAcks();
    await h.advance(2_000);
    expect(tab.conn().updates()).toEqual(emitted);
    expect(session.getSnapshot().unsent).toBe(0);
  });

  test('every ACK starts the wait again', async () => {
    const { h, tab, doc } = await live();
    h.room.holdAcks();
    append(doc, 0, 'a');
    append(doc, 0, 'b');
    await h.advance(20_000);
    h.room.releaseAcks(1);
    await h.advance(25_000);
    expect(tab.conn().closedByClient).toBe(false);
    await h.advance(6_000);
    expect(tab.sockets[0].conn.closedByClient).toBe(true);
  });

  test('silence with nothing in flight is fine', async () => {
    const { h, tab, session, doc } = await live();
    append(doc, 0, 'a');
    await h.advance(10 * 60_000);
    expect(tab.sockets.length).toBe(1);
    expect(tab.conn().closedByClient).toBe(false);
    expect(session.getSnapshot().phase).toBe('live');
  });
});

// Plan 14.
describe('the delay between attempts', () => {
  const BASES = [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000];

  async function delays(random: number) {
    const { h, tab, session } = await live(random);
    h.room.dropOnHello = true;
    h.room.drop();
    await h.settle();
    for (const _base of BASES) await nextSocket(h, tab);
    // Each socket ends as soon as it opens, so the time between two of them is the delay.
    const out = tab.sockets.slice(1).map((socket, i) => socket.createdAt - tab.sockets[i].createdAt);
    return { h, tab, session, out };
  }

  test.each([0, 0.5, 0.999])('doubles up to its longest, shortened by chance (%p)', async (random) => {
    const { out } = await delays(random);
    out.forEach((delay, i) => {
      expect(delay).toBeGreaterThanOrEqual(BASES[i] * 0.5);
      expect(delay).toBeLessThanOrEqual(BASES[i]);
    });
  });

  test('differs with chance', async () => {
    const short = (await delays(0)).out;
    const long = (await delays(0.999)).out;
    expect(short[4]).toBeLessThan(long[4]);
  });

  async function growThenLive(liveFor: number) {
    const { h, tab, session } = await delays(0.999);
    h.room.dropOnHello = false;
    await nextSocket(h, tab);
    expect(session.getSnapshot().phase).toBe('live');
    await h.advance(liveFor);
    h.room.drop();
    await h.settle();
    return nextSocket(h, tab);
  }

  test('starts again after the session was live for a while', async () => {
    expect(await growThenLive(11_000)).toBeLessThanOrEqual(1_050);
  });

  test('does not start again after a short time live', async () => {
    expect(await growThenLive(5_000)).toBeGreaterThanOrEqual(7_000);
  });

  test('keeps the document and the typing while it waits', async () => {
    const { h, session, doc } = await live();
    h.room.dropOnHello = true;
    h.room.drop();
    await h.settle();
    append(doc, 0, ' offline words');
    await h.advance(60_000);
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('reconnecting');
    expect(shot.editable).toBe(true);
    expect(shot.doc).toBe(doc);
    expect(shot.unsent).toBe(1);
  });
});

// Plan 14.
describe('offline and hidden', () => {
  test('nothing is tried while offline, and going online connects at once', async () => {
    const { h, tab, session, doc } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    expect(session.getSnapshot().online).toBe(false);
    addParagraph(doc, 'written offline');
    const calls = tab.calls.length;
    await h.advance(10 * 60_000);
    expect(tab.calls.length).toBe(calls);
    tab.setOnline(true);
    await h.settle();
    expect(session.getSnapshot().online).toBe(true);
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(h.room.doc)).toEqual([...LINES, 'written offline']);
  });

  test('becoming visible connects at once', async () => {
    const { h, tab, session } = await live(0.999);
    h.room.dropOnHello = true;
    h.room.drop();
    for (let i = 0; i < 4; i += 1) await nextSocket(h, tab);
    tab.setVisible(false);
    await h.settle();
    h.room.dropOnHello = false;
    const sockets = tab.sockets.length;
    tab.setVisible(true);
    await h.settle();
    expect(tab.sockets.length).toBe(sockets + 1);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('a tab that slept joins with a new ticket on waking and loses nothing', async () => {
    const { h, tab, session, doc } = await live();
    h.room.holdAcks();
    addParagraph(doc, 'before the sleep');
    await h.settle();
    tab.setVisible(false);
    h.room.drop();
    h.room.releaseAcks();
    h.sleep(3 * 60 * 60_000);
    h.room.edit((fragment) => fragment.push([paragraph('while asleep')]));
    tab.setVisible(true);
    await h.advance(2_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().unsent).toBe(0);
    expect(linesOf(doc)).toEqual([...LINES, 'before the sleep', 'while asleep']);
    expect(JSON.parse(wire.fromUtf8(tab.conn().frames[0].bytes)).ticket).toBe(tab.tickets.at(-1)!.ticket);
  });
});

// Plan 22.
describe('a ticket that cannot be had', () => {
  const temporary = [
    [503, 'unavailable'],
    [500, 'internal'],
    [502, 'internal'],
    [429, 'rate_limited'],
    [0, 'unavailable'],
  ] as const;

  test.each(temporary)('a %p is tried again', async (status, code) => {
    const { h, tab, session, doc } = await live();
    tab.failTicket(httpError(status, code), 3);
    h.room.drop();
    await h.settle();
    addParagraph(doc, 'kept');
    await h.advance(60_000);
    expect(tab.tickets.length).toBe(5);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toBeNull();
    expect(linesOf(h.room.doc)).toEqual([...LINES, 'kept']);
  });

  test.each(temporary)('a %p with Retry-After waits at least that long', async (status, code) => {
    const { h, tab } = await live();
    tab.failTicket(httpError(status, code, 30), 1);
    h.room.drop();
    await h.advance(2_000);
    expect(tab.tickets.length).toBe(2);
    const refusedAt = tab.tickets[1].at;
    await h.advance(60_000);
    const waited = tab.tickets[2].at - refusedAt;
    expect(waited).toBeGreaterThanOrEqual(30_000);
    expect(waited).toBeLessThanOrEqual(32_000);
  });

  test('a state that cannot be had at the start is read again', async () => {
    const h = new Harness();
    const tab = h.tab();
    tab.failState(httpError(503, 'unavailable', 20), 2);
    const session = tab.open();
    await h.advance(10_000);
    expect(session.getSnapshot().phase).toBe('loading');
    expect(session.getSnapshot().doc).toBeNull();
    await h.advance(60_000);
    expect(tab.reads.length).toBe(3);
    expect(tab.reads[1].at - tab.reads[0].at).toBeGreaterThanOrEqual(20_000);
    expect(session.getSnapshot().phase).toBe('live');
  });
});
