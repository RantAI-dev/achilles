import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../../cases/host.ts';
import type { CalmWatcher } from '../calm.ts';
import { createSoakDocker, type SoakDocker } from '../docker.ts';
import { createSampler } from '../sampler.ts';

describe('logs of a container', () => {
  test('a failing docker is an error, not a log', async () => {
    const docker = createSoakDocker('mrig-test', async () => ({ code: 1, out: '', err: 'Error response from daemon' }));
    await expect(docker.tailLogs('server', '1970-01-01T00:00:00Z')).rejects.toThrow('code 1');
    const fine = createSoakDocker('mrig-test', async () => ({ code: 0, out: 'a\n', err: 'b\n' }));
    expect(await fine.tailLogs('server', '1970-01-01T00:00:00Z')).toBe('a\nb\n');
  });

  test('a read that failed leaves the panic search where it was', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-logs-'));
    try {
      const since: string[] = [];
      let wall = 1_700_000_000_000;
      const real = createSoakDocker('mrig-test', async (args) => {
        since.push(args[args.indexOf('--since') + 1]!);
        return since.length === 1
          ? { code: 1, out: '', err: 'Error response from daemon' }
          : { code: 0, out: `${new Date(wall).toISOString()} ok\n`, err: '' };
      });
      const docker = {
        tailLogs: real.tailLogs,
        readContainerMetrics: async () => ({ pid: null }),
        listParts: async () => [],
      } as unknown as SoakDocker;
      const take = createSampler({
        outDir: dir,
        docker,
        host: { roomSizes: async () => [] } as unknown as Host,
        calm: { drainCounters: () => ({ disconnects: 0, reconnects: 0 }) } as unknown as CalmWatcher,
        clock: { now: () => wall, wallNow: () => wall, wallOffset: () => 0, toWallIso: (t) => new Date(t).toISOString() },
        getState: () => ({ overloadOn: false, resting: false, calmReloading: null, officeCut: null, expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0 }),
      });
      for (let i = 0; i < 3; i++) {
        wall += 120_000;
        await take();
      }
      expect(since[1]).toBe(since[0]!);
      expect(Date.parse(since[2]!)).toBe(Date.parse(since[1]!) + 240_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
