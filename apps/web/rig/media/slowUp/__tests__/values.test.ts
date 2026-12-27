import { describe, expect, test } from 'bun:test';
import { STAMP_PERIOD } from '../../signal/strip.ts';
import type { PictureEvent, RigEvent, Source } from '../../types.ts';
import { caseEvents, middle, valuesOf, voidReasons, worst, type CaseRun } from '../values.ts';
import { anaHeard } from './heard.ts';

const T = 1_700_000_000_000;
const up = { sentPackets: 500, sentBytes: 500_000, droppedPackets: 0, bypassedPackets: 0 };
/** How long each case plans the slow line, written out so that a changed length is seen here. */
const PLANNED = { a: 60_000, b: 60_000, c: 120_000, d: 40_000 };
const KBIT = { a: 100, b: 400, c: 400, d: 200 };
const run = (id: CaseRun['id'], more: Partial<CaseRun> = {}): CaseRun => ({
  id, attempt: 1, load: 1, published: T - 5000, start: T, end: T + 85_000,
  slow: { kbit: KBIT[id], start: T, end: T + PLANNED[id], up }, commands: [], throttled: {}, failed: [], void: [], ...more,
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
  const events = anaHeard(T, -2000, 0);
  const reasons = (more: Partial<CaseRun>) => voidReasons(events, run('a', more)).filter((r) => !r.includes('painted'));
  expect(reasons({})).toEqual([]);
  expect(reasons({ slow: null })).toEqual(['the line was not slowed']);
  expect(reasons({ slow: { kbit: 100, start: T, end: T + 60_000, up: { ...up, bypassedPackets: 1 } } })).toEqual(['slow up: traffic went around the filter']);
  expect(reasons({ throttled: { ben: 0.5 } })).toEqual(['ben: throttled in 50% of periods']);
});

test('a case is void when a command did not work', () => {
  expect(voidReasons([], run('a', { failed: ['mute camera: no answer'] }))).toContain('mute camera: no answer');
});

describe('the same time on every server', () => {
  const planned = (id: CaseRun['id'], slowMs: number, endMs: number) =>
    voidReasons([], run(id, { commands: [T + 100], end: T + endMs, slow: { kbit: 200, start: T, end: T + slowMs, up } }))
      .filter((r) => r.includes('planned'));
  const shortSlow = 'the line was slow for less than planned';
  const shortWatch = 'ben and cleo were watched for less than planned';

  test('voids a case whose slow line or whose watch was shorter than planned', () => {
    for (const [id, slow, watched] of [['a', 60_000, 60_000], ['b', 60_000, 60_000], ['c', 120_000, 120_000], ['d', 40_000, 105_000]] as const) {
      expect([id, planned(id, slow, watched)]).toEqual([id, []]);
      expect([id, planned(id, slow - 1, watched)]).toEqual([id, [shortSlow]]);
      expect([id, planned(id, slow, watched - 1)]).toEqual([id, [shortWatch]]);
    }
  });

  test('voids d only when the way back is more than 1 s short', () => {
    expect(planned('d', 70_000, 114_000)).toEqual([]);
    expect(planned('d', 70_000, 113_999)).toEqual(['the way back was watched for less than planned']);
  });

  test('does not count the filled share after the planned slow time', () => {
    const rows = ['ben', 'cleo'].flatMap((viewer) =>
      [[-1000, 0, 0], [59_000, 48_000, 0], [61_000, 96_000, 48_000]].map(([at, total, concealed]): RigEvent => ({
        k: 'stats', t: T + at!, who: viewer, from: 'ana', source: 'microphone', dir: 'in',
        totalSamplesReceived: total, concealedSamples: concealed, silentConcealedSamples: 0,
      })));
    expect(valuesOf(rows, run('a', { slow: { kbit: 100, start: T, end: T + 70_000, up } })).own.filled).toBe(0);
  });

  test('does not count a share that arrives after the planned slow time', () => {
    const events = ['ben', 'cleo'].flatMap((viewer) => pictures(viewer, 'screen_share', 60_500, 61_000, { width: 1920, contrast: 1 }));
    const own = valuesOf(events, run('b', { commands: [T + 100], slow: { kbit: 400, start: T, end: T + 70_000, up } })).own;
    expect([own.firstPicture, own.sharp]).toEqual([null, null]);
  });

  test('does not count a sound or a picture of c after the planned slow time', () => {
    const at = (ms: number) => {
      const events = ['ben', 'cleo'].flatMap((viewer): RigEvent[] => [
        { k: 'tone', t: T + ms, viewer, from: 'ana', source: 'microphone', hop: 10, symbols: [3, 3, 3] },
        ...pictures(viewer, 'camera', ms, ms + 500),
      ]);
      const slow = { kbit: 400, start: T, end: T + 140_000, up };
      const own = valuesOf(events, run('c', { commands: [T + 110_000], end: T + 150_000, slow })).own;
      return [own.firstSound, own.firstPicture, own.fullHeight];
    };
    expect(at(119_000)).toEqual([9000, 9000, 9000]);
    expect(at(121_000)).toEqual([null, null, null]);
  });

  test('reads the freezes of d for the planned slow time and the way back for 45 s', () => {
    const events = ['ben', 'cleo'].flatMap((viewer) => [
      ...pictures(viewer, 'camera', 0, 40_100),
      ...pictures(viewer, 'camera', 50_000, 95_100, { height: 180 }),
      ...pictures(viewer, 'camera', 95_100, 110_000),
    ]);
    const own = valuesOf(events, run('d', { end: T + 200_000, slow: { kbit: 200, start: T, end: T + 50_000, up } })).own;
    expect([own.frozen, own.fullHeight]).toEqual([0, null]);
  });

  test('judges ben and cleo for the planned time of the case', () => {
    const events = [
      ...pictures('cleo', 'camera', 0, 60_000, { from: 'ben' }),
      ...pictures('ben', 'camera', 0, 60_000, { from: 'cleo' }),
    ];
    // The last picture is 100 ms before the end, which is no freeze.
    expect(valuesOf(events, run('a')).others.frozen).toBe(0);
  });
});

