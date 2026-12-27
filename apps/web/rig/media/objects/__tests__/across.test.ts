import { describe, expect, test } from 'bun:test';
import { checkAcross, checkAllowed, type Opened } from '../across';
import { parseLog } from '../mlog';
import type { Row } from '../open';
import { ANA, US, ana, cam, event, frame, mic, objectName, picture, plainLog, sound, state } from './writer';

function opened(seq: number, records: Uint8Array[], over: Partial<Opened> = {}): Opened {
  return { object: `o${seq}`, name: objectName(seq), row: null, counted: true, log: parseLog(plainLog(...records)), ...over };
}

const rules = (...objects: Opened[]): number[] => checkAcross(objects).map((f) => f.rule);
const untracked = [state(), event(US + 1, 'untrack', { n: 1 })];

describe('rules across objects', () => {
  test('rule 13: a track number used again', () => {
    expect(rules(opened(0, untracked), opened(1, [state()]))).toEqual([13]);
    expect(rules(opened(0, [state()]), opened(1, [state({ tracks: [mic(2, ANA)] })]))).toEqual([13]);
    expect(rules(opened(0, [state()]), opened(1, [state()]))).toEqual([]);
    // Another worker numbers from the start.
    expect(rules(opened(0, untracked), opened(1, [state()], { name: objectName(0, 2) }))).toEqual([]);
  });

  test('rule 13: a state that reuses several numbers names each of them once', () => {
    const swapped = { ...cam(1, ANA), source: 'screen_share' };
    const numbers = (...objects: Opened[]) => checkAcross(objects).map((f) => f.track);
    const loose = { counted: false };
    // Number 1 was ended by a counted object; the owner of 2 is known only from an upload.
    const one = opened(0, [state({ tracks: [mic(1, ANA)] }), event(US + 1, 'untrack', { n: 1 })]);
    const two = opened(1, [state({ tracks: [cam(2, ANA)] })], loose);
    expect(numbers(one, two, opened(2, [state({ tracks: [swapped, mic(2, ANA)] })], loose))).toEqual([1, 2]);
    expect(numbers(opened(0, [state()]), opened(1, [state({ tracks: [swapped, mic(2, ANA)] })]))).toEqual([1, 2]);
  });

  test('rules 13 and 14: without a row, judged behind the counted objects and changing nothing for them', () => {
    const inter = [state(), frame(2, 0, US, picture(false))];
    const key = [state(), frame(2, 1, US, picture(true))];
    const loose = { counted: false };
    expect(rules(opened(1, [state()], loose), opened(0, untracked))).toEqual([13]);
    expect(rules(opened(0, inter, loose))).toEqual([14]);
    expect(rules(opened(1, inter, loose), opened(0, key))).toEqual([]);
    // What comes after it is not in front of it, and its own records count for nobody else.
    expect(rules(opened(0, inter, loose), opened(1, key))).toEqual([14]);
    expect(rules(opened(0, untracked, loose), opened(1, [state()]))).toEqual([]);
    expect(rules(opened(0, key, loose), opened(1, inter))).toEqual([14]);
    // A picture may build on one of another upload without a row, but only in front of it.
    expect(rules(opened(1, inter, loose), opened(0, key, loose))).toEqual([]);
    expect(rules(opened(0, inter, loose), opened(1, key, loose))).toEqual([14]);
    // Two of them give the number to two sources, or to two people.
    const share = [state({ tracks: [{ ...cam(2, ANA), source: 'screen_share' }] })];
    expect(rules(opened(0, key, loose), opened(1, share, loose))).toEqual([13]);
    expect(rules(opened(0, share, loose), opened(1, key))).toEqual([13]);
    expect(rules(opened(0, key), opened(1, share))).toEqual([13]);
    // An upload that was tried again ends the same track again.
    expect(rules(opened(0, untracked, loose), opened(1, untracked, loose), opened(2, untracked))).toEqual([]);
  });

  test('rule 14: the first picture of a track is a keyframe', () => {
    const later = [state(), frame(2, 0, US, picture(false))];
    const key = [state(), frame(2, 1, US, picture(true))];
    expect(rules(opened(0, later))).toEqual([14]);
    expect(rules(opened(1, later), opened(0, key))).toEqual([]);
    expect(rules(opened(0, [state()]), opened(1, later))).toEqual([14]);
  });

  test('rule 15: first and last time of the row', () => {
    const row = (firstUs: number, lastUs: number): Row => ({ fence: 1, seq: 0, bytes: 0, sha256: '', firstUs, lastUs });
    const records = [state(), frame(1, 0, US + 20_000, sound())];
    expect(rules(opened(0, records, { row: row(US, US + 20_000) }))).toEqual([]);
    expect(rules(opened(0, records, { row: row(US + 1, US + 20_000) }))).toEqual([15]);
    expect(rules(opened(0, records, { row: row(US, US) }))).toEqual([15]);
  });

  test('rule 16: a record of a person outside their allowed time', () => {
    const interval = { identity: ANA, connectionId: ana.conn, fromUs: US, toUs: US + 100_000 };
    const row = { fence: 1, seq: 0, bytes: 0, sha256: '', firstUs: US, lastUs: US };
    const judge = (records: Uint8Array[], ...intervals: (typeof interval)[]) => checkAllowed(opened(0, records, { row }), intervals).length;
    const loose = (us: number) => checkAllowed(opened(0, [state(), frame(1, 0, us, sound())]), [interval]).length;
    expect([loose(US + 3_100_399), loose(US + 3_100_400)]).toEqual([0, 1]);
    const inside = [state(), frame(1, 0, US + 20_000, sound())];
    expect(judge(inside, interval)).toBe(0);
    expect(judge(inside)).toBe(2);
    expect(judge(inside, { ...interval, connectionId: 'PA_old' })).toBe(2);
    expect(judge(inside, { ...interval, fromUs: US + 1000 })).toBe(1);
    expect(judge([state(), frame(1, 0, US + 100_400, sound())], interval)).toBe(1);
    expect(judge([state(), frame(1, 0, US + 100_399, sound())], interval)).toBe(0);
    // Only the closing records may carry the end itself (plus the margin of the clocks).
    expect(judge([state(), event(US + 100_400, 'untrack', { n: 1 })], interval)).toBe(0);
    expect(judge([state(), event(US + 100_400, 'mute', { n: 1 })], interval)).toBe(1);
    expect(judge([state({ tracks: [cam(1, ANA)] }), event(US + 100_401, 'untrack', { n: 1 })], interval)).toBe(1);
  });
});
