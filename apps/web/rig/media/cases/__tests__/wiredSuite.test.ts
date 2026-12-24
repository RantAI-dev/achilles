/** The cases with people who have no browser, whole, against the made-up server. */
import { describe, expect, test } from 'bun:test';
import type { Case } from '../types.ts';
import { deleteTells } from '../suite/deleteTells.ts';
import { heldNegotiation } from '../suite/heldNegotiation.ts';
import { joinAnswer } from '../suite/joinAnswer.ts';
import { roomList } from '../suite/roomList.ts';
import { tokenRefused } from '../suite/tokenRefused.ts';
import type { RigEvent, StateEvent } from '../../types.ts';
import { play, type Wrong } from './call.ts';

/** Following three melodies for half a minute is slow, and nothing in this case needs a quick look. */
const RARELY: Wrong = { looksEvery: 3000 };
const CASES: [Case, Wrong?][] = [[tokenRefused], [roomList], [deleteTells], [joinAnswer], [heldNegotiation, RARELY]];

for (const [which, good] of CASES) {
  test(`${which.name} passes with a good server, and fails where it says when it is broken on purpose`, async () => {
    expect(await play(which, good)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(which, good, true)).toMatchObject({ result: 'pass', check: which.broken.fails });
  });
}

/** Changes the detail of these events. */
const change = (which: (e: StateEvent) => boolean, more: (detail: any) => object): Wrong => ({
  event: (e: RigEvent) => (e.k === 'state' && which(e) ? { ...e, detail: { ...e.detail, ...more(structuredClone(e.detail)) } } : e),
});
const drops = (which: (e: StateEvent) => boolean): Wrong => ({ event: (e) => (e.k === 'state' && which(e) ? null : e) });
const failed = async (which: Case, wrong: Wrong) => {
  const { result, check, came, reason } = await play(which, wrong);
  return [result, check ?? reason, came];
};

const ben = (e: StateEvent) => e.name === 'signal.join' && e.who === 'ben';

describe('delete-tells-everyone', () => {
  test('is not content with a connection that only ends', async () => {
    expect((await failed(deleteTells, drops((e) => e.name === 'signal.leave' && e.who === 'cleo'))).slice(0, 2)).toEqual(['fail', deleteTells.broken.fails]);
  });
});

describe('join-answer', () => {
  test('finds a camera in another codec', async () => {
    const wrong = change(ben, ({ otherParticipants: [ana] }) => {
      ana.tracks.find((track: any) => track.type === 'VIDEO').mimeType = 'video/VP9';
      return { otherParticipants: [ana] };
    });
    const [result, check, came] = await failed(joinAnswer, wrong);
    expect([result, check]).toEqual(['fail', joinAnswer.broken.fails]);
    expect(came!).toContain('vp9');
  });
});

describe('join-answer, about what the client library works with,', () => {
  const check = async (wrong: Wrong) => {
    const [result, name, came] = await failed(joinAnswer, wrong);
    return result === 'pass' ? 'pass' : `${name}: ${came}`;
  };

  test('takes the first answer, and a second one is a fault too', async () => {
    const twice = { after: ben, ms: 500 };
    expect(await check({ adds: twice })).toBe('the join is answered only once: it was answered 2 times');
    let first = true;
    const wrong: Wrong = {
      adds: twice,
      event(e) {
        if (e.k !== 'state' || !ben(e) || !first) return e;
        first = false;
        return { ...e, detail: { ...e.detail, room: { name: 'join-answer', sid: 'RM_wrong' } } };
      },
    };
    expect(await check(wrong)).toContain('the room is the one the server lists: sid is "RM_wrong"');
  });

  test('takes a codec in either case', async () => {
    const lower = change(ben, ({ otherParticipants }) => JSON.parse(JSON.stringify({ otherParticipants }).replace('video/VP8', 'video/vp8')));
    expect(await check(lower)).toBe('pass');
  });

  test('waits for a list that comes late, and not for ever', async () => {
    const late = (calls: number): Wrong => ({ service: (method, reply) => (method === 'ListRooms' && calls-- > 0 ? { status: 200, body: {} } : reply) });
    expect(await check(late(3))).toBe('pass');
    expect(await check(late(Infinity))).toBe('the server lists the room, and ben in it: it does not list the room');
  });

  test('names a time between two pings that no case can wait for', async () => {
    for (const pingInterval of [0, 11, 3600]) expect(await check(change(ben, () => ({ pingInterval, pingTimeout: 9999 })))).toContain(`every ${pingInterval} s, and`);
    expect(await check(change(ben, () => ({ pingTimeout: 5 })))).toContain('out after 5 s');
  });

  test('names what would keep a browser from connecting', async () => {
    expect(await check(change(ben, () => ({ subscriberPrimary: true })))).toContain('subscriberPrimary is true');
    expect(await check(change(ben, () => ({ iceServers: [{ urls: ['turns:a:443'] }, { urls: ['http://b'] }] })))).toContain('number 2 has http://b');
    expect(await check(change(ben, () => ({ iceServers: [{ urls: [] }] })))).toContain('number 1 has none');
    expect(await check(change(ben, () => ({ iceServers: [] })))).toBe('pass');
  });
});

