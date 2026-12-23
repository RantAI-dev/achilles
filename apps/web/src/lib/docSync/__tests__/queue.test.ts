import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { SERVER_ORIGIN, type DocSession } from '../types';
import { addParagraph, append, blockText, linesOf, ownUpdates, paragraph, textAt } from './support/docs';
import type { RoomConnection } from './support/fakeRoom';
import { Harness, joined } from './support/harness';

const LINES = ['Shared plan', 'Second point'];
const docOf = (session: DocSession) => session.getSnapshot().doc!;

async function live(lines?: string[]) {
  const h = new Harness({ lines });
  const tab = h.tab();
  const session = await joined(h, tab);
  const doc = docOf(session);
  return { h, tab, session, doc, emitted: ownUpdates(doc, SERVER_ORIGIN) };
}

// Plan 8.
describe('what goes to the queue', () => {
  test('every change made here is sent as its own bytes, in order', async () => {
    const { h, tab, doc, emitted } = await live();
    class Binding {}
    for (const origin of [undefined, 'paste', new Binding()]) {
      append(doc, 0, '!', origin);
      await h.settle();
    }
    expect(emitted.length).toBe(3);
    expect(tab.conn().updates()).toEqual(emitted);
    expect(linesOf(h.room.doc)).toEqual(['Shared plan!!!', 'Second point']);
  });

  test('changes made while away are never merged', async () => {
    const { h, tab, session, doc, emitted } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    for (const letter of 'abcdefghij') append(doc, 0, letter);
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(10);
    tab.setOnline(true);
    await h.settle();
    expect(tab.conn().updates()).toEqual(emitted);
    expect(linesOf(h.room.doc)[0]).toBe('Shared planabcdefghij');
  });

  test('what comes from the server is not sent back', async () => {
    const { h, tab, session } = await live();
    h.room.edit((fragment) => fragment.push([paragraph('from Grace')]));
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(0);
    expect(tab.conn().updates()).toEqual([]);
  });

  test.each(['viewer', 'commenter'] as const)('a change by a %s is never sent, also once they may edit', async (role) => {
    const h = new Harness();
    h.room.setRole('ada', role);
    const tab = h.tab();
    const session = await joined(h, tab);
    append(docOf(session), 0, ' scribble');
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(0);
    h.room.setRole('ada', 'editor');
    h.room.drop();
    await h.advance(5_000);
    expect(session.getSnapshot().role).toBe('editor');
    expect(tab.sockets.flatMap((socket) => socket.conn.updates())).toEqual([]);
  });

  test('a change before the first SYNC is not sent', async () => {
    const h = new Harness();
    h.room.holdSync();
    const tab = h.tab();
    const session = tab.open();
    await h.settle();
    append(docOf(session), 0, ' too early');
    h.room.releaseSync();
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(0);
    expect(tab.conn().updates()).toEqual([]);
  });
});

// Plan 9.
describe('acknowledgements', () => {
  test('a change stays until its own ACK', async () => {
    const { h, session, doc } = await live();
    h.room.holdAcks();
    append(doc, 0, 'a');
    append(doc, 0, 'b');
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(2);
    h.room.releaseAcks(1);
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(1);
    h.room.releaseAcks();
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(0);
  });

  test('an ACK with nothing in flight changes nothing', async () => {
    const { h, session, doc } = await live();
    h.room.strayAck();
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(0);
    h.room.holdAcks();
    append(doc, 0, 'a');
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(1);
  });

  test('an ACK before anything was sent on a new socket removes nothing', async () => {
    const { h, tab, session, doc } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(doc, 0, 'a');
    h.room.holdSync();
    tab.setOnline(true);
    await h.settle();
    h.room.strayAck();
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(1);
    h.room.releaseSync();
    await h.settle();
    expect(linesOf(h.room.doc)[0]).toBe('Shared plana');
    expect(session.getSnapshot().unsent).toBe(0);
  });
});

