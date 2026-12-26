import { describe, expect, test } from 'bun:test';
import { STAMP_PERIOD } from '../../signal/strip.ts';
import type { PictureEvent, RigEvent, Source } from '../../types.ts';
import { caseEvents, middle, valuesOf, voidReasons, worst, type CaseRun } from '../values.ts';

const T = 1_700_000_000_000;
const up = { sentPackets: 1, sentBytes: 0, droppedPackets: 0, bypassedPackets: 0 };
const run = (id: CaseRun['id'], more: Partial<CaseRun> = {}): CaseRun => ({
  id, attempt: 1, load: 1, published: T - 5000, start: T, end: T + 85_000,
  slow: { kbit: 200, start: T, end: T + 40_000, up }, commands: [], throttled: {}, failed: [], void: [], ...more,
});

/** A picture carries only the low bits of its time. */
const drawn = (t: number) => Math.floor(t) % STAMP_PERIOD;

/** New pictures of ana, ten a second, from `from` to `to` after T. */
function pictures(viewer: string, source: Source, from: number, to: number, more: Partial<PictureEvent> = {}): PictureEvent[] {
  const saw = source === 'camera' ? 1 : 17;
  return Array.from({ length: (to - from) / 100 }, (_, i) => {
    const t = T + from + i * 100;
    return { k: 'picture', t, viewer, from: 'ana', source, stamp: drawn(t), saw, width: 640, height: 360, ...more };
  });
}

test('the worse viewer counts: never before no number, and that before the larger number', () => {
  expect(worst([3, 7])).toBe(7);
  expect(worst([3, { missing: 'why' }])).toEqual({ missing: 'why' });
  expect(worst([null, { missing: 'why' }])).toBe(null);
});

test('one of three unmutes may have no number, two may not, and never counts as one', () => {
  const missing = { missing: 'why' };
  expect(middle([100, missing, 300])).toBe(200);
  expect(middle([100, missing, missing])).toEqual(missing);
  expect(middle([missing])).toEqual(missing);
  expect(middle([null, null, missing])).toBe(null);
});

describe('case d', () => {
  const low = (viewer: string, from: number, to: number) => pictures(viewer, 'camera', from, to, { height: 180 });

  test('has the full height when it has stayed for 3 s, at the later viewer', () => {
    const events = [
      ...low('ben', 0, 41_000), ...pictures('ben', 'camera', 41_000, 85_000),
      ...low('cleo', 0, 43_000), ...pictures('cleo', 'camera', 43_000, 85_000),
    ];
    expect(valuesOf(events, run('d')).own.fullHeight).toBe(3000);
  });

  test('says never when the full height does not last that long', () => {
    const events = [
      ...low('ben', 0, 41_000), ...pictures('ben', 'camera', 41_000, 85_000),
      ...low('cleo', 0, 43_000), ...pictures('cleo', 'camera', 43_000, 45_500), ...low('cleo', 45_500, 85_000),
    ];
    expect(valuesOf(events, run('d')).own.fullHeight).toBe(null);
  });

  test('has no number for sound without a melody to compare with', () => {
    expect(valuesOf([], run('d')).own.gone).toEqual({ missing: 'no melody to compare with' });
  });
});

describe('case b', () => {
  const shared = (viewer: string) => [
    // Painted before the command: not of this share.
    ...pictures(viewer, 'screen_share', 500, 600, { stamp: drawn(T - 1) }),
    ...pictures(viewer, 'screen_share', 2000, 5000, { width: 960, contrast: 0 }),
    ...pictures(viewer, 'screen_share', 5000, 22_000, { width: 1920, contrast: 1 }),
  ];

  test('counts the first and the first sharp picture from the command, and freezes for as long as starts does', () => {
    const own = valuesOf([...shared('ben'), ...shared('cleo')], run('b', { commands: [T + 100] })).own;
    // The pictures stop at 22 s: that is the end of the 20 s from the first one.
    expect([own.firstPicture, own.sharp, own.frozen]).toEqual([1900, 4900, 0]);
  });

  test('says never when one viewer got no picture', () => {
    const own = valuesOf(shared('ben'), run('b', { commands: [T + 100] })).own;
    expect([own.firstPicture, own.sharp, own.frozen]).toEqual([null, null, null]);
  });
});

test('case c takes the median of the three unmutes', () => {
  const commands = [T + 20_000, T + 60_000, T + 100_000];
  const delays = [300, 900, 600];
  const events = ['ben', 'cleo'].flatMap((viewer) =>
    commands.flatMap((asked, i): RigEvent[] => {
      const at = asked - T + delays[i]!;
      const tone: RigEvent = { k: 'tone', t: asked + 200 + delays[i]!, viewer, from: 'ana', source: 'microphone', hop: 10, symbols: [3, 3, 3] };
      return [tone, ...pictures(viewer, 'camera', at, at + 500, { height: 180 }), ...pictures(viewer, 'camera', at + 500, at + 1000)];
    }),
  );
  const own = valuesOf(events, run('c', { commands, end: T + 120_000 })).own;
  expect([own.firstSound, own.firstPicture, own.fullHeight]).toEqual([800, 600, 1100]);
});

test('who had to reconnect is named once', () => {
  const state = (who: string, name: string): RigEvent => ({ k: 'state', t: T + 1, who, name });
  const events = [state('ana', 'reconnecting'), state('ana', 'reconnecting'), state('ben', 'disconnected'), state('cleo', 'connected')];
  expect(valuesOf(events, run('a')).lost).toEqual(['ana reconnecting', 'ben disconnected']);
});

test('a case reads only what ana sent for it', () => {
  const melody = (who: string, t: number): RigEvent => ({ k: 'melody-start', t, who, source: 'microphone', person: 1, ctx: 0 });
  const events = [melody('ana', T - 60_000), melody('ben', T - 60_000), melody('ana', T - 4000), { k: 'stall' as const, t: T + 90_000, who: 'ben', ms: 1 }];
  expect(caseEvents(events, run('a'))).toEqual([events[1]!, events[2]!]);
});

test('a case is void when the line was not slowed, or not as set', () => {
  const reasons = (more: Partial<CaseRun>) => voidReasons([], run('a', more)).filter((r) => !r.includes('painted'));
  expect(reasons({})).toEqual([]);
  expect(reasons({ slow: null })).toEqual(['the line was not slowed']);
  expect(reasons({ slow: { kbit: 100, start: T, end: T + 1000, up: { ...up, bypassedPackets: 1 } } })).toEqual(['slow up: traffic went around the filter']);
  expect(reasons({ throttled: { ben: 0.5 } })).toEqual(['ben: throttled in 50% of periods']);
});
