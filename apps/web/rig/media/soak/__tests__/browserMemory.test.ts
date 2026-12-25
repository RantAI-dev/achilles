import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../../cases/host.ts';
import { noteBrowserMemory } from '../browserMemory.ts';
import type { CalmWatcher } from '../calm.ts';
import type { SoakDocker } from '../docker.ts';
import { judgeSoak } from '../judge.ts';
import { formatReport } from '../report.ts';
import { createSampler } from '../sampler.ts';
import type { Act } from '../types.ts';
import { healthyFixture, MB, rowOf, T0 } from './made.ts';

describe('the memory of the browser', () => {
  test('each sample has the working set of the browser container', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrig-memory-'));
    try {
      const metrics = (bytes: number) => ({ pid: 1, running: true, restarts: 0, workingSetBytes: bytes, cpuMs: 0 });
      const sample = await createSampler({
        outDir: dir,
        docker: {
          tailLogs: async () => '',
          readOpenFiles: async () => 1,
          listParts: async () => ['server', 'ana'],
          readContainerMetrics: async (part: string) => metrics(part === 'ana' ? 700 * MB : 90 * MB),
        } as unknown as SoakDocker,
        host: { roomSizes: async () => [] } as unknown as Host,
        calm: { drainCounters: () => ({ disconnects: 0, reconnects: 0 }) } as unknown as CalmWatcher,
        getState: () => ({
          overloadOn: false, resting: false, calmReloading: null, officeCut: null,
          expectedPeopleByRoom: {}, joinsSinceStart: 0, returnsSinceStart: 0,
        }),
      })();
      expect(sample.browserMemoryBytes).toBe(700 * MB);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the report names the first, the highest and the last reading, and the limit', () => {
    const f = healthyFixture();
    for (const s of f.samples) s.browserMemoryBytes = 500 * MB;
    f.samples[0]!.browserMemoryBytes = 300 * MB;
    f.samples[100]!.browserMemoryBytes = 900 * MB;
    f.samples.at(-1)!.browserMemoryBytes = 400 * MB;
    const report = judgeSoak(f);
    expect(formatReport(report)).toContain('- Browser memory: first 300 MB, highest 900 MB, last 400 MB, limit 1216m');
    expect(report.pass).toBe(true);
    expect(formatReport(judgeSoak(healthyFixture()))).toContain('- Browser memory: unknown');
  });

  test('a container killed for memory is written down as a fault of the rig', async () => {
    const acts: Omit<Act, 't'>[] = [];
    const asked: string[] = [];
    const says = (answer: string) => async (part: string, format: string) => (asked.push(`${part} ${format}`), answer);
    await noteBrowserMemory(says('false'), 'ana', (a) => acts.push(a));
    await noteBrowserMemory(async () => { throw new Error('no such container'); }, 'ana', (a) => acts.push(a));
    expect(acts).toHaveLength(0);
    await noteBrowserMemory(says('true'), 'ana', (a) => acts.push(a));
    expect(asked.at(-1)).toBe('ana {{.State.OOMKilled}}');
    expect(acts).toEqual([{ kind: 'rig-fault', detail: { reason: 'the browser container ran out of memory', browserMemory: true } }]);
  });

  test('a run that the browser ended is no verdict on the server, and says why', () => {
    const f = healthyFixture();
    f.acts.push({ t: T0 + 1000, kind: 'stop-reason', detail: { reason: 'Error: container ana stopped' } });
    f.acts.push({ t: T0 + 1000, kind: 'rig-fault', detail: { reason: 'the browser container ran out of memory', browserMemory: true } });
    const row = rowOf(judgeSoak(f), 'The run');
    expect(row.outcome).toBe('can-not-tell');
    expect(row.detail).toContain('fault of the rig: the browser container ran out of memory');
  });
});
