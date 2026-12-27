// A role that changes while the socket stays: the ROLE frame, and what the session does with it.
import { describe, expect, spyOn, test } from 'bun:test';
import { decodeServerFrame } from '../frames';
import type { DocSession } from '../types';
import { append, linesOf } from './support/docs';
import { type Role, RoomConnection } from './support/fakeRoom';
import { Harness, joined } from './support/harness';
import * as wire from './support/wire';

const docOf = (session: DocSession) => session.getSnapshot().doc!;
const standing = (session: DocSession) => {
  const { phase, role, editable, notice } = session.getSnapshot();
  return { phase, role, editable, notice };
};
const liveEditor = { phase: 'live', role: 'editor', editable: true, notice: null } as const;

async function joinedAs(role: Role) {
  const h = new Harness();
  h.room.setRole('ada', role);
  const tab = h.tab();
  const session = await joined(h, tab);
  return { h, tab, session };
}

describe('a role changed on the open socket', () => {
  test.each(['viewer', 'commenter'] as const)('a %s raised to editor writes on the same socket and copy', async (role) => {
    const { h, tab, session } = await joinedAs(role);
    const doc = docOf(session);
    h.room.setRole('ada', 'editor');
    await h.settle();
    expect(standing(session)).toEqual(liveEditor);
    append(doc, 0, ' for May');
    await h.settle();
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan for May');
    expect(session.getSnapshot().unsent).toBe(0);
    expect(docOf(session)).toBe(doc);
    expect(tab.sockets.length).toBe(1);
  });

  test.each([
    ['viewer', 'commenter'],
    ['commenter', 'viewer'],
  ] as const)('a %s who becomes %s stays joined and still cannot write', async (was, becomes) => {
    const { h, tab, session } = await joinedAs(was);
    h.room.setRole('ada', becomes);
    await h.settle();
    expect(standing(session)).toEqual({ phase: 'live', role: becomes, editable: false, notice: null });
    expect(tab.sockets.length).toBe(1);
  });

  test('the same role again changes nothing', async () => {
    const { h, session } = await joinedAs('commenter');
    const before = session.getSnapshot();
    let told = 0;
    session.subscribe(() => (told += 1));
    h.room.last().send(wire.roleFrame(wire.ROLE_BYTES.commenter));
    await h.settle();
    expect(session.getSnapshot()).toBe(before);
    expect(told).toBe(0);
  });

  test('before SYNC it is ignored, because SYNC brings the role', async () => {
    const h = new Harness();
    h.room.setRole('ada', 'viewer');
    h.room.holdSync();
    const session = h.tab().open();
    await h.settle();
    h.room.last().send(wire.roleFrame(wire.ROLE_BYTES.editor));
    await h.settle();
    expect(standing(session)).toMatchObject({ phase: 'joining', role: null });
    h.room.releaseSync();
    await h.settle();
    expect(standing(session)).toMatchObject({ phase: 'live', role: 'viewer' });
  });

  test('it is taken while kept changes are still on their way', async () => {
    const { h, tab, session } = await joinedAs('editor');
    h.room.holdAcks();
    h.room.nextUpdate('dropBeforeCommit');
    append(docOf(session), 0, ' kept');
    await h.advance(30_000);
    expect(session.getSnapshot().phase).toBe('draining');
    tab.conn().send(wire.roleFrame(wire.ROLE_BYTES.commenter));
    await h.settle();
    expect(standing(session)).toMatchObject({ phase: 'draining', role: 'commenter', editable: false });
  });
});

describe('a raise after a lowering', () => {
  const lower = async (h: Harness) => {
    h.room.setRole('ada', 'viewer');
    await h.settle();
  };
  const raise = async (h: Harness) => {
    h.room.setRole('ada', 'editor');
    await h.settle();
  };

  test('takes the notice away without a new socket', async () => {
    const { h, tab, session } = await joinedAs('editor');
    await lower(h);
    expect(session.getSnapshot().notice).toEqual({ kind: 'accessLost', canRead: true });
    const sockets = tab.sockets.length;
    await raise(h);
    expect(standing(session)).toEqual(liveEditor);
    expect(tab.sockets.length).toBe(sockets);
  });

  test('five lowerings and raises within a minute end as a live editor', async () => {
    const { h, session } = await joinedAs('editor');
    for (let pair = 0; pair < 5; pair += 1) {
      await lower(h);
      expect(standing(session)).toMatchObject({ phase: 'live', role: 'viewer' });
      await raise(h);
    }
    expect(standing(session)).toEqual(liveEditor);
    append(docOf(session), 0, ' still mine');
    await h.settle();
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan still mine');
  });

  /** Three times: lowered, and raised again before the page has joined, so only the next SYNC says editor. */
  async function threeRaisesBeforeTheRejoin(held: number) {
    const { h, tab, session } = await joinedAs('editor');
    const sent = spyOn(RoomConnection.prototype, 'send');
    for (let round = 0; round < 3; round += 1) {
      const sockets = tab.sockets.length;
      h.room.setRole('ada', 'viewer');
      h.room.setRole('ada', 'editor');
      await h.settle();
      expect(tab.sockets.length).toBe(sockets + 1);
      expect(standing(session)).toEqual(liveEditor);
      await h.advance(held);
    }
    expect(sent.mock.calls.filter(([bytes]) => bytes[0] === wire.TAG.role)).toEqual([]);
    sent.mockRestore();
    await lower(h);
    return session;
  }

  test('a raise before the rejoin that then holds starts the count of losses again', async () => {
    const session = await threeRaisesBeforeTheRejoin(5_000);
    expect(standing(session)).toMatchObject({ phase: 'live', role: 'viewer' });
  });

  test('a room that says editor and refuses at once still gets a still copy', async () => {
    const session = await threeRaisesBeforeTheRejoin(0);
    expect(session.getSnapshot().phase).toBe('readOnly');
  });

  test('a lowering right behind it wins, and the text goes to the recovery copy', async () => {
    const { h, session } = await joinedAs('viewer');
    h.room.setRole('ada', 'editor');
    h.room.setRole('ada', 'viewer');
    // Only the ROLE frame is delivered; the close waits behind it.
    await h.step();
    expect(session.getSnapshot().editable).toBe(true);
    append(docOf(session), 0, ' half a thought');
    await h.settle();
    expect(standing(session)).toEqual({
      phase: 'live',
      role: 'viewer',
      editable: false,
      notice: { kind: 'accessLost', canRead: true },
    });
    expect(JSON.stringify(session.getSnapshot().recovery?.blocks)).toContain('half a thought');
    expect(linesOf(h.room.doc)[0]).toBe('Shared plan');
  });
});

describe('the ROLE frame', () => {
  const decode = (...bytes: number[]) => decodeServerFrame(Uint8Array.from(bytes).buffer as ArrayBuffer);

  test.each([
    [0, 'viewer'],
    [1, 'commenter'],
    [2, 'editor'],
  ] as const)('byte %i is %s', (byte, role) => {
    expect(decode(wire.TAG.role, byte)).toEqual({ type: 'role', role });
  });

  test.each([
    ['no byte', []],
    ['an unknown byte', [3]],
    ['two bytes', [2, 0]],
  ])('with %s is no frame', (_name, payload) => {
    expect(decode(wire.TAG.role, ...payload)).toBe(null);
  });
});
