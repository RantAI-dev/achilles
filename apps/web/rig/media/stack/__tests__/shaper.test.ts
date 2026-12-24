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
      // One command for the whole step: it prints the start, waits, and prints counters and end.
      if (line.includes('sleep 4 ')) return `${times[part]!.shift()}\n${COUNTERS}\n${times[part]!.shift()}\n`;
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

  test('of a given length come from one command on each side, which waits by itself', async () => {
    const T = 1_700_000_000_000;
    const docker = sidecars({ 'tc-ana': [T + 40, T + 4040], 'tc-server': [T + 10, T + 4010] });
    const shaper = await startShaper(docker, ana, server);
    const holding = shaper.hold('cut', 4000);
    expect(await shaper.begin('clean').catch((error: Error) => error.message)).toBe('the step cut has not ended');
    const cut = await holding;
    expect([cut.start - T, cut.end - T]).toEqual([10, 4040]);
    expect(cut.shaped?.down.sentPackets).toBe(1);
    expect((await (await shaper.begin('clean'))()).start - T).toBe(4040);
  });

  test('are an error when the sidecar did not say them', () => {
    expect(parseTime('x\n1700000000123\n')).toBe(1_700_000_000_123);
    expect(() => parseTime('1700000000%3N\n')).toThrow('not a time');
  });
});
