import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dockerTimeoutMs, soakRunArgs, spawnWithTimeout } from '../docker.ts';
import { teardownSoak } from '../teardown.ts';

describe('teardown and docker timeouts', () => {
  test('writes report before sweep, tolerates log failure, and keeps exit code on sweep failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'soak-teardown-'));
    const order: string[] = [];
    const lines: string[] = [];
    try {
      const code = await teardownSoak({
        run: 'mrig-deadbeef',
        outDir: dir,
        finish: async () => { order.push('finish'); },
        saveLogs: async () => {
          order.push('logs');
          throw new Error('docker logs boom');
        },
        writeReport: () => {
          order.push('report');
          writeFileSync(join(dir, 'report.md'), 'PASS\n');
          return { exitCode: 0, markdown: 'PASS\n' };
        },
        sweep: async () => {
          order.push('sweep');
          throw new Error('leftovers remain');
        },
        cleanupTemp: () => { order.push('cleanup'); },
        print: (t) => lines.push(t),
      });
      expect(order).toEqual(['finish', 'logs', 'report', 'sweep', 'cleanup']);
      expect(code).toBe(0);
      expect(existsSync(join(dir, 'report.md'))).toBe(true);
      const md = readFileSync(join(dir, 'report.md'), 'utf8');
      expect(md.startsWith('PASS\n')).toBe(true);
      expect(md).toContain('saving container logs failed');
      expect(md).toContain('achilles.media-rig=mrig-deadbeef');
      expect(md).toContain('docker rm -fv');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('assigns command-specific docker timeouts', () => {
    expect(dockerTimeoutMs(['inspect', 'x'])).toBe(10_000);
    expect(dockerTimeoutMs(['ps', '-aq'])).toBe(10_000);
    expect(dockerTimeoutMs(['exec', 'x', 'ls'])).toBe(10_000);
    expect(dockerTimeoutMs(['logs', '--since', '2026-01-01T00:00:00Z', 'x'])).toBe(10_000);
    expect(dockerTimeoutMs(['logs', '--timestamps', 'x'])).toBe(60_000);
    expect(dockerTimeoutMs(['run', '-d', 'img'])).toBe(60_000);
    expect(dockerTimeoutMs(['network', 'rm', 'n'])).toBe(60_000);
    expect(dockerTimeoutMs(['rm', '-fv', 'c'])).toBe(60_000);
    expect(dockerTimeoutMs(['stop', '-t', '5', 'c'])).toBe(20_000);
  });

  test('kills a hanging child process when its timeout expires', async () => {
    let message = '';
    try {
      await spawnWithTimeout('sh', ['-c', 'sleep 10'], 100);
    } catch (err) {
      message = String(err);
    }
    expect(message).toContain('timed out');
  });

  test('soakRunArgs inserts log caps right after docker run -d', () => {
    const args = soakRunArgs('mrig-1', {
      part: 'ana', image: 'img', command: ['go'], net: { ip: '10.231.0.20' }, memory: '1g', cpus: 1, pids: 64,
    });
    expect(args.slice(0, 6)).toEqual(['run', '-d', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=2']);
  });
});
