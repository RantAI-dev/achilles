// Frames that break the protocol, and bytes Yjs cannot read, from the socket or from HTTP.
import { describe, expect, test } from 'bun:test';
import type { DocPhase, DocSession } from '../types';
import { append, linesOf, paragraph, pmLines } from './support/docs';
import { Harness, joined, type Tab } from './support/harness';
import * as wire from './support/wire';

const docOf = (session: DocSession) => session.getSnapshot().doc!;
const UNREADABLE = Uint8Array.of(5, 5);
const EMPTY = Uint8Array.of(0, 0);
const sync = (generation: number, diff: Uint8Array = EMPTY) =>
  wire.syncFrame(generation, wire.ROLE_BYTES.editor, Uint8Array.of(0), diff);

function phasesOf(session: DocSession): DocPhase[] {
  const phases: DocPhase[] = [];
  session.subscribe(() => phases.push(session.getSnapshot().phase));
  return phases;
}

/** Every SYNC of this tab arrives with `diff` in the place of the real one. */
function spoilSyncs(tab: Tab, diff: Uint8Array): void {
  const open = tab.deps.openSocket;
  tab.deps.openSocket = (assetId) => {
    const socket = open(assetId);
    let deliver: typeof socket.onMessage = null;
    Object.defineProperty(socket, 'onMessage', {
      get: () => deliver,
      set: (handler: (data: ArrayBuffer) => void) => {
        deliver = (data) => {
          const bytes = new Uint8Array(data);
          if (bytes[0] !== wire.TAG.sync) return handler(data);
          const real = wire.readSync(bytes);
          const spoiled = wire.syncFrame(real.generation, real.role, real.stateVector, diff);
          handler(spoiled.slice().buffer as ArrayBuffer);
        };
      },
    });
    return socket;
  };
}

/** The socket was given up as a lost connection, and a later one joins. */
async function expectLostThenJoined(h: Harness, tab: Tab, session: DocSession) {
  const first = tab.conn();
  expect(first.closedByClient).toBe(true);
  expect(session.getSnapshot().phase).not.toBe('live');
  h.room.releaseSync();
  await h.advance(20_000);
  expect(tab.conn()).not.toBe(first);
  expect(session.getSnapshot().phase).toBe('live');
}

describe('a frame that does not belong on a live socket', () => {
  test.each([
    ['a second SYNC', sync(1)],
    ['a SYNC of another generation', sync(2)],
    ['an UPDATE of another generation', wire.updateFrame(2, EMPTY)],
    ['an ACK of another generation', wire.ackFrame(2, 1)],
    ['an UPDATE Yjs cannot read', wire.updateFrame(1, UNREADABLE)],
  ])('%s ends it', async (_name, frame) => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    h.room.holdAcks();
    append(docOf(session), 0, ' mine');
    await h.settle();
    tab.conn().send(frame);
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(1);
    h.room.releaseAcks();
    await expectLostThenJoined(h, tab, session);
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan mine');
    expect(session.getSnapshot().unsent).toBe(0);
  });
});

describe('a frame that does not belong before SYNC', () => {
  test.each([
    ['an UPDATE', wire.updateFrame(1, EMPTY)],
    ['a SYNC of another generation', sync(2)],
    ['an ACK of another generation', wire.ackFrame(2, 1)],
    ['a SYNC Yjs cannot read', sync(1, UNREADABLE)],
  ])('%s ends the socket', async (_name, frame) => {
    const h = new Harness();
    const tab = h.tab();
    h.room.holdSync();
    const session = tab.open();
    await h.settle();
    const phases = phasesOf(session);
    tab.conn().send(frame);
    await h.settle();
    expect(phases).not.toContain('live');
    expect(session.getSnapshot().editable).toBe(false);
    await expectLostThenJoined(h, tab, session);
  });

  test('a SYNC before HELLO ends the socket', async () => {
    const h = new Harness();
    const tab = h.tab();
    tab.holdOpen = true;
    const session = tab.open();
    await h.settle();
    tab.conn().send(sync(1));
    await h.settle();
    tab.holdOpen = false;
    await expectLostThenJoined(h, tab, session);
  });
});

test('a viewer SYNC that cannot be read takes neither the role nor the queued change', async () => {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  tab.setOnline(false);
  h.room.drop();
  await h.settle();
  append(docOf(session), 0, ' mine');
  h.room.setRole('ada', 'viewer', { close: false });
  spoilSyncs(tab, UNREADABLE);
  tab.setOnline(true);
  await h.settle();
  expect(tab.conn().closedByClient).toBe(true);
  const shot = session.getSnapshot();
  expect(shot.phase).toBe('reconnecting');
  expect(shot.role).toBe('editor');
  expect(shot.unsent).toBe(1);
  expect(shot.notice).toBeNull();
  expect(shot.recovery).toBeNull();
});