// Plan 10.
describe('the window and the pace', () => {
  test('only so many changes wait for an ACK at once', async () => {
    const { h, tab, session, doc, emitted } = await live();
    h.room.holdAcks();
    for (let i = 0; i < 20; i += 1) append(doc, 0, 'a');
    await h.advance(5_000);
    expect(tab.conn().updates().length).toBe(8);
    h.room.releaseAcks(1);
    await h.advance(1_000);
    expect(tab.conn().updates().length).toBe(9);
    h.room.releaseAcks();
    await h.advance(1_000);
    expect(tab.conn().updates()).toEqual(emitted);
    expect(session.getSnapshot().unsent).toBe(0);
  });

  /** The binary frames sent from `start` on, and their bytes. */
  const sentSince = (conn: RoomConnection, start: number) => {
    const frames = conn.frames.filter((frame) => !frame.text && frame.at >= start);
    return { frames: frames.length, bytes: frames.reduce((sum, frame) => sum + frame.bytes.length, 0) };
  };

  async function paced(count: number, size: number, awareness = false) {
    const context = await live(['']);
    const { h, session, doc } = context;
    await h.advance(2_000);
    const start = h.clock.now();
    if (awareness) session.setAwareness({ caret: 1 });
    for (let i = 0; i < count; i += 1) append(doc, 0, 'a'.repeat(size));
    await h.settle();
    return { ...context, start };
  }

  test('frames leave at the pace the server allows', async () => {
    const { h, tab, start, emitted } = await paced(160, 1, true);
    expect(sentSince(tab.conn(), start).frames).toBeLessThanOrEqual(40);
    for (let second = 1; second <= 3; second += 1) {
      await h.advance(1_000);
      expect(sentSince(tab.conn(), start).frames).toBeLessThanOrEqual(40 + 40 * second);
    }
    await h.advance(5_000);
    expect(tab.conn().updates()).toEqual(emitted);
  });

  test('large changes leave at the byte pace the server allows', async () => {
    const perSecond = 1.5 * 1024 * 1024;
    const { h, tab, start, emitted } = await paced(20, 256 * 1024);
    expect(sentSince(tab.conn(), start).bytes).toBeLessThanOrEqual(perSecond);
    for (let second = 1; second <= 2; second += 1) {
      await h.advance(1_000);
      expect(sentSince(tab.conn(), start).bytes).toBeLessThanOrEqual(perSecond * (1 + second));
    }
    await h.advance(20_000);
    expect(tab.conn().updates().length).toBe(emitted.length);
  });

  const LARGE = 2 * 1024 * 1024;

  test('one change larger than the pace goes at once after a quiet second', async () => {
    const { tab } = await paced(1, LARGE);
    expect(tab.conn().updates().length).toBe(1);
  });

  test('one change larger than the pace waits for a quiet second', async () => {
    const { h, tab, doc } = await paced(1, 1);
    append(doc, 0, 'a'.repeat(LARGE));
    await h.settle();
    expect(tab.conn().updates().length).toBe(1);
    await h.advance(2_000);
    expect(tab.conn().updates().length).toBe(2);
  });
});

// Plan 11.
describe('changes queued when SYNC comes', () => {
  /** Away with `typed` queued while Grace wrote; back, with ACKs held. */
  async function draining(typed: string[] = [' A', ' B']) {
    const context = await live();
    const { h, tab, doc } = context;
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    for (const value of typed) append(doc, 0, value);
    h.room.edit((fragment) => fragment.push([paragraph('Grace one')]));
    h.room.holdAcks();
    tab.setOnline(true);
    await h.settle();
    return context;
  }

  test('are sent before anything from the server is applied', async () => {
    const { h, tab, session, doc, emitted } = await draining();
    h.room.edit((fragment) => fragment.push([paragraph('Grace two')]));
    await h.settle();
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('draining');
    expect(shot.editable).toBe(true);
    expect(shot.unsent).toBe(2);
    expect(tab.conn().updates()).toEqual(emitted);
    expect(linesOf(doc)).toEqual(['Shared plan A B', 'Second point']);
  });

  test('once acknowledged, the difference and then the waiting updates are applied', async () => {
    const { h, session, doc } = await draining();
    h.room.edit((fragment) => fragment.push([paragraph('Grace two')]));
    await h.settle();
    const seen: string[] = [];
    doc.on('update', (_update: Uint8Array, origin: unknown) => {
      expect(origin).toBe(SERVER_ORIGIN);
      seen.push(linesOf(doc).slice(2).join(','));
    });
    h.room.releaseAcks();
    await h.settle();
    // Whether in one transaction or two, the second paragraph never comes before the first.
    expect(seen.at(-1)).toBe('Grace one,Grace two');
    expect(seen).not.toContain('Grace two');
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(doc)).toEqual(linesOf(h.room.doc));
  });

  test('typing meanwhile goes to the end and does not make the wait longer', async () => {
    const { h, session, doc } = await draining();
    append(doc, 1, ' C');
    await h.settle();
    h.room.releaseAcks(2);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().unsent).toBe(1);
    expect(linesOf(doc)).toEqual(['Shared plan A B', 'Second point C', 'Grace one']);
  });

  test('the same holds on the next connect', async () => {
    const { h, tab, session, doc } = await draining();
    h.room.releaseAcks();
    await h.settle();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(doc, 0, ' again');
    h.room.edit((fragment) => fragment.push([paragraph('Grace three')]));
    h.room.holdAcks();
    tab.setOnline(true);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('draining');
    expect(linesOf(doc)).not.toContain('Grace three');
    h.room.releaseAcks();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(doc)).toContain('Grace three');
  });

  test('formatting done while away never gets the change refused', async () => {
    const { h, tab, session, doc } = await live(['abcdefghij']);
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    doc.transact(() => textAt(doc, 0).format(2, 4, { bold: {} }));
    append(doc, 0, ' tail');
    h.room.edit((fragment) => {
      const run = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      run.format(4, 4, { bold: {} });
    });
    tab.setOnline(true);
    await h.settle();
    expect(h.room.invalid).toBe(0);
    expect(session.getSnapshot().phase).toBe('live');
    expect(Y.encodeStateVector(doc)).toEqual(Y.encodeStateVector(h.room.doc));
    expect(blockText(doc.getXmlFragment('default').get(0))).toBe('abcdefghij tail');
  });
});