describe('held-negotiation', () => {
  test('says nothing about a server that did not wait for the answer', async () => {
    expect(await failed(heldNegotiation, { ...RARELY, offersAgain: true })).toEqual(['not-tested', 'the server made dan another offer while his answer was held', undefined]);
  });

  test('finds a server that takes no late answer', async () => {
    const [result, check, came] = await failed(heldNegotiation, { ...RARELY, ignoresAnswers: true });
    expect([result, check]).toEqual(['fail', 'the server offers him the microphone of ana']);
    expect(came!).toContain('has no track');
  });

  test('finds an answer that belongs to no open offer', async () => {
    const wrong = change((e) => e.name === 'signal.answered', ({ id }) => ({ id: id + 1 }));
    expect((await failed(heldNegotiation, { ...RARELY, ...wrong })).slice(0, 2)).toEqual(['fail', 'his answer is for the offer that was open']);
  });
});

describe('room-list', () => {
  interface Row { name: string; sid: string; num_participants: number }
  const lists = (more: (rooms: Row[]) => Row[]): Wrong => ({
    service: (method, reply) => (method === 'ListRooms' && reply.status === 200 ? { ...reply, body: { rooms: more((reply.body as { rooms: Row[] }).rooms) } } : reply),
  });
  const refuses = (reply: { status: number; body: unknown }): Wrong => ({ service: (method, good) => (method === 'ListRooms' && good.status !== 200 ? reply : good) });
  const ghost = { name: 'ghost', sid: 'RM_ghost', num_participants: 0 };
  const BOTH = 'the list has both rooms with the right number';

  test('compares the sid and the number of each room, and wants it once', async () => {
    const wrong = [
      (rooms: Row[]) => rooms.map((row) => ({ ...row, sid: `${row.sid}x` })),
      (rooms: Row[]) => rooms.map((row) => ({ ...row, num_participants: 1 })),
      (rooms: Row[]) => [...rooms, ...rooms.slice(0, 1).map((row) => ({ ...row, sid: 'RM_again' }))],
      (rooms: Row[]) => rooms.slice(0, 1),
    ];
    for (const more of wrong) expect((await failed(roomList, lists(more))).slice(0, 2)).toEqual(['fail', BOTH]);
  });

  test('finds a room that nobody made, unless it was there before the case', async () => {
    expect(await failed(roomList, lists((rooms) => (rooms.length > 0 ? [...rooms, ghost] : rooms)))).toEqual(['fail', BOTH, 'ghost is in the list, and nobody made it']);
    expect((await failed(roomList, lists((rooms) => [...rooms, ghost])))[0]).toBe('pass');
  });

  test('takes both ways to say that somebody may not, and none that gives the list too', async () => {
    expect((await failed(roomList, refuses({ status: 403, body: null })))[0]).toBe('pass');
    for (const reply of [{ status: 401, body: { rooms: [] } }, { status: 403, body: { rooms: [ghost] } }, { status: 200, body: {} }, { status: 404, body: null }]) {
      expect((await failed(roomList, refuses(reply))).slice(0, 2)).toEqual(['fail', 'who may not list gets no list']);
    }
  });

  test('names a time for an empty room that no case can wait for', async () => {
    for (const departureTimeout of [0, 31]) {
      const [result, , came] = await failed(roomList, change((e) => e.name === 'signal.join', ({ room }) => ({ room: { ...room, departureTimeout } })));
      expect([result, came]).toEqual(['fail', `${departureTimeout} s, and it has to be more than 0 and at most 30`]);
    }
  });

  test('finds one room that has two sids', async () => {
    const wrong = change((e) => e.name === 'signal.join' && e.who === 'cleo', ({ room }) => ({ room: { ...room, sid: 'RM_two' } }));
    expect((await failed(roomList, wrong))[1]).toBe('each is told a room, and who joins the same room the same one');
  });
});

describe('token-refused', () => {
  const answers = (about: string, status: number) => change((e) => e.name === 'signal.knocked' && e.detail?.about === about, () => ({ status }));

  test('takes 403 from a token that lacks the right, and from no other', async () => {
    expect((await failed(tokenRefused, answers('without the right to join', 403)))[0]).toBe('pass');
    expect((await failed(tokenRefused, answers('without the right to join', 101)))[0]).toBe('fail');
    for (const about of ['signed with another secret', 'over', 'not valid yet', 'none']) {
      expect((await failed(tokenRefused, answers(about, 403))).slice(0, 2)).toEqual(['fail', tokenRefused.broken.fails]);
    }
  });

  test('wants the others to be told of a good one', async () => {
    const aboutEli = (e: StateEvent) => e.who === 'ana' && e.name === 'signal.update' && JSON.stringify(e.detail).includes('"eli"');
    expect((await failed(tokenRefused, drops(aboutEli)))[2]).toBe('she was not');
  });

  test('finds word of a token that was not good, however late it comes', async () => {
    const lastKnock = (e: StateEvent) => e.name === 'signal.knocked' && e.detail?.about === 'none' && e.detail.address === 'older' && e.detail.at === 'check';
    const what = { who: 'ana', name: 'signal.update', detail: { participants: [{ identity: 'eli', sid: 'PA_bad', state: 'ACTIVE' }] } };
    expect((await failed(tokenRefused, { adds: { after: lastKnock, ms: 1000, what } })).slice(0, 2)).toEqual(['fail', 'ana hears of nobody']);
    const [result, check, came] = await failed(tokenRefused, { adds: { after: lastKnock, ms: 4500, what } });
    expect([result, check]).toEqual(['fail', 'ana is told of eli now, and never was of another one']);
    expect(came!).toContain('she was told of PA_bad');
  });

  test('finds one door that opens', async () => {
    for (const address of ['ours', 'older']) {
      const wrong = change((e) => e.name === 'signal.knocked' && e.detail?.about === 'none' && e.detail.at === 'join' && e.detail.address === address, () => ({ status: 101 }));
      expect((await failed(tokenRefused, wrong)).slice(0, 2)).toEqual(['fail', tokenRefused.broken.fails]);
    }
  });
});
