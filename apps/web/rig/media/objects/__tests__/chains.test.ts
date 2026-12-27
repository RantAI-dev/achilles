import { describe, expect, test } from 'bun:test';
import type { Opened } from '../across';
import { chains, type Link } from '../chains';
import type { ObjectResult } from '../findings';
import { parseLog } from '../mlog';
import type { Outcome } from '../report';
import { BASE, BROKEN, LEANS, MARK, run } from './bucket';
import { ANA, cam, frame, mic, objectName, picture, plainLog, sound, state, US } from './writer';

const at = (ms: number): number => US + ms * 1000;
const key = (ms: number, what = 0): Buffer => frame(2, 1, at(ms), picture(true, what));
const next = (ms: number, what = 0, flags = 0): Buffer => frame(2, flags, at(ms), picture(false, what));
/** An object with one packet of sound and these pictures. */
const plain = (seq: number, ...pictures: Uint8Array[]): Buffer => plainLog(state(), frame(1, 0, at(seq), sound()), ...pictures);
const stored = (seq: number, row: boolean, ...pictures: Uint8Array[]) => ({ seq, row, plain: plain(seq, ...pictures) });
const verdict = (o: Outcome): [string, number] => [o.verdict, o.exit];
const hits = (o: Outcome): string[] => o.report.split('\n').filter((l) => l.startsWith('  magenta  '));
const problems = (o: Outcome): string => o.report.split('problems:')[1]?.split('\nWhat a result')[0] ?? '';
const first = stored(0, true, key(0));

describe('pictures behind an object without a row', () => {
  test('are searched on the keyframe it holds, with and without a row of their own', async () => {
    for (const row of [false, true]) {
      const got = await run([first, stored(1, false, key(100, BASE)), stored(2, row, next(200, LEANS))]);
      expect([row, ...verdict(got)]).toEqual([row, 'FOUND', 1]);
      expect(hits(got).length).toBe(1);
      expect(hits(got)[0]).toContain('000002.mlog');
    }
  });

  test('with a row are searched on the counted pictures too', async () => {
    const got = await run([stored(0, true, key(0, BASE)), stored(1, false, key(100)), stored(2, true, next(200, LEANS))]);
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect(hits(got).length).toBe(1);
  });

  test('a clean new track over two such objects is clean, and each picture is counted once', async () => {
    const track = (seq: number, pictured: Uint8Array) => ({ seq, row: false, plain: plainLog(state({ tracks: [cam(3, ANA)] }), pictured) });
    const got = await run([first, track(1, frame(3, 1, at(100), picture(true))), track(2, frame(3, 0, at(200), picture(false)))]);
    expect(verdict(got)).toEqual(['CLEAN', 0]);
    expect(got.report).toContain('3 objects (2 without a row), 3 pictures and 1 sound');
  });

  test('one that does not decode in either order fails the scan', async () => {
    const got = await run([first, stored(1, false, next(100, BROKEN)), stored(2, true, next(200))]);
    expect(verdict(got)).toEqual(['NOT PROVEN', 2]);
    expect(problems(got)).toContain('000001.mlog  a video frame');
    expect(problems(got).includes('000002.mlog')).toBe(false);
  });

  test('a repeat is searched once and counts for every object that holds it', async () => {
    const both = [key(0), next(100, MARK)];
    const got = await run([stored(0, false, ...both), stored(1, true, ...both, next(200))]);
    expect(verdict(got)).toEqual(['FOUND', 1]);
    expect(hits(got).length).toBe(2);
    expect(got.report).toContain('5 pictures and 2 sound');
    const uploads = await run([first, stored(1, false, next(100, MARK)), stored(2, false, next(100, MARK))]);
    expect(hits(uploads).map((l) => l.includes('000001.mlog'))).toEqual([true, false]);
  });
});

/** The chains of the video track, as the time of each picture and how many objects hold it. */
function drawn(...objects: [counted: boolean, ...pictures: Uint8Array[]][]): string[] {
  const results = new Map<string, ObjectResult>();
  const logs = objects.map(([counted, ...pictures], seq): Opened => {
    results.set(`o${seq}`, { name: `o${seq}`, size: 0, kind: 'log', row: '', checked: [], pictures: 0, sounds: 0 });
    return { object: `o${seq}`, name: objectName(seq), row: null, counted, log: parseLog(plainLog(state(), ...pictures)) };
  });
  const text = (link: Link): string => `${(link[0]!.frame.us - US) / 1000}${link.length > 1 ? `x${link.length}` : ''}`;
  return chains(logs, results, () => false).map((chain) => chain.map(text).join(' '));
}

