import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../../cases/host.ts';
import type { CalmWatcher } from '../calm.ts';
import { createSoakClock } from '../clock.ts';
import type { SoakDocker } from '../docker.ts';
import { judgeSoak } from '../judge.ts';
import { createSampler } from '../sampler.ts';
import type { Act, Sample } from '../types.ts';
import { baseConfig, rowOf, T0 } from './made.ts';

function fakeLogDocker(lines: { atWallMs: number; text: string }[], shouldFail: () => boolean = () => false) {
  let requestedTimestamps: boolean | undefined;
  const docker = {
    tailLogs: async (_part: string, sinceIso: string, timestamps?: boolean) => {
      requestedTimestamps = timestamps;
      if (shouldFail()) throw new Error('docker logs failed');
      const sinceMs = Date.parse(sinceIso);
      return lines
        .filter((l) => l.atWallMs >= sinceMs)
        .map((l) => (timestamps ? `${new Date(l.atWallMs).toISOString()} ${l.text}` : l.text))
        .join('\n');
    },
    readContainerMetrics: async () => ({
      pid: 123,
      running: true,
      restarts: 0,
      memoryBytes: 100 * 1024 * 1024,
      fileCacheBytes: 10 * 1024 * 1024,
      workingSetBytes: 90 * 1024 * 1024,
      cpuMs: 500,
      cpuPeriods: 100,
      cpuThrottled: 0,
      threads: 8,
    }),
    readOpenFiles: async () => 25,
    listParts: async () => ['server'],
  } as unknown as SoakDocker;
  return { docker, sawTimestamps: () => requestedTimestamps };
}

function minimalState() {
  return {
    overloadOn: false,
    resting: false,
    calmReloading: null,
    officeCut: null,
    expectedPeopleByRoom: { calm: 3 },
    joinsSinceStart: 3,
    returnsSinceStart: 0,
  };
}

