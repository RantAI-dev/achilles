// Both logs are on wall time and the acts on the run's clock.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../../cases/host.ts';
import type { CalmWatcher } from '../calm.ts';
import { judgeEndedByServer, type EndedLogRead } from '../endedByServer.ts';
import type { SoakDocker } from '../docker.ts';
import { runClockOf } from '../runClock.ts';
import { createSampler } from '../sampler.ts';
import { judgeServerEnds } from '../serverEnds.ts';
import type { Act, RowOutcome, Sample } from '../types.ts';
import { baseConfig, makeEnd, makeSample, T0 } from './made.ts';

const cfg = baseConfig(false);
const IP = '10.231.0.31';
// An office cut at 200 s, so a server end is asked for from 199 s on.
const acts: Act[] = [
  { t: T0 + 100_000, kind: 'office-start', room: 'office-1', detail: { ip: IP } },
  { t: T0 + 200_000, kind: 'office-cut', room: 'office-1' },
];
/** Samples every 10 s whose wall clock runs ahead of the run's by `offset` at their time. */
const samples = (offset: (at: number) => number): Sample[] =>
  Array.from({ length: 40 }, (_, i) => makeSample(i * 10_000, { wallOffsetMs: offset(i * 10_000) }));

const serverRow = (wall: number, given: Sample[]) =>
  judgeServerEnds(cfg, acts, { ends: [makeEnd(T0 + wall, 'office-1')], joinedRooms: ['calm'], badLines: 0 }, { samples: given }).outcome;
const endedRow = (wall: number, given: Sample[]) => {
  const read: EndedLogRead = {
    ends: [{
      kind: 'end', t: T0 + wall, ip: IP, port: 1, openedAt: T0 + 110_000, websocket: true, by: 'server', how: 'close', code: 1000,
      saidItLeaves: false, clientSilentMs: 0, bytesFromClient: 1,
    }],
    missed: [], notSeen: [], open: [], sawListening: true, endedWithOver: true, badLines: 0,
  };
  return judgeEndedByServer(cfg, acts, read, given).row.outcome;
};

describe('a time of a log on the run clock', () => {
  test.each<[string, number, (at: number) => number, RowOutcome]>([
    // The offset is 150 ms: a log time of 199.1 s is 198.95 s of the run, before the window.
    ['a drift that no clock-step shows', 199_100, () => 150, 'fails'],
    ['the same without drift', 199_100, () => 0, 'holds'],
    // The offset goes from 0 to 600 ms between the two samples around the end.
    ['an end that only one of two offsets excuses', 199_300, (at) => (at >= 200_000 ? 600 : 0), 'can-not-tell'],
    ['an end that both offsets excuse', 205_000, (at) => (at >= 210_000 ? 600 : 0), 'holds'],
    ['an end that neither offset excuses', 150_000, (at) => (at >= 160_000 ? 600 : 0), 'fails'],
  ])('%s, in both rows', (_label, wall, offset, want) => {
    expect(serverRow(wall, samples(offset))).toBe(want);
    expect(endedRow(wall, samples(offset))).toBe(want);
  });

  test('gives one reading for offsets up to 200 ms apart and two beyond', () => {
    const near = runClockOf([], samples((at) => (at >= 20_000 ? 200 : 0)));
    expect(near(T0 + 15_000)).toEqual([T0 + 15_000, T0 + 15_000]);
    const far = runClockOf([], samples((at) => (at >= 20_000 ? 201 : 0)));
    expect(far(T0 + 15_000)).toEqual([T0 + 15_000, T0 + 14_799]);
    expect(far(T0 + 35_000)).toEqual([T0 + 34_799, T0 + 34_799]);
  });

  test('follows the clock-step acts in a folder whose samples have no offset', () => {
    const stepped = runClockOf([{ t: T0 + 100_000, kind: 'clock-step', detail: { deltaMs: 700 } }], [makeSample(0)]);
    expect(stepped(T0 + 50_000)).toEqual([T0 + 50_000, T0 + 50_000]);
    expect(stepped(T0 + 150_700)).toEqual([T0 + 150_000, T0 + 150_000]);
    const step: Act = { t: T0 + 150_000, kind: 'clock-step', detail: { deltaMs: 700 } };
    const late = { ends: [makeEnd(T0 + 199_500, 'office-1')], joinedRooms: ['calm'], badLines: 0 };
    expect(judgeServerEnds(cfg, [...acts, step], late).outcome).toBe('fails');
  });

  test('every sample keeps the offset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-offset-'));
    try {
      const take = createSampler({
        outDir: dir,
        docker: { tailLogs: async () => '', readContainerMetrics: async () => ({ pid: null }), listParts: async () => [] } as unknown as SoakDocker,
        host: { roomSizes: async () => [] } as unknown as Host,
        calm: { drainCounters: () => ({ disconnects: 0, reconnects: 0 }) } as unknown as CalmWatcher,
        clock: { now: () => T0, wallNow: () => T0 + 40, wallOffset: () => 40, toWallIso: () => '' },
        getState: () => ({ overloadOn: false, resting: false, calmReloading: null, officeCut: null, expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0 }),
      });
      expect((await take()).wallOffsetMs).toBe(40);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