describe('the order pictures are decoded in', () => {
  test('counted objects alone, and all objects without what is repeated', () => {
    expect(drawn([true, key(0), next(1)], [true, next(2)])).toEqual(['0 1 2']);
    expect(drawn([true, key(0)], [false, next(1), next(2)], [true, next(1), next(3)])).toEqual(['0 1 3', '0 1x2 2 3']);
    expect(drawn([false, key(0)], [false, key(0), next(1)], [false, key(0), next(1)])).toEqual(['0x3 1x2']);
  });

  test('a repeat has the same track, rtp and bytes, and lies in front of what is new', () => {
    expect(drawn([true, key(0), next(1)], [false, next(1, MARK)])).toEqual(['0 1', '0 1 1']);
    expect(drawn([true, key(0), next(1)], [false, frame(2, 0, at(1), picture(false), 91)])).toEqual(['0 1', '0 1 1']);
    // The writer moves a time to the edge of a withdrawal before it stores the frame again.
    expect(drawn([true, key(0), next(3)], [false, frame(2, 0, at(2), picture(false), 270)])).toEqual(['0 3', '0 3x2']);
    // Behind another keyframe the same bytes give another picture.
    expect(drawn([true, key(0), next(1)], [false, key(2), next(1)])).toEqual(['0 1', '0 1 2 1']);
    expect(drawn([true, key(0), next(0), next(0)], [false, key(5)])).toEqual(['0 0 0', '0 0 0 5']);
  });

  test('many objects without a row give no more than two chains', () => {
    const many = Array.from({ length: 200 }, (_, i): [boolean, Uint8Array] => [i % 2 === 0, i === 0 ? key(0) : next(i)]);
    expect(drawn(...many).map((chain) => chain.split(' ').length)).toEqual([100, 200]);
  });

  test('a number wrongly used for picture and sound never mixes the two', () => {
    const results = new Map<string, ObjectResult>();
    const logs = [cam(2, ANA), mic(2, ANA)].map((track, seq): Opened => {
      results.set(`o${seq}`, { name: `o${seq}`, size: 0, kind: 'log', row: '', checked: [], pictures: 0, sounds: 0 });
      const data = seq === 0 ? key(0) : frame(2, 0, at(1), sound());
      return { object: `o${seq}`, name: objectName(seq), row: null, counted: false, log: parseLog(plainLog(state({ tracks: [track] }), data)) };
    });
    expect(chains(logs, results, () => false).length).toBe(2);
  });
});

describe('pictures from a loss mark to the next keyframe', () => {
  const lossy = stored(0, true, key(0), next(100, 0, 2), next(200), key(300), next(400));

  test('are counted per object and prove nothing', async () => {
    const got = await run([lossy, stored(1, true, next(500, 0, 2))]);
    expect(verdict(got)).toEqual(['NOT PROVEN', 2]);
    expect(got.report).toContain('000000.mlog  2');
    expect(got.report).toContain('000001.mlog  1');
    expect(problems(got)).toContain('3 pictures from a loss mark');
  });

  test('count when only the second copy of a repeated picture has the mark', async () => {
    const got = await run([first, stored(1, false, next(100)), stored(2, false, next(100, 0, 2), next(200))]);
    expect(verdict(got)).toEqual(['NOT PROVEN', 2]);
    expect(got.report).toContain('000002.mlog  2');
  });

  test('are allowed on demand, and stay in the report and its limits', async () => {
    const got = await run([lossy], { allowLoss: true });
    expect(verdict(got)).toEqual(['CLEAN', 0]);
    expect(got.report).toContain('000000.mlog  2');
    expect(got.report).toContain('In this run that is so for 2 pictures');
  });

  test('reach into the next object, and a keyframe with the mark ends them', async () => {
    const over = await run([stored(0, true, key(0), next(100, 0, 2)), stored(1, true, next(200)), stored(2, true, frame(2, 3, at(300), picture(true)), next(400))]);
    expect(problems(over)).toContain('2 pictures from a loss mark');
  });

  test('are searched all the same: a mark in them is found', async () => {
    for (const allowLoss of [false, true]) {
      const got = await run([stored(0, true, key(0), next(100, 0, 2), next(200, MARK))], { allowLoss });
      expect(verdict(got)).toEqual(['FOUND', 1]);
    }
  });
});
