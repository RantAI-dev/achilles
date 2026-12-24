import { describe, expect, test } from 'bun:test';
import type { RunResult, WatchedStep } from '../result';
import { columns, table } from '../table';

const watched: WatchedStep = {
  viewer: 'ana',
  from: 'ben',
  picture: { frozenMs: 4200, longestGapMs: 1300, picturesPerSecond: 7.25, unreadableShare: 0.01 },
  browserFrozenMs: null,
  sound: { goneMs: 0, longestGapMs: 90, stretchedMs: 40, pausedMs: 210, unsteady: false, sources: 'disagrees' },
  filledIn: { percent: 3.14 },
  lipSync: { result: 'ok', seconds: [], medianMs: -34.6, p95Ms: 51, worstMs: -80, jumpShare: 0 },
  back: { toTop: { ms: 45_000, never: true }, toPicture: { ms: 200, never: false }, toSound: null },
  wrongPictures: [],
  wrongMelody: [{ t: 1, saw: 3 }],
  askedHeight: 360,
};
const counters = { sentPackets: 900, sentBytes: 2_000_000, droppedPackets: 100, bypassedPackets: 0 };
const result: RunResult = {
  out: '/somewhere',
  recipe: 'livekit-1.14.1',
  browser: 'chrome',
  size: 'small',
  people: ['ana', 'ben', 'cleo'],
  shaped: 'ana',
  versions: { server: '1.14.1', browser: 'Chrome/154.0.0.0', client: '2.25.0' },
  failed: null,
  serverStarted: true,
  strangers: [],
  validity: { valid: true, reasons: [] },
  steps: [{
    mark: { step: 'rate400', start: 0, end: 40_000, shaped: { up: counters, down: counters } },
    load: 9.5, freeMemoryMb: 4000, serverCpu: null,
    watched: [watched, { ...watched, from: 'cleo', lipSync: { result: 'clock', jumpShare: 0.4 } }],
  }],
  loopback: { browser: 'chrome', medianMs: -31.2, worstMs: -40, load: 8 },
  cpu: { ana: { periods: 400, throttled: 4, usedMs: 20_000 } },
  serverCpu: null,
  serverCpus: 1,
};
const lineOf = (text: string, start: string) => text.split('\n').find((line) => line.startsWith(start))!.split(/\s\s+/);

describe('the table', () => {
  const text = table(result);
  test('says browser, picture size and number of people first', () => {
    expect(text.split('\n')[0]!.startsWith('chrome, 640x360, 3 people.')).toBe(true);
  });

  test('prints the offset of the browser next to the lip sync and does not subtract it', () => {
    expect(text).toContain('this browser gives -31 ms');
    expect(text).toContain('not subtracted');
    expect(lineOf(text, 'ana < ben')).toEqual([
      'ana < ben', 'rate400 40', '4.2', '1.3', 'no source', '7.3', '1.0', '360', '3.1', '0.0', '90', '40', '210', 'disagrees',
      'never(45.0)', '0.2', '-', '-35', '51', '-80', '0+1',
    ]);
    expect(table({ ...result, loopback: null })).toContain('this browser gives not known');
  });

  test('says why there is no lip sync, and what the shaping did', () => {
    expect(lineOf(text, 'ana < cleo')).toContain('clock');
    expect(text).toContain('up 400 kbit/s, 10.0% dropped, 0 around the filter');
    expect(text).toContain('load 9.5');
  });

  test('names the reasons of a void run and an early end', () => {
    const bad = table({ ...result, steps: [], failed: 'ana was gone', validity: { valid: false, reasons: [{ kind: 'rig', text: 'one' }, { kind: 'load', text: 'two' }] } });
    expect(bad).toContain('VOID: one; two');
    expect(bad).toContain('ended early: ana was gone');
    expect(bad).toContain('no step was finished');
  });

  test('keeps its columns straight', () => {
    expect(columns([['a', 'step', 'x'], ['long', 's', '10.0']])).toEqual(['a     step     x', 'long  s     10.0']);
  });
});
