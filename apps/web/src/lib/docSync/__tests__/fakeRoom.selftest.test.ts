// Proof that the fake room behaves as docs/realtime.md says, driven by a client written here.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { addParagraph, fragmentOf, linesOf, ownUpdates, paragraph } from './support/docs';
import { FakeRoom } from './support/fakeRoom';
import { Harness } from './support/harness';
import * as wire from './support/wire';

const NOT_THE_SERVER = Symbol('selftest.server');

function join(room: FakeRoom, userId: string, options: { generation?: number; ticket?: string } = {}) {
  const inbox: Uint8Array[] = [];
  const ended: number[] = [];
  const state = room.stateFor(userId)!;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state.update, NOT_THE_SERVER);
  const sent = ownUpdates(doc, NOT_THE_SERVER);
  const generation = options.generation ?? state.generation;
  const conn = room.connect({
    message: (bytes) => {
      inbox.push(bytes);
      if (bytes[0] === wire.TAG.update) Y.applyUpdate(doc, wire.readGenerationFrame(bytes).rest, NOT_THE_SERVER);
      if (bytes[0] === wire.TAG.sync) Y.applyUpdate(doc, wire.readSync(bytes).diff, NOT_THE_SERVER);
    },
    close: (code) => ended.push(code),
  });
  conn.receive(JSON.stringify({ type: 'auth', ticket: options.ticket ?? room.issueTicket(userId) }));
  conn.receive(wire.helloFrame(generation, Y.encodeStateVector(doc)));
  return {
    conn,
    doc,
    inbox,
    ended,
    sent,
    tags: () => inbox.map((frame) => frame[0]),
    errors: () => inbox.filter((frame) => frame[0] === wire.TAG.error).map((frame) => JSON.parse(wire.fromUtf8(frame.slice(1))).code),
    send: (update: Uint8Array, gen = generation) => conn.receive(wire.updateFrame(gen, update)),
    type(value: string) {
      addParagraph(doc, value);
      this.send(sent[sent.length - 1]);
    },
  };
}

describe('the fake room', () => {
  test('syncs a member, acknowledges an edit and passes it to the other member', () => {
    const room = new FakeRoom();
    const ada = join(room, 'ada');
    const grace = join(room, 'grace');
    expect(ada.tags()).toEqual([wire.TAG.sync]);
    expect(wire.readSync(ada.inbox[0]).role).toBe(2);
    ada.type('from ada');
    expect(ada.tags()).toEqual([wire.TAG.sync, wire.TAG.ack]);
    expect(grace.tags()).toEqual([wire.TAG.sync, wire.TAG.update]);
    expect(linesOf(grace.doc)).toEqual(['Shared plan', 'Second point', 'from ada']);
    expect(linesOf(room.doc)).toEqual(linesOf(grace.doc));
  });

  test('gives in SYNC what the client does not have yet', () => {
    const room = new FakeRoom();
    const early = new Y.Doc();
    Y.applyUpdate(early, room.snapshot());
    const stateVector = Y.encodeStateVector(early);
    room.edit((fragment) => fragment.push([paragraph('later')]));
    const inbox: Uint8Array[] = [];
    const conn = room.connect({ message: (bytes) => inbox.push(bytes), close: () => {} });
    conn.receive(JSON.stringify({ type: 'auth', ticket: room.issueTicket('ada') }));
    conn.receive(wire.helloFrame(1, stateVector));
    Y.applyUpdate(early, wire.readSync(inbox[0]).diff);
    expect(linesOf(early)).toEqual(['Shared plan', 'Second point', 'later']);
  });

  test('takes a ticket once', () => {
    const room = new FakeRoom();
    const ticket = room.issueTicket('ada');
    join(room, 'ada', { ticket });
    const again = join(room, 'ada', { ticket });
    expect(again.ended).toEqual([4401]);
    expect(again.errors()).toEqual(['unauthenticated']);
  });

  test('closes a stale generation and every socket of a restore', () => {
    const room = new FakeRoom();
    const before = room.snapshot();
    const stale = join(room, 'ada', { generation: 7 });
    expect(stale.ended).toEqual([4409]);
    expect(stale.errors()).toEqual(['conflict']);
    const ada = join(room, 'ada');
    ada.type('gone after the restore');
    room.restore(before);
    expect(ada.ended).toEqual([4409]);
    expect(room.generation).toBe(2);
    expect(linesOf(room.doc)).toEqual(['Shared plan', 'Second point']);
  });

  test('refuses an update with a clock gap and applies none of it', () => {
    const room = new FakeRoom();
    const ada = join(room, 'ada');
    addParagraph(ada.doc, 'never sent');
    addParagraph(ada.doc, 'sent alone');
    ada.send(ada.sent[1]);
    expect(ada.errors()).toEqual(['invalid_request']);
    expect(ada.ended).toEqual([4400]);
    expect(room.invalid).toBe(1);
    expect(linesOf(room.doc)).toEqual(['Shared plan', 'Second point']);
  });

  test('refuses a deletion of clocks it does not have, and bytes that do not decode', () => {
    const room = new FakeRoom();
    const ada = join(room, 'ada');
    addParagraph(ada.doc, 'never sent');
    ada.doc.transact(() => fragmentOf(ada.doc).delete(2, 1));
    ada.send(ada.sent[1]);
    expect(ada.ended).toEqual([4400]);
    const grace = join(room, 'grace');
    grace.send(Uint8Array.of(9, 9, 9));
    expect(grace.ended).toEqual([4400]);
  });

  test('acknowledges a resend after a lost ACK and holds the text once', () => {
    const room = new FakeRoom();
    const ada = join(room, 'ada');
    room.nextUpdate('dropAfterCommit');
    ada.type('once');
    expect(ada.ended).toEqual([1006]);
    expect(ada.tags()).toEqual([wire.TAG.sync]);
    const again = join(room, 'ada');
    again.send(ada.sent[0]);
    expect(again.tags()).toEqual([wire.TAG.sync, wire.TAG.ack]);
    expect(linesOf(room.doc)).toEqual(['Shared plan', 'Second point', 'once']);
  });

  test('holds ACKs until they are released, and can drop before the commit', () => {
    const room = new FakeRoom();
    const ada = join(room, 'ada');
    room.holdAcks();
    ada.type('one');
    ada.type('two');
    expect(ada.tags()).toEqual([wire.TAG.sync]);
    room.releaseAcks(1);
    expect(ada.tags()).toEqual([wire.TAG.sync, wire.TAG.ack]);
    room.releaseAcks();
    expect(ada.tags()).toEqual([wire.TAG.sync, wire.TAG.ack, wire.TAG.ack]);
    room.nextUpdate('dropBeforeCommit');
    ada.type('three');
    expect(linesOf(room.doc)).toEqual(['Shared plan', 'Second point', 'one', 'two']);
  });

  test('closes a member below editor who writes, or whose role is lowered', () => {
    const room = new FakeRoom();
    room.setRole('vic', 'viewer');
    const vic = join(room, 'vic');
    expect(wire.readSync(vic.inbox[0]).role).toBe(0);
    vic.type('not allowed');
    expect(vic.ended).toEqual([4403]);
    const ada = join(room, 'ada');
    room.setRole('ada', 'commenter');
    expect(ada.ended).toEqual([4403]);
    expect(ada.errors()).toEqual(['permission_denied']);
  });

  test('answers a limit before or after HELLO, and can leave the ERROR frame out', () => {
    const room = new FakeRoom();
    room.limit = 'onAuth';
    const first = join(room, 'ada');
    expect(first.ended).toEqual([4429]);
    expect(first.errors()).toEqual(['rate_limited']);
    room.limit = 'onHello';
    expect(join(room, 'ada').ended).toEqual([4429]);
    room.limit = null;
    const third = join(room, 'ada');
    room.end(third.conn, 1009, null);
    expect(third.errors()).toEqual([]);
    expect(third.ended).toEqual([1009]);
  });
});

