import { describe, expect, test } from 'bun:test';
import type { Opened } from '../across';
import { chains, type MayShow } from '../chains';
import type { ObjectResult } from '../findings';
import { parseLog } from '../mlog';
import { checkOrder } from '../order';
import type { Outcome } from '../report';
import { run } from './bucket';
import { frame, objectName, picture, plainLog, sound, state, US } from './writer';

const never: MayShow = () => false;
/** A picture and a packet of sound by their number, 100 ms apart. */
const pic = (i: number, rtp = i * 9000, us = US + i * 100_000): Buffer => frame(2, i === 0 ? 1 : 0, us, picture(i === 0, i), rtp >>> 0);
const pics = (...numbers: number[]): Buffer[] => numbers.map((i) => pic(i));
const snd = (i: number, rtp: number): Buffer => frame(1, 0, US + i * 20_000, sound(i), rtp >>> 0);

/** Object and place of each step back, as the number of the frame in the object. */
function steps(...objects: [counted: boolean, frames: Uint8Array[]][]): string[] {
  const results = new Map<string, ObjectResult>();
  const logs = objects.map(([counted, frames], seq): Opened => {
    results.set(`o${seq}`, { name: `o${seq}`, size: 0, kind: 'log', row: '', checked: [], pictures: 0, sounds: 0 });
    return { object: `o${seq}`, name: objectName(seq), row: null, counted, log: parseLog(plainLog(state(), ...frames)) };
  });
  const found = checkOrder(logs, chains(logs, results, never)).map(({ object, offset, rule }) => {
    const { log } = logs.find((l) => l.object === object)!;
    return `${rule} ${object}/${log.frames.findIndex((f) => f.offset === offset)}`;
  });
  return [...new Set(found)];
}

describe('rule 17: the rtp of a track goes on', () => {
  test('inside an object, for each track on its own', () => {
    expect(steps([true, pics(0, 1, 2, 3)])).toEqual([]);
    expect(steps([true, pics(0, 1, 3, 2, 4)])).toEqual(['17 o0/3']);
    expect(steps([true, [snd(0, 960), snd(1, 1920), snd(2, 1919)]])).toEqual(['17 o0/2']);
    expect(steps([true, [pic(0, 90_000), snd(0, 0), pic(1, 99_000), snd(1, 960)]])).toEqual([]);
  });

  test('one number twice is allowed for sound only', () => {
    expect(steps([true, [snd(0, 960), snd(1, 960), snd(2, 1920)]])).toEqual([]);
    expect(steps([true, [pic(0), pic(1), pic(2, 9000)]])).toEqual(['17 o0/2']);
  });

  test('over the end of its 32 bits, for picture and sound', () => {
    const edge = 2 ** 32;
    expect(steps([true, [pic(0, edge - 9000), pic(1, 0), pic(2, 9000)]])).toEqual([]);
    expect(steps([true, [pic(0, edge - 9000), pic(1, 9000), pic(2, 0)]])).toEqual(['17 o0/2']);
    expect(steps([true, [snd(0, edge - 960), snd(1, 0), snd(2, edge - 1)]])).toEqual(['17 o0/2']);
  });

  test('from one counted object to the next', () => {
    expect(steps([true, pics(0, 1, 2)], [true, pics(3, 4)])).toEqual([]);
    expect(steps([true, pics(0, 1, 3)], [true, pics(2, 4)])).toEqual(['17 o1/0']);
    // An upload between the two does not hide it.
    expect(steps([true, pics(0, 1, 3)], [false, pics(1)], [true, pics(2, 4)])).toEqual(['17 o2/0']);
  });

  test('over uploads without a row, where a repeat is no step back', () => {
    expect(steps([true, pics(0, 1)], [false, pics(2, 3)], [false, pics(2, 3, 4)], [true, pics(2)], [true, pics(3, 4, 5)])).toEqual([]);
    expect(steps([true, pics(0, 1)], [false, pics(3)], [false, pics(2, 4)])).toEqual(['17 o2/0']);
    expect(steps([true, pics(0, 1)], [false, pics(2, 3)], [true, [pic(2), pic(3, 27_000, US + 250_000), pic(4)]])).toEqual([]);
  });

  test('inside an upload that only repeats, though its chain leaves the repeats out', () => {
    expect(steps([true, pics(0, 1, 2, 3)], [false, pics(2, 1)])).toEqual(['17 o1/1']);
  });

  test('fails the scan', async () => {
    const verdict = (o: Outcome): [string, number] => [o.verdict, o.exit];
    const bucket = (...numbers: number[]) => run([{ seq: 0, plain: plainLog(state(), snd(0, 0), ...pics(...numbers)) }]);
    expect(verdict(await bucket(0, 2, 3, 4))).toEqual(['CLEAN', 0]);
    const got = await bucket(0, 2, 4, 3);
    expect(verdict(got)).toEqual(['NOT PROVEN', 2]);
    expect(got.report).toContain('rule 17 at offset');
  });
});