describe('sampler resilience', () => {
  test('writes sample with nulls when listParts or readOpenFiles times out once, then recovers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-sampler-'));
    try {
      let calls = 0;
      const docker = {
        tailLogs: async () => '',
        readContainerMetrics: async () => ({
          pid: 123,
          running: true,
          restarts: 0,
          memoryBytes: 100 * 1024 * 1024,
          fileCacheBytes: 10 * 1024 * 1024,
          workingSetBytes: 90 * 1024 * 1024,
          cpuMs: 500 + calls * 100,
          cpuPeriods: 100 + calls * 10,
          cpuThrottled: 0,
          threads: 8,
        }),
        readOpenFiles: async () => {
          if (calls === 1) throw new Error('docker exec timed out after 10 s');
          return 25;
        },
        listParts: async () => {
          if (calls === 1) throw new Error('docker ps timed out after 10 s');
          return ['server'];
        },
      } as unknown as SoakDocker;

      const host = { roomSizes: async () => [{ name: 'calm', people: 3 }] } as unknown as Host;
      const calm = { drainCounters: () => ({ disconnects: 0, reconnects: 0 }) } as unknown as CalmWatcher;
      const takeSample = createSampler({
        outDir: dir,
        docker,
        host,
        calm,
        getState: () => ({
          overloadOn: false,
          resting: false,
          calmReloading: null,
          officeCut: null,
          expectedPeopleByRoom: { calm: 3 },
          joinsSinceStart: 3,
          returnsSinceStart: 0,
        }),
      });

      calls = 1;
      const first = await takeSample();
      expect(first.server.openFiles).toBeNull();
      expect(first.totalContainerMemoryMb).toBeNull();
      expect(first.apiRooms).toEqual([{ name: 'calm', people: 3 }]);

      calls = 2;
      const second = await takeSample();
      expect(second.server.openFiles).toBe(25);
      expect(second.totalContainerMemoryMb).toBe(90);

      const lines = readFileSync(join(dir, 'samples.ndjson'), 'utf8').trim().split('\n');
      expect(lines.length).toBe(2);
      const parsed = lines.map((l) => JSON.parse(l) as Sample);
      expect(parsed[0]!.server.openFiles).toBeNull();
      expect(parsed[1]!.server.openFiles).toBe(25);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('catches panics across forward, backward, and multi-step wall-clock jumps and deduplicates', async () => {
    const host = { roomSizes: async () => [{ name: 'calm', people: 3 }] } as unknown as Host;
    const calm = { drainCounters: () => ({ disconnects: 0, reconnects: 0 }) } as unknown as CalmWatcher;
    const MIN = 60_000;
    const BASE = 1_700_000_000_000;

    // 1. Panic just before a +10 min wall-clock step.
    {
      const dir = mkdtempSync(join(tmpdir(), 'soak-panic-fwd-'));
      try {
        let mono = 0;
        let wall = BASE;
        const logs: { atWallMs: number; text: string }[] = [];
        const { docker, sawTimestamps } = fakeLogDocker(logs);
        const take = createSampler({
          outDir: dir, docker, host, calm,
          clock: createSoakClock({ nowMono: () => mono, nowWall: () => wall }),
          getState: minimalState,
        });
        mono += 10_000; wall += 10_000;
        expect((await take()).server.panicLines).toBe(0);
        expect(sawTimestamps()).toBe(true);
        // Panic occurs before the forward step.
        logs.push({ atWallMs: wall + 5000, text: 'panic: before forward step' });
        mono += 10_000; wall += 10_000 + 10 * MIN;
        const s = await take();
        expect(s.server.panicLines).toBe(1);
        expect(s.server.firstPanicText).toBe('panic: before forward step');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. Panic just after a -10 min wall-clock step.
    {
      const dir = mkdtempSync(join(tmpdir(), 'soak-panic-back-'));
      try {
        let mono = 0;
        let wall = BASE;
        const logs: { atWallMs: number; text: string }[] = [];
        const { docker } = fakeLogDocker(logs);
        const take = createSampler({
          outDir: dir, docker, host, calm,
          clock: createSoakClock({ nowMono: () => mono, nowWall: () => wall }),
          getState: minimalState,
        });
        mono += 10_000; wall += 10_000;
        expect((await take()).server.panicLines).toBe(0);
        // Backward step happens, then panic logs with the earlier wall time.
        wall -= 10 * MIN;
        logs.push({ atWallMs: wall + 5000, text: 'panic: after backward step' });
        mono += 10_000; wall += 10_000;
        const s = await take();
        expect(s.server.panicLines).toBe(1);
        expect(s.server.firstPanicText).toBe('panic: after backward step');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3. Two steps between two working reads with a failed read in between.
    {
      const dir = mkdtempSync(join(tmpdir(), 'soak-panic-multi-'));
      try {
        let mono = 0;
        let wall = BASE;
        let failRead = false;
        const logs: { atWallMs: number; text: string }[] = [];
        const { docker } = fakeLogDocker(logs, () => failRead);
        const take = createSampler({
          outDir: dir, docker, host, calm,
          clock: createSoakClock({ nowMono: () => mono, nowWall: () => wall }),
          getState: minimalState,
        });
        mono += 10_000; wall += 10_000;
        expect((await take()).server.panicLines).toBe(0);
        // Step back -10 min, panic A, failed read.
        wall -= 10 * MIN;
        logs.push({ atWallMs: wall + 5000, text: 'panic: first during outage' });
        failRead = true;
        mono += 10_000; wall += 10_000;
        expect((await take()).server.panicLines).toBe(0);
        // Step forward +15 min, panic B, working read recovers both.
        wall += 15 * MIN;
        logs.push({ atWallMs: wall + 5000, text: 'panic: second after forward step' });
        failRead = false;
        mono += 10_000; wall += 10_000;
        const s = await take();
        expect(s.server.panicLines).toBe(2);
        expect(s.server.firstPanicText).toBe('panic: first during outage');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 4. One panic returned twice inside the overlap window counts once, without timestamp prefix.
    {
      const dir = mkdtempSync(join(tmpdir(), 'soak-panic-dup-'));
      try {
        let mono = 0;
        let wall = BASE;
        const logs: { atWallMs: number; text: string }[] = [
          { atWallMs: BASE + 5000, text: 'panicked at worker.rs:42' },
        ];
        const { docker } = fakeLogDocker(logs);
        const take = createSampler({
          outDir: dir, docker, host, calm,
          clock: createSoakClock({ nowMono: () => mono, nowWall: () => wall }),
          getState: minimalState,
        });
        mono += 10_000; wall += 10_000;
        const s1 = await take();
        mono += 10_000; wall += 10_000;
        const s2 = await take();
        expect(s1.server.panicLines).toBe(1);
        expect(s2.server.panicLines).toBe(1);
        expect(s1.server.firstPanicText).toBe('panicked at worker.rs:42');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('what a sample keeps', () => {
  test('who said it goes into the sample', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-stray-'));
    try {
      const { docker } = fakeLogDocker([]);
      const read = docker.readContainerMetrics.bind(docker);
      docker.listParts = async () => ['server', 'ana'];
      docker.readContainerMetrics = async (part) => ({ ...(await read(part)), ...(part === 'ana' ? { workingSetBytes: 7_000_000 } : {}) });
      const told = { disconnects: 2, reconnects: 3, strayDisconnects: 1, strayReconnects: 0 };
      const sample = await createSampler({
        outDir: dir,
        docker,
        host: { roomSizes: async () => [] } as unknown as Host,
        calm: { drainCounters: () => told } as unknown as CalmWatcher,
        getState: minimalState,
      })();
      expect(sample.calm).toEqual({ ...told, reloadActive: false });
      expect(sample.browserMemoryBytes).toBe(7_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('how far the log was read for panic lines', () => {
  /** Four samples, 10 s apart. The reads of the named ones fail. */
  async function taken(failing: number[], lines: { atWallMs: number; text: string }[] = []) {
    const dir = mkdtempSync(join(tmpdir(), 'soak-panic-read-'));
    try {
      let mono = 0;
      let nth = 0;
      const { docker } = fakeLogDocker(lines, () => failing.includes(nth));
      const take = createSampler({
        outDir: dir,
        docker,
        host: { roomSizes: async () => [] } as unknown as Host,
        calm: { drainCounters: () => ({ disconnects: 0, reconnects: 0 }) } as unknown as CalmWatcher,
        clock: createSoakClock({ nowMono: () => mono, nowWall: () => T0 + mono }),
        getState: minimalState,
      });
      const samples: Sample[] = [];
      for (nth = 1; nth <= 4; nth++) {
        mono = nth * 10_000;
        samples.push(await take());
      }
      return samples;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const serverRow = (samples: Sample[]) => rowOf(judgeSoak({ config: baseConfig(false), acts: [], samples, calmMinutes: [] }), 'Server');

  test('the row can not tell when the last read failed', async () => {
    const samples = await taken([4]);
    expect(samples.map((s) => s.server.panicsReadTo)).toEqual([T0 + 10_000, T0 + 20_000, T0 + 30_000, T0 + 30_000]);
    const row = serverRow(samples);
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toBe("the server's log was not read after +30 s");
  });

  test('a time of reading that is no number counts as never read', async () => {
    const samples = await taken([]);
    samples.at(-1)!.server.panicsReadTo = 'never' as unknown as number;
    expect(serverRow(samples).outcome).toBe('can-not-tell');
  });

  test('a failed read that a later one covers changes nothing', async () => {
    expect(serverRow(await taken([2])).outcome).toBe('holds');
  });

  test('the row can not tell when the last sample of a whole run is unreadable', async () => {
    const samples = await taken([]);
    const of = (acts: Act[], seen = samples) => rowOf(judgeSoak({
      config: baseConfig(false), acts, samples: seen, calmMinutes: [],
      unreadableFiles: [{ file: 'samples.ndjson', unreadable: 1, onlyLast: true }],
    }), 'Server').outcome;
    const end: Act = { t: T0 + 50_000, kind: 'end' };
    expect(of([end])).toBe('can-not-tell');
    // A run that was cut off has a half line as a rule, and no end.
    expect(of([])).toBe('holds');
    expect(of([end], await taken([], [{ atWallMs: T0 + 5000, text: 'panic: seen early' }]))).toBe('fails');
  });

  test('a panic line that was seen fails also when the last read failed', async () => {
    expect(serverRow(await taken([4], [{ atWallMs: T0 + 5000, text: 'panic: seen early' }])).outcome).toBe('fails');
  });

  test('a token across the 160th character of a panic line is cut out', async () => {
    const token = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhbmEifQ', 'x'.repeat(43)].join('.');
    const samples = await taken([], [{ atWallMs: T0 + 5000, text: `panic: ${'y'.repeat(130)} ${token}` }]);
    expect(samples[0]!.server.firstPanicText).toBe(`panic: ${'y'.repeat(130)} <token>`);
  });
});
