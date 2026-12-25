import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../../cases/host.ts';
import type { CalmWatcher } from '../calm.ts';
import type { SoakDocker } from '../docker.ts';
import { createSampler } from '../sampler.ts';
import type { Sample } from '../types.ts';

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
});