describe('the harness', () => {
  test('carries a socket to the room and back, one event at a time', async () => {
    const h = new Harness();
    const tab = h.tab();
    const state = await tab.deps.readState('asset-1', new AbortController().signal);
    const ticket = await tab.deps.fetchTicket('asset-1', new AbortController().signal);
    const socket = tab.deps.openSocket('asset-1');
    const seen: (string | number)[] = [];
    socket.onOpen = () => {
      seen.push('open');
      socket.send(JSON.stringify({ type: 'auth', ticket }));
      socket.send(wire.helloFrame(state.generation, Uint8Array.of(0)));
    };
    socket.onMessage = (data) => seen.push(new Uint8Array(data)[0]);
    socket.onClose = (code) => seen.push(code);
    expect(() => socket.send('early')).toThrow();
    expect(seen).toEqual([]);
    await h.settle();
    expect(seen).toEqual(['open', wire.TAG.sync]);
    h.room.edit((fragment) => fragment.push([paragraph('not delivered')]));
    socket.close();
    await h.settle();
    expect(seen).toEqual(['open', wire.TAG.sync, 1000]);
  });

  test('runs timers only when time is moved, each at its own time', async () => {
    const h = new Harness();
    const start = h.clock.now();
    const ran: number[] = [];
    const run = () => ran.push(h.clock.now() - start);
    h.clock.setTimeout(run, 500);
    h.clock.setTimeout(() => void Promise.resolve().then(() => h.clock.setTimeout(run, 100)), 100);
    h.clock.clearTimeout(h.clock.setTimeout(run, 50));
    await h.settle();
    expect(ran).toEqual([]);
    await h.advance(1_000);
    expect(ran).toEqual([200, 500]);
    h.clock.setTimeout(run, 10);
    h.sleep(5_000);
    await h.settle();
    expect(ran.at(-1)).toBe(6_000);
  });

  test('tells other tabs of a closed socket, and listeners of the page', async () => {
    const h = new Harness();
    const first = h.tab();
    const second = h.tab();
    const told: string[] = [];
    first.deps.peers.onSocketClosed(() => told.push('first'));
    second.deps.peers.onSocketClosed(() => told.push('second'));
    second.deps.page.onChange(() => told.push(`page ${second.deps.page.visible()}`));
    first.deps.peers.socketClosed();
    second.setVisible(false);
    await h.settle();
    expect(told).toEqual(['page false', 'second']);
  });

  test('reads the state one at a time', async () => {
    const h = new Harness();
    const tab = h.tab();
    const read = () => tab.deps.readState('asset-1', new AbortController().signal);
    await Promise.all([tab.deps.stateTurn(read), tab.deps.stateTurn(read), read()]);
    expect(tab.reads.map((call) => call.inTurn).filter(Boolean).length).toBe(2);
  });
});