describe('a server whose every SYNC cannot be read', () => {
  test('is asked ever more slowly and never looks live', async () => {
    const h = new Harness();
    const tab = h.tab();
    spoilSyncs(tab, UNREADABLE);
    const session = tab.open();
    const phases = phasesOf(session);
    await h.advance(2 * 60_000);
    expect(phases).not.toContain('live');
    expect(phases).not.toContain('reconnecting');
    expect(tab.sockets.length).toBeGreaterThan(3);
    expect(tab.sockets.length).toBeLessThan(20);
  });
});

describe('bytes found unreadable at the end of draining', () => {
  test.each([
    ['the SYNC', true],
    ['a waiting UPDATE', false],
  ])('%s: the phase never says live on that socket', async (_name, inSync) => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    const doc = docOf(session);
    tab.setOnline(false);
    h.room.drop();
    await h.settle();
    append(doc, 0, ' mine');
    if (inSync) spoilSyncs(tab, UNREADABLE);
    h.room.holdAcks();
    tab.setOnline(true);
    await h.settle();
    expect(session.getSnapshot().phase).toBe('draining');
    if (!inSync) tab.conn().send(wire.updateFrame(1, UNREADABLE));
    await h.settle();
    const phases = phasesOf(session);
    const socket = tab.conn();
    h.room.releaseAcks();
    await h.settle();
    expect(phases).not.toContain('live');
    expect(socket.closedByClient).toBe(true);
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan mine');
    expect(session.getSnapshot().unsent).toBe(0);
  });
});

test('a batch read only in part at the end of draining is made whole after the reconnect', async () => {
  const h = new Harness();
  const tab = h.tab();
  const session = await joined(h, tab);
  const doc = docOf(session);
  tab.setOnline(false);
  h.room.drop();
  await h.settle();
  append(doc, 0, ' mine');
  h.room.holdAcks();
  tab.setOnline(true);
  await h.settle();
  expect(session.getSnapshot().phase).toBe('draining');
  h.room.edit((fragment) => fragment.push([paragraph('From somebody else')]));
  const draining = tab.conn();
  draining.send(wire.updateFrame(1, UNREADABLE));
  await h.settle();
  h.room.releaseAcks();
  await h.advance(20_000);
  expect(draining.closedByClient).toBe(true);
  expect(session.getSnapshot().phase).toBe('live');
  expect(docOf(session)).toBe(doc);
  expect(linesOf(doc)).toEqual(['Shared plan mine', 'Second point', 'From somebody else']);
  expect(linesOf(h.room.doc)).toEqual(linesOf(doc));
  expect(session.getSnapshot().unsent).toBe(0);
});

describe('a state Yjs cannot read', () => {
  /** The next `times` reads of the state answer bytes that are no update. */
  function spoilReads(tab: Tab, times = 1): void {
    const read = tab.deps.readState;
    let left = times;
    tab.deps.readState = async (assetId, signal) => {
      const state = await read(assetId, signal);
      if (left <= 0) return state;
      left -= 1;
      return { ...state, update: UNREADABLE };
    };
  }

  test('at the first read is read again', async () => {
    const h = new Harness();
    const tab = h.tab();
    spoilReads(tab, 2);
    const session = tab.open();
    await h.advance(20_000);
    expect(tab.reads.length).toBe(3);
    expect(session.getSnapshot().phase).toBe('live');
  });

  test('after a refused change offers the words back and is read again', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    spoilReads(tab);
    h.room.nextUpdate({ refuse: 4400 });
    append(docOf(session), 0, ' refused');
    await h.settle();
    expect(pmLines(session.getSnapshot().recovery!.blocks)).toEqual(['Shared plan refused']);
    await h.advance(20_000);
    expect(session.getSnapshot().phase).toBe('readOnly');
    expect(linesOf(docOf(session))).toEqual(linesOf(h.room.doc));
  });

  test('on a refetch is read again and the queue stays', async () => {
    const h = new Harness();
    const tab = h.tab();
    const session = await joined(h, tab);
    const doc = docOf(session);
    h.room.holdAcks();
    append(doc, 0, ' mine');
    await h.settle();
    spoilReads(tab);
    h.room.end(h.room.last(), 4409, 'state_refetch');
    await h.settle();
    expect(session.getSnapshot().unsent).toBe(1);
    h.room.releaseAcks();
    await h.advance(20_000);
    expect(session.getSnapshot().phase).toBe('live');
    expect(docOf(session)).toBe(doc);
    expect(linesOf(doc)).toEqual(linesOf(h.room.doc));
  });
});