describe('case c before an unmute', () => {
  const commands = [T + 20_000, T + 60_000, T + 100_000];
  const mutes = [T, T + 40_000, T + 80_000];
  const muted = (events: RigEvent[], more: Partial<CaseRun> = {}) =>
    voidReasons(events, run('c', { commands, mutes, ...more })).filter((r) => r.includes('muted'));
  /** A piece of one second from `from` after T, with `hops` symbols in a row from `ms` into it. */
  const sound = (from: number, ms: number, hops = 3, viewer = 'ben'): RigEvent => ({
    k: 'tone', t: T + from, viewer, from: 'ana', source: 'microphone', hop: 10,
    symbols: Array.from({ length: 100 }, (_, i) => (i >= ms / 10 && i < ms / 10 + hops ? 3 : -1)),
  });
  const picture = (drawnAt: number, shownAt: number, viewer = 'cleo') =>
    pictures(viewer, 'camera', shownAt, shownAt + 100, { stamp: drawn(T + drawnAt) });
  const heard = ['ana was still heard while muted (unmute 2)'];
  const seen = ['ana was still seen while muted (unmute 2)'];

  test('voids the case when a viewer still hears her from 2 s after the mute on', () => {
    for (const viewer of ['ben', 'cleo']) expect(muted([sound(41_500, 600, 3, viewer)])).toEqual(heard);
    expect(muted([sound(41_500, 500)])).toEqual(heard);
    // One of the three hops is before the 2 s are over.
    expect(muted([sound(41_500, 490)])).toEqual([]);
    // All three hops before the unmute, then two and one of them.
    expect(muted([sound(59_500, 470)])).toEqual(heard);
    for (const ms of [480, 490]) expect(muted([sound(59_500, ms)])).toEqual(['ana was heard as she was unmuted (unmute 2)']);
    expect(muted([sound(59_500, 500)])).toEqual([]);
  });

  test('takes three hops in a row for sound, also across two pieces, and not one or two', () => {
    for (const hops of [1, 2]) expect([hops, muted([sound(41_500, 600, hops)])]).toEqual([hops, []]);
    const [end, start] = [sound(41_500, 980, 2), sound(42_500, 0, 1)];
    expect([muted([end]), muted([start])]).toEqual([[], []]);
    expect(muted([end, start])).toEqual(heard);
  });

  test('voids the case when a viewer gets a picture of her drawn while muted', () => {
    for (const viewer of ['ben', 'cleo']) expect(muted(picture(42_500, 42_600, viewer))).toEqual(seen);
    expect(muted(picture(59_900, 60_200))).toEqual(seen);
    expect(muted(picture(41_000, 43_000))).toEqual([]);
    expect(muted(picture(60_000, 60_100))).toEqual([]);
  });

  test('counts from when the mute was asked, and from 20 s before the unmute in a run that does not say', () => {
    const late = [sound(41_000, 500)];
    expect(muted(late, { mutes: [T, T + 39_300, T + 80_000] })).toEqual(heard);
    expect(muted(late, { mutes: undefined })).toEqual([]);
    expect(muted([sound(42_000, 0)], { mutes: undefined })).toEqual(heard);
  });
});

test('a case is void when a viewer did not hear her before the line was slowed', () => {
  const unheard = (events: RigEvent[]) => voidReasons(events, run('a'), 'pair1-candidate').filter((r) => r.includes('did not hear'));
  const of = (viewer: string) => `${viewer} did not hear ana on pair1-candidate before the line was slowed`;
  expect(unheard(anaHeard(T, -2000, 0))).toEqual([]);
  expect(unheard(anaHeard(T, -2000, 0, ['ben']))).toEqual([of('cleo')]);
  // Heard only once the line was slow, or before this case published her.
  expect(unheard(anaHeard(T, 0, 2000))).toEqual([of('ben'), of('cleo')]);
  expect(unheard(anaHeard(T, -8000, -5000))).toEqual([of('ben'), of('cleo')]);
});

test('a case is void when the line was set to another rate than the case has', () => {
  for (const id of ['a', 'b', 'c', 'd'] as const) {
    const slow = { kbit: KBIT[id] + 1, start: T, end: T + PLANNED[id], up };
    expect(voidReasons([], run(id, { commands: [T + 100], slow }))).toContain(`slow up: set to ${KBIT[id] + 1} kbit/s instead of ${KBIT[id]}`);
  }
});

test('each unmute of c is watched for 17 s, and one that comes too late for that voids the case', () => {
  const heardAfter = (ms: number) => {
    const events = ['ben', 'cleo'].map((viewer): RigEvent => ({ k: 'tone', t: T + 20_000 + ms, viewer, from: 'ana', source: 'microphone', hop: 10, symbols: [3, 3, 3] }));
    return valuesOf(events, run('c', { commands: [T + 20_000], end: T + 120_000 })).own.firstSound;
  };
  expect([heardAfter(16_990), heardAfter(17_010)]).toEqual([16_990, null]);
  const late = (third: number) => voidReasons([], run('c', { commands: [T + 20_000, T + 60_000, T + third] })).filter((r) => r.includes('too late'));
  expect(late(103_000)).toEqual([]);
  expect(late(103_001)).toEqual(['an unmute came too late for its whole window']);
});
