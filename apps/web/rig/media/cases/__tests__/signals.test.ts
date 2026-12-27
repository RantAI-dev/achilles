import { describe, expect, test } from 'bun:test';
import { symbolAt } from '../../signal/melody.ts';
import type { RigEvent } from '../../types.ts';
import { expected } from '../cast.ts';
import { goesOn } from '../goesOn.ts';
import { aroundAnswer, joinAnswerOf, newsOf, reachable, sentAway, unreadable } from '../signals.ts';
import type { Seen } from '../types.ts';
import { picture, state } from './made.ts';

const seen = (events: RigEvent[], start = 1000, by = 30_000): Seen => ({ events, start, end: start, by });

describe('somebody is sent away', () => {
  const leave = (reason: string, action = 'DISCONNECT') => state(2000, 'ben', 'signal.leave', { reason, action });
  const closed = (t: number) => state(t, 'ben', 'signal.closed', { code: 1000 });
  const wrong = (...events: RigEvent[]) => sentAway('ben', 'ROOM_DELETED')(seen(events)).length;

  test('when the reason comes first and the end of the connection after it', () => {
    expect(wrong(leave('ROOM_DELETED'), closed(2001))).toBe(0);
    expect(wrong(leave('ROOM_DELETED'))).toBe(1);
    expect(wrong(closed(1999), leave('ROOM_DELETED'))).toBe(1);
    expect(wrong(closed(2001))).toBe(1);
  });

  test('and not with another reason, or when they are asked to come back', () => {
    expect(wrong(leave('PARTICIPANT_REMOVED'), closed(2001))).toBe(1);
    expect(wrong(leave('ROOM_DELETED', 'RESUME'), closed(2001))).toBe(1);
  });
});

test('the first answer to a join counts, as in the client library', () => {
  const answer = (t: number, sid: string) => state(t, 'ben', 'signal.join', { room: { sid } });
  expect(joinAnswerOf(seen([answer(999, 'RM_before'), answer(2000, 'RM_wrong'), answer(2001, 'RM_right')]), 'ben')!.room!.sid).toBe('RM_wrong');
});

test('news is about the one who is asked for, and from after the step', () => {
  const news = (t: number, identity: string) => state(t, 'ana', 'signal.update', { participants: [{ identity }, { identity: 'ana' }] });
  expect(newsOf(seen([news(2000, 'ben')]), 'ana', 'ben')).toHaveLength(1);
  expect(newsOf(seen([news(999, 'ben'), news(2000, 'cleo')]), 'ana', 'ben')).toEqual([]);
});

test('the server is reached where a candidate says, in a message of its own or in a description', () => {
  const line = (address: string) => `candidate:1 1 udp 2130648831 ${address} 7882 typ host`;
  const events = [
    state(2000, 'ben', 'signal.trickle', { candidateInit: JSON.stringify({ candidate: line('10.0.0.1') }) }),
    state(2000, 'ben', 'signal.answer', { sdp: `v=0\r\na=${line('10.0.0.2')}\r\n` }),
  ];
  expect(reachable(seen(events), 'ben')).toEqual([{ address: '10.0.0.1', port: 7882 }, { address: '10.0.0.2', port: 7882 }]);
  expect(reachable(seen([]), 'ben')).toEqual([]);
});

test('a candidate that is none is named, and stops nobody who looks for others', () => {
  const trickle = (candidateInit?: string) => state(2000, 'ben', 'signal.trickle', { candidateInit });
  const broken = ['', '{"candidate":"candi', 'null', '{}', undefined].map(trickle);
  const good = trickle('{"candidate":"candidate:1 1 udp 1 10.0.0.1 7882 typ host"}');
  for (const event of broken) expect(unreadable([event])).toEqual(['the server sent ben an ICE candidate that is none']);
  expect(reachable(seen([...broken, good]), 'ben')).toEqual([{ address: '10.0.0.1', port: 7882 }]);
  // An empty one says that there are no more.
  expect(unreadable([good, trickle('{"candidate":""}')])).toEqual([]);
});

test('an offer is before or after the first answer by its place, also in the same moment', () => {
  const offer = (id: number, midToTrackId?: object, who = 'dan') => state(1, who, 'signal.offer', { id, midToTrackId });
  const answered = (id: number) => state(1, 'dan', 'signal.answered', { id });
  const two = { id: 2, tracks: [] };
  expect(aroundAnswer([offer(2), offer(9, {}, 'eli')], 'dan')).toEqual({ before: [two], after: [] });
  expect(aroundAnswer([offer(2), answered(2), offer(3, { 1: 'TR_a' }), answered(3), offer(4)], 'dan'))
    .toEqual({ before: [two], answered: 2, after: [{ id: 3, tracks: ['TR_a'] }, { id: 4, tracks: [] }] });
});

describe('a track goes on', () => {
  const every = (from: number, to: number, saw = 1) =>
    Array.from({ length: (to - from) / 100 }, (_, i) => picture(from + i * 100, saw));
  const wrong = (events: RigEvent[]) => goesOn(expected('ben', 'ana', ['camera']))(seen(events, 10_000, 20_000)).length;

  test('while no gap since the step is longer than 2 s, what may still be on its way left out', () => {
    expect(wrong(every(9000, 20_000))).toBe(0);
    expect(wrong([...every(9000, 13_000), ...every(14_900, 20_000)])).toBe(0);
    expect(wrong([...every(9000, 13_000), ...every(15_000, 20_000)])).toBe(1);
    expect(wrong(every(9000, 16_600))).toBe(0);
    expect(wrong(every(9000, 16_400))).toBe(1);
  });

  test('only with the right number in it', () => {
    expect(wrong([...every(9000, 13_000), ...every(13_000, 16_000, 2), ...every(16_000, 20_000)])).toBe(1);
    expect(wrong([])).toBe(1);
  });

  test('and a melody in the same way', () => {
    const DAY = 1_798_099_000_000;
    const tone = (from: number, ms: number): RigEvent => ({
      k: 'tone', t: DAY + from, viewer: 'ben', from: 'ana', source: 'microphone', hop: 10,
      symbols: Array.from({ length: ms / 10 }, (_, i) => symbolAt(1, Math.floor((from + i * 10 + 5 - 90) / 60))),
    });
    const heard = (...tones: RigEvent[]) => goesOn(expected('ben', 'ana', ['microphone']))(seen([
      { k: 'melody-start', t: DAY, who: 'ana', source: 'microphone', person: 1, ctx: DAY / 1000 },
      { k: 'clock', t: DAY, who: 'ana', ctx: DAY / 1000 },
      ...tones,
    ], DAY + 10_000, DAY + 16_000)).length;
    expect(heard(tone(9000, 7000))).toBe(0);
    expect(heard(tone(9000, 2000), tone(13_000, 3000))).toBe(0);
    expect(heard(tone(9000, 2000), tone(13_500, 2500))).toBe(1);
  });
});
