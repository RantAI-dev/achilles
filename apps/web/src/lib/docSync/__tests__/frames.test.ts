import { describe, expect, test } from 'bun:test';
import { decodeServerFrame, encodeAuth, encodeAwareness, encodeHello, encodeUpdate } from '../frames';
import * as wire from './support/wire';

const buffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;
const decode = (bytes: Uint8Array) => decodeServerFrame(buffer(bytes));

const generations = [0, 1, 127, 128, 300, 2 ** 31 + 5, 2 ** 40 + 3];
const stateVector = Uint8Array.of(1, 200, 1, 5);
const update = Uint8Array.of(0, 0);
const peer = {
  connId: 'c-1',
  userId: 'u-1',
  displayName: 'Grace Hopper',
  role: 'commenter' as const,
  state: { caret: 4, typing: true },
};

// Plan 1.
describe('client frames', () => {
  test('the auth frame is the text the server reads', () => {
    expect(JSON.parse(encodeAuth('tick-1'))).toEqual({ type: 'auth', ticket: 'tick-1' });
  });

  test.each(generations)('HELLO carries generation %p and the state vector', (generation) => {
    expect(encodeHello(generation, stateVector)).toEqual(wire.helloFrame(generation, stateVector));
  });

  test.each(generations)('UPDATE carries generation %p and the update', (generation) => {
    expect(encodeUpdate(generation, update)).toEqual(wire.updateFrame(generation, update));
  });
});

// Plan 2.
describe('awareness frames', () => {
  test('clearing is the tag alone', () => {
    expect(encodeAwareness(null)).toEqual(Uint8Array.of(wire.TAG.awareness));
  });

  test('a state is the tag and its JSON', () => {
    expect(encodeAwareness({ caret: 4, name: 'Zoë' })).toEqual(wire.jsonFrame(wire.TAG.awareness, { caret: 4, name: 'Zoë' }));
  });

  // The server counts bytes of the JSON, not characters.
  const sized = (bytes: number, filler: string) => {
    const empty = wire.toUtf8(JSON.stringify({ s: '' })).length;
    const each = wire.toUtf8(filler).length;
    const rest = bytes - empty;
    return { s: filler.repeat(Math.floor(rest / each)) + 'x'.repeat(rest % each) };
  };

  test.each(['x', 'é'])('the longest state the server takes is encoded (%p)', (filler) => {
    const state = sized(4096, filler);
    expect(encodeAwareness(state)).toEqual(wire.jsonFrame(wire.TAG.awareness, state));
  });

  test.each(['x', 'é'])('a state the server would refuse for its length is not encoded (%p)', (filler) => {
    expect(encodeAwareness(sized(4097, filler))).toBeNull();
  });
});

// Plan 1.
describe('server frames', () => {
  test.each([
    ['viewer', 0],
    ['commenter', 1],
    ['editor', 2],
  ] as const)('SYNC decodes for a %s', (role, byte) => {
    const diff = Uint8Array.of(7, 8, 9);
    expect(decode(wire.syncFrame(300, byte, stateVector, diff))).toEqual({
      type: 'sync',
      generation: 300,
      role,
      stateVector,
      diff,
    });
  });

  test.each(generations)('UPDATE of generation %p decodes', (generation) => {
    expect(decode(wire.updateFrame(generation, update))).toEqual({ type: 'update', generation, update });
  });

  test('ACK decodes', () => {
    expect(decode(wire.ackFrame(300, 2 ** 33))).toEqual({ type: 'ack', generation: 300, seq: 2 ** 33 });
  });

  test('AWARENESS decodes with a state', () => {
    expect(decode(wire.jsonFrame(wire.TAG.awareness, peer))).toEqual({ type: 'awareness', peer });
  });

  test('AWARENESS decodes for a member who left', () => {
    const left = { ...peer, state: null };
    expect(decode(wire.jsonFrame(wire.TAG.awareness, left))).toEqual({ type: 'awareness', peer: left });
  });

  test('ERROR decodes', () => {
    expect(decode(wire.jsonFrame(wire.TAG.error, { code: 'state_refetch' }))).toEqual({ type: 'error', code: 'state_refetch' });
  });

  test.each(['created', 'updated', 'deleted'] as const)('COMMENTS decodes a %s thread', (change) => {
    expect(decode(wire.jsonFrame(wire.TAG.comments, { threadId: 't-1', change }))).toEqual({
      type: 'comments',
      threadId: 't-1',
      change,
    });
  });
});

