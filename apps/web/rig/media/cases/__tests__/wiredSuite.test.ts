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

for (const which of [tokenRefused, roomList, deleteTells, joinAnswer, heldNegotiation]) {
  test(`${which.name} passes with a good server, and fails where it says when it is broken on purpose`, async () => {
    expect(await play(which)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(which, {}, true)).toMatchObject({ result: 'pass', check: which.broken.fails });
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

describe('delete-tells-everyone', () => {
  test('is not content with a connection that only ends', async () => {
    expect((await failed(deleteTells, drops((e) => e.name === 'signal.leave' && e.who === 'cleo'))).slice(0, 2)).toEqual(['fail', deleteTells.broken.fails]);
  });
});

describe('join-answer', () => {
  const ben = (e: StateEvent) => e.name === 'signal.join' && e.who === 'ben';

  test('finds a camera in another codec', async () => {
    const wrong = change(ben, ({ otherParticipants: [ana] }) => {
      ana.tracks.find((track: any) => track.type === 'VIDEO').mimeType = 'video/VP9';
      return { otherParticipants: [ana] };
    });
    const [result, check, came] = await failed(joinAnswer, wrong);
    expect([result, check]).toEqual(['fail', joinAnswer.broken.fails]);
    expect(came!).toContain('VP9');
  });
});

describe('held-negotiation', () => {
  test('says nothing about a server that did not wait for the answer', async () => {
    expect(await failed(heldNegotiation, { offersAgain: true })).toEqual(['not-tested', 'the server made dan another offer while his answer was held', undefined]);
  });

  test('finds a server that takes no late answer', async () => {
    const [result, check, came] = await failed(heldNegotiation, { ignoresAnswers: true });
    expect([result, check]).toEqual(['fail', 'the server offers him the microphone of ana']);
    expect(came!).toContain('has no track');
  });

  test('finds an answer that belongs to no open offer', async () => {
    const wrong = change((e) => e.name === 'signal.answered', ({ id }) => ({ id: id + 1 }));
    expect((await failed(heldNegotiation, wrong)).slice(0, 2)).toEqual(['fail', 'his answer is for the offer that was open']);
  });
});

describe('token-refused', () => {
  test('finds one door that opens', async () => {
    for (const address of ['ours', 'older']) {
      const wrong = change((e) => e.name === 'signal.knocked' && e.detail?.about === 'none' && e.detail.at === 'join' && e.detail.address === address, () => ({ status: 101 }));
      expect((await failed(tokenRefused, wrong)).slice(0, 2)).toEqual(['fail', tokenRefused.broken.fails]);
    }
  });
});
