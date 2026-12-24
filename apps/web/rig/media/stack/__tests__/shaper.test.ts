import { describe, expect, test } from 'bun:test';
import type { Docker } from '../docker.ts';
import { parseTime } from '../shape.ts';
import { startShaper } from '../shaper.ts';

const COUNTERS = JSON.stringify(['30:', '40:'].map((handle) => ({ handle, packets: 1, drops: 0, bytes: 100 })));

/** Answers like the two sidecars, with a clock of its own for each. */
function sidecars(times: Record<string, number[]>): Docker {
  return {
    start: async () => {},
    inspect: async () => '02:42:0a:e7:07:0a',
    exec: async (part: string, command: string[]) => {
      const line = command.at(-1)!;
      if (!line.includes('date')) return '';
      return `${line.includes('qdisc show') ? `${COUNTERS}\n` : ''}${times[part]!.shift()}\n`;
    },
  } as unknown as Docker;
}

describe('the times of a step', () => {
  const ana = { part: 'ana', ip: '10.231.7.11' };
  const server = { part: 'server', ip: '10.231.7.10' };

  test('run from the first direction shaped to the last one freed, and the clean step goes on from there', async () => {
    const T = 1_700_000_000_000;
    const docker = sidecars({ 'tc-ana': [T + 40, T + 9000], 'tc-server': [T + 10, T + 9300] });
    const shaper = await startShaper(docker, ana, server);
    const cut = await (await shaper.begin('cut'))();
    expect([cut.start - T, cut.end - T]).toEqual([10, 9300]);
    expect(cut.shaped?.up.sentPackets).toBe(1);

    const clean = await (await shaper.begin('clean'))();
    expect(clean.start - T).toBe(9300);
    expect(clean.end).toBeGreaterThan(clean.start);
    const again = await (await shaper.begin('clean'))();
    expect(again.start).toBe(clean.end);
  });

  test('are an error when the sidecar did not say them', () => {
    expect(parseTime('x\n1700000000123\n')).toBe(1_700_000_000_123);
    expect(() => parseTime('1700000000%3N\n')).toThrow('not a time');
  });
});