// Plan 1.
describe('bytes that are no server frame', () => {
  const unended = [0x80, 0x80];

  test.each([
    ['nothing', Uint8Array.of()],
    ['the tag of HELLO', wire.helloFrame(1, stateVector)],
    ['an unknown tag', Uint8Array.of(0x7f, 1, 2)],
    ['SYNC with no generation', Uint8Array.of(wire.TAG.sync)],
    ['SYNC with no role', Uint8Array.of(wire.TAG.sync, 1)],
    ['SYNC with an unknown role', wire.syncFrame(1, 3, stateVector, update)],
    ['SYNC with no length', Uint8Array.of(wire.TAG.sync, 1, 2)],
    ['SYNC with a cut state vector', Uint8Array.of(wire.TAG.sync, 1, 2, 5, 1, 2)],
    ['UPDATE with no generation', Uint8Array.of(wire.TAG.update)],
    ['UPDATE with an unended number', Uint8Array.of(wire.TAG.update, ...unended)],
    ['ACK with no sequence', Uint8Array.of(wire.TAG.ack, 1)],
    ['ACK with an unended sequence', Uint8Array.of(wire.TAG.ack, 1, ...unended)],
    ['ERROR that is not JSON', wire.bytesOf([wire.TAG.error], wire.toUtf8('{"code"'))],
    ['ERROR without a code', wire.jsonFrame(wire.TAG.error, {})],
    ['ERROR with a code that is no text', wire.jsonFrame(wire.TAG.error, { code: 4 })],
    ['ERROR that is null', wire.jsonFrame(wire.TAG.error, null)],
    ['AWARENESS that is a list', wire.jsonFrame(wire.TAG.awareness, [peer])],
    ['AWARENESS without a user', wire.jsonFrame(wire.TAG.awareness, { ...peer, userId: undefined })],
    ['AWARENESS with an unknown role', wire.jsonFrame(wire.TAG.awareness, { ...peer, role: 'owner' })],
    ['AWARENESS with a state that is text', wire.jsonFrame(wire.TAG.awareness, { ...peer, state: 'here' })],
    ['AWARENESS with a state that is a list', wire.jsonFrame(wire.TAG.awareness, { ...peer, state: [1] })],
    ['COMMENTS without a thread', wire.jsonFrame(wire.TAG.comments, { change: 'created' })],
    ['COMMENTS with an unknown change', wire.jsonFrame(wire.TAG.comments, { threadId: 't-1', change: 'moved' })],
  ])('answers null for %s', (_name, bytes) => {
    expect(decode(bytes)).toBeNull();
  });

  const valid = [
    wire.syncFrame(300, 2, stateVector, update),
    wire.updateFrame(300, update),
    wire.ackFrame(300, 300),
    wire.jsonFrame(wire.TAG.awareness, peer),
    wire.jsonFrame(wire.TAG.error, { code: 'conflict' }),
    wire.jsonFrame(wire.TAG.comments, { threadId: 't-1', change: 'created' }),
  ];

  test('never throws on a cut frame', () => {
    for (const frame of valid) {
      for (let length = 0; length < frame.length; length += 1) {
        expect(() => decode(frame.slice(0, length))).not.toThrow();
      }
    }
  });

  test('never throws on damaged bytes', () => {
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647);
    for (let round = 0; round < 500; round += 1) {
      const frame = valid[round % valid.length].slice();
      for (let flips = 0; flips < 3; flips += 1) frame[next() % frame.length] = next() % 256;
      expect(() => decode(frame)).not.toThrow();
    }
  });
});
