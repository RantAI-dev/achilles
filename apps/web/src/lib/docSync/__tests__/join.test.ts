import { describe, expect, spyOn, test } from 'bun:test';
import * as Y from 'yjs';
import { SERVER_ORIGIN } from '../types';
import { addParagraph, append, linesOf, paragraph } from './support/docs';
import { Harness, httpError, joined } from './support/harness';
import * as wire from './support/wire';

const LINES = ['Shared plan', 'Second point'];

// Plan 3.
describe('the first join', () => {
  test('starts by itself and shows nothing before the state', () => {
    const h = new Harness();
    const session = h.tab().open();
    expect(session.assetId).toBe('asset-1');
    expect(session.getSnapshot()).toEqual({
      phase: 'loading',
      doc: null,
      generation: null,
      role: null,
      editable: false,
      online: true,
      unsent: 0,
      notice: null,
      recovery: null,
    });
  });

  test('reads the state in its turn, then takes a ticket, then opens the socket', async () => {
    const h = new Harness();
    const tab = h.tab();
    await joined(h, tab);
    expect(tab.calls).toEqual(['readState', 'fetchTicket', 'openSocket']);
    expect(tab.reads[0].inTurn).toBe(true);
  });

  test('sends the auth text and then HELLO with the generation and what it holds', async () => {
    const h = new Harness();
    const tab = h.tab();
    await joined(h, tab);
    const [auth, hello, ...rest] = tab.conn().frames;
    expect(auth.text).toBe(true);
    expect(JSON.parse(wire.fromUtf8(auth.bytes))).toEqual({ type: 'auth', ticket: tab.tickets[0].ticket });
    expect(hello.text).toBe(false);
    expect(hello.bytes).toEqual(wire.helloFrame(1, Y.encodeStateVector(h.room.doc)));
    // A cleared awareness after SYNC would be fine; nothing else follows.
    expect(rest.filter((frame) => frame.bytes[0] !== wire.TAG.awareness)).toEqual([]);
  });

  test('is joining with the loaded text until SYNC comes', async () => {
    const h = new Harness();
    h.room.holdSync();
    const session = h.tab().open();
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('joining');
    expect(shot.generation).toBe(1);
    expect(shot.role).toBeNull();
    expect(shot.editable).toBe(false);
    expect(linesOf(shot.doc!)).toEqual(LINES);
    h.room.releaseSync();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('sends nothing of the loaded state back', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    expect(session.getSnapshot().unsent).toBe(0);
    expect(tab.conn().updates()).toEqual([]);
  });

  test('a hidden page reads nothing until it is visible', async () => {
    const h = new Harness();
    const tab = h.tab();
    tab.visible = false;
    const session = tab.open();
    await h.advance(10 * 60_000);
    expect(tab.calls).toEqual([]);
    expect(session.getSnapshot().phase).toBe('loading');
    tab.setVisible(true);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('tells subscribers until they leave', async () => {
    const h = new Harness();
    const session = h.tab().open();
    const phases: string[] = [];
    const leave = session.subscribe(() => phases.push(session.getSnapshot().phase));
    await h.settle();
    expect(phases.at(-1)).toBe('live');
    leave();
    const told = phases.length;
    h.room.drop();
    await h.settle();
    expect(phases.length).toBe(told);
  });
});

// Plan 4.
describe('a ticket that waited too long for the socket', () => {
  async function opensAfter(ms: number) {
    const h = new Harness();
    const tab = h.tab();
    tab.holdOpen = true;
    const session = tab.open();
    await h.settle();
    await h.advance(ms);
    tab.openSockets();
    await h.settle();
    return { h, tab, session };
  }

  test('is not sent: a new ticket and socket follow', async () => {
    const { h, tab, session } = await opensAfter(26_000);
    await h.advance(20_000);
    expect(tab.sockets[0].conn.frames).toEqual([]);
    expect(tab.sockets[0].conn.closedByClient).toBe(true);
    expect(tab.tickets.length).toBe(2);
    const auth = tab.conn().frames[0];
    expect(JSON.parse(wire.fromUtf8(auth.bytes)).ticket).toBe(tab.tickets[1].ticket);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('that is still young enough is used', async () => {
    const { tab, session } = await opensAfter(10_000);
    expect(tab.sockets.length).toBe(1);
    expect(session.getSnapshot().phase).toBe('live');
  });
});

// Plan 6.
describe('SYNC with nothing queued', () => {
  async function syncAfterAnotherEdit() {
    const h = new Harness();
    h.room.holdSync();
    const session = h.tab().open();
    await h.settle();
    const doc = session.getSnapshot().doc!;
    const origins: unknown[] = [];
    doc.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));
    h.room.edit((fragment) => fragment.push([paragraph('from Grace')]));
    h.room.releaseSync();
    await h.settle();
    return { session, doc, origins };
  }

  test('applies the difference as the server', async () => {
    const { session, doc, origins } = await syncAfterAnotherEdit();
    expect(session.getSnapshot().doc).toBe(doc);
    expect(linesOf(doc)).toEqual([...LINES, 'from Grace']);
    expect(origins.length).toBeGreaterThan(0);
    expect(origins.every((origin) => origin === SERVER_ORIGIN)).toBe(true);
    expect(session.getSnapshot().unsent).toBe(0);
  });

  test.each([
    ['viewer', false],
    ['commenter', false],
    ['editor', true],
  ] as const)('is live as %s, editable %p', async (role, editable) => {
    const h = new Harness();
    h.room.setRole('ada', role);
    const session = await joined(h);
    const shot = session.getSnapshot();
    expect(shot.role).toBe(role);
    expect(shot.editable).toBe(editable);
  });

  test('applies the edits of others that follow', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    h.room.edit((fragment) => fragment.push([paragraph('from Grace')]));
    await h.settle();
    expect(linesOf(session.getSnapshot().doc!)).toEqual([...LINES, 'from Grace']);
    expect(tab.conn().updates()).toEqual([]);
  });
});

// Plan 7.
describe('before and after the first SYNC', () => {
  test('a lost connection before it stays joining and not editable', async () => {
    const h = new Harness();
    h.room.dropOnHello = true;
    const session = h.tab().open();
    await h.settle();
    await h.advance(5_000);
    expect(session.getSnapshot().phase).toBe('joining');
    expect(session.getSnapshot().editable).toBe(false);
  });

  test('a ticket that cannot be had before it stays not editable', async () => {
    const h = new Harness();
    const tab = h.tab();
    tab.failTicket(httpError(503, 'unavailable'), Infinity);
    const session = tab.open();
    await h.advance(30_000);
    expect(['loading', 'joining']).toContain(session.getSnapshot().phase);
    expect(session.getSnapshot().editable).toBe(false);
  });

  test.each([
    ['editor', true],
    ['viewer', false],
  ] as const)('a lost connection after it is reconnecting, %s editable %p', async (role, editable) => {
    const h = new Harness();
    h.room.setRole('ada', role);
    const tab = h.tab();
    const session = await joined(h, tab);
    const doc = session.getSnapshot().doc;
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('reconnecting');
    expect(shot.editable).toBe(editable);
    expect(shot.role).toBe(role);
    expect(shot.doc).toBe(doc);
  });
});

// Plan 36.
test('logs hold no text, ticket or title', async () => {
  const logged: unknown[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((name) =>
    spyOn(console, name).mockImplementation((...parts: unknown[]) => void logged.push(...parts)),
  );
  try {
    const h = new Harness({ lines: ['Very private line'] });
    const tab = h.tab();
    const session = tab.open('asset-1', 'Secret title');
    await h.settle();
    append(session.getSnapshot().doc!, 0, ' and more');
    await h.settle();
    h.room.nextUpdate({ refuse: 4400 });
    addParagraph(session.getSnapshot().doc!, 'Hidden words');
    await h.advance(60_000);
    const said = logged.map((part) => (part instanceof Error ? `${part.message}\n${part.stack}` : JSON.stringify(part))).join('\n');
    for (const secret of ['Very private', 'and more', 'Hidden words', 'Secret title', tab.tickets[0].ticket!]) {
      expect(said).not.toContain(secret);
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