// Plan 12.
describe('after a lost connection', () => {
  test('the whole queue is sent again from the front with the same bytes', async () => {
    const { h, tab, session, doc, emitted } = await live();
    h.room.holdAcks();
    for (let i = 0; i < 10; i += 1) append(doc, 0, String(i));
    await h.settle();
    h.room.drop();
    h.room.releaseAcks();
    await h.advance(5_000);
    expect(tab.sockets.length).toBe(2);
    expect(tab.conn().updates()).toEqual(emitted);
    expect(session.getSnapshot().unsent).toBe(0);
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan0123456789');
  });

  test.each(['dropBeforeCommit', 'dropAfterCommit', 'dropAfterAck'] as const)('%s loses nothing and repeats nothing', async (fault) => {
    const { h, session, doc } = await live();
    h.room.nextUpdate(fault);
    addParagraph(doc, 'exactly once');
    await h.advance(5_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().unsent).toBe(0);
    expect(linesOf(h.room.doc)).toEqual([...LINES, 'exactly once']);
    expect(linesOf(doc)).toEqual(linesOf(h.room.doc));
  });
});

// Plan 15.
describe('a change that keeps ending the connection', () => {
  async function failing(times: number) {
    const context = await live();
    const { h, doc } = context;
    h.room.nextUpdate('dropBeforeCommit', times);
    for (const value of ['one', 'two', 'three']) addParagraph(doc, value);
    await h.advance(10 * 60_000);
    return context;
  }

  test('is sent alone after the third end, and stops the session after two more', async () => {
    const { tab, session } = await failing(Infinity);
    expect(tab.sockets.length).toBe(5);
    expect(tab.sockets[3].conn.updates().length).toBe(1);
    expect(tab.sockets[4].conn.updates().length).toBe(1);
    const shot = session.getSnapshot();
    expect(shot.phase).toBe('stopped');
    expect(shot.notice).toEqual({ kind: 'cannotSend' });
    expect(shot.unsent).toBe(3);
    expect(shot.editable).toBe(false);
  });

  test('goes on with retry', async () => {
    const { h, session } = await failing(5);
    session.retry();
    await h.settle();
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().unsent).toBe(0);
    expect(linesOf(h.room.doc)).toEqual([...LINES, 'one', 'two', 'three']);
  });

  test('an ACK starts the count again', async () => {
    const { h, tab, session, doc } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    for (let i = 0; i < 8; i += 1) addParagraph(doc, `n${i}`);
    // Each socket ends again, after one more change went through.
    h.room.nextUpdate('dropAfterAck', 8);
    tab.setOnline(true);
    await h.advance(10 * 60_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(session.getSnapshot().notice).toBeNull();
    expect(session.getSnapshot().unsent).toBe(0);
    expect(linesOf(h.room.doc).length).toBe(LINES.length + 8);
  });

  test('ends before the change was sent do not count', async () => {
    const { h, tab, session, doc } = await live();
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(doc, 0, ' kept');
    h.room.dropOnHello = true;
    tab.setOnline(true);
    await h.advance(3 * 60_000);
    expect(session.getSnapshot().phase).toBe('reconnecting');
    expect(session.getSnapshot().notice).toBeNull();
    h.room.dropOnHello = false;
    await h.advance(20_000);
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan kept');
  });

  test('a change that was lost twice does not stop anything', async () => {
    const { h, session, doc } = await live();
    h.room.nextUpdate('dropBeforeCommit', 2);
    addParagraph(doc, 'third time lucky');
    await h.advance(60_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(linesOf(h.room.doc)).toContain('third time lucky');
  });
});
