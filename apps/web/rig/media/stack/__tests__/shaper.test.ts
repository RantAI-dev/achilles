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

describe('a step that fails', () => {
  const T = 1_700_000_000_000;
  const ana = { part: 'ana', ip: '10.231.7.11' };
  const server = { part: 'server', ip: '10.231.7.10' };
  const LEFT = JSON.stringify([{ handle: '1:' }, { handle: '40:' }]);

  /** Keeps what is on the network of each side. `fails` says what docker does not do, and why. */
  function network(fails: (part: string, line: string) => string | undefined) {
    const rules = new Set<string>();
    const docker = {
      start: async () => {},
      inspect: async () => '02:42:0a:e7:07:0a',
      exec: async (part: string, command: string[]) => {
        const line = command.at(-1)!;
        const why = fails(part, line);
        // The rules came or went with the first words of the command, before the rest of it failed.
        if (line.includes('qdisc add')) rules.add(part);
        if (why) throw new Error(why);
        if (line.includes('qdisc del')) rules.delete(part);
        if (line.includes('|| true')) return rules.has(part) ? LEFT : '[{"handle":"0:"}]';
        if (line.includes('sleep 4 ')) return `${T}\n${COUNTERS}\n${T + 4000}\n`;
        return `${line.includes('qdisc show') ? `${COUNTERS}\n` : ''}${T}\n`;
      },
    } as unknown as Docker;
    return { rules, shaper: startShaper(docker, ana, server) };
  }
  const saying = (work: Promise<unknown>) => work.then(() => 'nothing', (error: Error) => error.message);
  const begins = 'date +%s%3N';
  const hold = 'sleep 4 ';
  const ends = (line: string) => line.startsWith('tc -s');

  for (const side of ['tc-ana', 'tc-server']) {
    test(`leaves no rules and the way free for the next one, whatever failed at ${side}`, async () => {
      let broken = true;
      const places: [string, (line: string) => boolean, (made: Awaited<ReturnType<typeof startShaper>>) => Promise<unknown>][] = [
        ['hold', (line) => line.includes(hold), (made) => made.hold('cut', 4000)],
        ['begin', (line) => line.includes('qdisc add') && line.endsWith(begins), (made) => made.begin('cut')],
        ['the end', ends, async (made) => (await made.begin('cut'))()],
      ];
      for (const [name, at, work] of places) {
        broken = true;
        const { rules, shaper } = network((part, line) => (broken && part === side && at(line) ? `${name} broke` : undefined));
        const made = await shaper;
        expect(await saying(work(made))).toBe(`${name} broke`);
        expect([...rules]).toEqual([]);
        broken = false;
        expect((await made.hold('cut', 4000)).end).toBe(T + 4000);
      }
    });
  }

  test('says its own error when the rules can not be taken away either, and lets nothing begin until they are', async () => {
    let stuck = true;
    const { rules, shaper } = network((_, line) => (stuck && line.includes(hold) ? 'the step broke' : stuck && line.includes('|| true') ? 'the clean-up broke' : undefined));
    const made = await shaper;
    expect(await saying(made.hold('cut', 4000))).toBe('the step broke');
    expect(rules.size).toBe(2);
    for (const step of ['clean', 'cut'] as const) expect(await saying(made.begin(step))).toBe('the rules of the step cut are still on the network');
    stuck = false;
    await made.begin('clean');
    expect(rules.size).toBe(0);
  });

  test('waits for the other side, which would take the rules of the next step away', async () => {
    let free = () => {};
    const slow = new Promise<void>((done) => (free = done));
    const docker = {
      start: async () => {},
      inspect: async () => '02:42:0a:e7:07:0a',
      exec: async (part: string, command: string[]) => {
        const line = command.at(-1)!;
        if (line.includes('|| true')) return '[]';
        if (!line.includes(hold)) return '';
        if (part === 'tc-ana') throw new Error('ana broke');
        return slow.then(() => `${T}\n${COUNTERS}\n${T + 4000}\n`);
      },
    } as unknown as Docker;
    const made = await startShaper(docker, ana, server);
    const holding = saying(made.hold('cut', 4000));
    // Enough turns for everything that does not wait for the slow side.
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    expect(await saying(made.begin('clean'))).toBe('the step cut has not ended');
    free();
    expect(await holding).toBe('ana broke');
    expect(await saying(made.begin('clean'))).toBe('nothing');
  });

  test('is not over when rules are still there after the clean-up', async () => {
    const docker = {
      start: async () => {},
      inspect: async () => '02:42:0a:e7:07:0a',
      exec: async (_: string, command: string[]) => {
        const line = command.at(-1)!;
        if (line.includes('|| true')) return LEFT;
        if (line.includes(hold)) throw new Error('the step broke');
        return '';
      },
    } as unknown as Docker;
    const made = await startShaper(docker, ana, server);
    expect(await saying(made.hold('cut', 4000))).toBe('the step broke');
    expect(await saying(made.begin('clean'))).toBe('the rules of the step cut are still on the network');
  });
});
