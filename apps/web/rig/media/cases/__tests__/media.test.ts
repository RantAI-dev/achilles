import { describe, expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import { expected } from '../cast.ts';
import { goesOver, showsAt, timed, unbroken } from '../media.ts';
import type { Seen } from '../types.ts';
import { picture, state } from './made.ts';

const [camera] = expected('ben', 'ana', ['camera']);
const seen = (events: RigEvent[]): Seen => ({ events, start: 900, end: 1000, by: 3500 });
const lines = (t: number, height: number) => ({ ...picture(t, 1), height }) as RigEvent;

describe('the size a picture comes in', () => {
  const small = [1000, 1100, 1200].map((t) => lines(t, 180));
  test('counts once three pictures in a row have it', () => {
    expect(showsAt(camera!, 180)(seen([lines(1000, 360), ...small]))).toEqual([]);
    expect(showsAt(camera!, 180)(seen([small[0]!, lines(1150, 360), small[2]!])).length).toBe(1);
    expect(showsAt(camera!, 180)(seen(small.slice(1))).length).toBe(1);
  });

  test('is not taken from pictures of before the step', () => {
    expect(showsAt(camera!, 180)(seen([lines(999, 180), ...small.slice(1)])).length).toBe(1);
  });
});

test('one strip that can not be read is a broken picture, whenever it came', () => {
  expect(unbroken([camera!])(seen([picture(500, 1), picture(1100, 2)]))).toEqual([]);
  expect(unbroken([camera!])(seen([picture(500, null), picture(1100, 1)]))[0]!).toContain('1 pictures of ana at ben');
});

test('no picture at all is not taken for one without a fault', () => {
  expect(unbroken([camera!])(seen([]))).toEqual(['no picture of ana came to ben']);
});

describe('the way media goes', () => {
  const way = (local: string, remote: string, connection = 'publisher', t = 1000) => state(t, 'ana', 'session', { connection, pair: { local, remote } });
  const tcp = way('prflx tcp active port 39014', 'host tcp passive port 7881');
  const udp = way('host udp port 46320', 'host udp port 7882');

  test('has to be the same on both ends', () => {
    expect(goesOver('ana', 'tcp')(seen([tcp]))).toEqual([]);
    expect(goesOver('ana', 'tcp')(seen([way('host tcp active port 1', 'host udp port 7882')])).length).toBe(1);
  });

  test('is the last one the browser told, and none while it looks for one', () => {
    expect(goesOver('ana', 'tcp')(seen([udp, tcp]))).toEqual([]);
    expect(goesOver('ana', 'tcp')(seen([tcp, udp])).length).toBe(1);
    expect(goesOver('ana', 'tcp')(seen([tcp, state(1100, 'ana', 'session', { connection: 'publisher', pair: null })])).length).toBe(1);
  });
});

test('the time until a check held is noted once it does', () => {
  const notes: string[] = [];
  const note = (text: string) => void notes.push(text);
  timed(note, 'it came', () => ['not yet'])(seen([]));
  expect(notes).toEqual([]);
  timed(note, 'it came', () => [])(seen([]));
  expect(notes).toEqual(['it came after 2.5 s']);
});
