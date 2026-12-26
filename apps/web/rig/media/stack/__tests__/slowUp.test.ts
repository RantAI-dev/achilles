import { describe, expect, test } from 'bun:test';
import type { Docker } from '../docker.ts';
import { startShaper } from '../shaper.ts';
import { shapeCommands, upCommands, upFaults } from '../shape.ts';

const ana = { part: 'ana', ip: '10.231.7.11' };
const server = { part: 'server', ip: '10.231.7.10' };
const T = 1_700_000_000_000;
const COUNTERS = JSON.stringify([
  { handle: '30:', packets: 0, drops: 0, bytes: 0 },
  { handle: '40:', packets: 7, drops: 2, bytes: 900 },
]);

/** Keeps every command of every sidecar. `fails` says which of them docker does not do. */
function network(fails: (line: string) => boolean = () => false) {
  const ran: { part: string; line: string }[] = [];
  const docker = {
    start: async () => {},
    inspect: async () => '02:42:0a:e7:07:0a',
    exec: async (part: string, command: string[]) => {
      const line = command.at(-1)!;
      ran.push({ part, line });
      if (fails(line)) throw new Error('broke');
      if (line.includes('|| true')) return '[]';
      if (line.startsWith('tc -s')) return `${COUNTERS}\n${T + 60_000}\n`;
      return line.includes('date') ? `${T}\n` : '';
    },
  } as unknown as Docker;
  return { ran, shaper: startShaper(docker, ana, server) };
}

describe('a slow way up', () => {
  test('shapes only what the person sends to the server, and clears it afterwards', async () => {
    const { ran, shaper } = network();
    const made = await shaper;
    const before = ran.length;
    const mark = await (await made.slowUp(100))();
    const since = ran.slice(before);
    expect(since.map(({ part }) => part)).toEqual(['tc-ana', 'tc-ana']);
    expect(since[0]!.line).toContain('netem rate 100kbit limit 60 &&');
    expect(since[0]!.line).toContain(`match ip dst ${server.ip}/32 flowid 1:4`);
    expect(since[1]!.line).toContain('tc qdisc del dev eth0 root');
    expect(mark).toEqual({ kbit: 100, start: T, end: T + 60_000, up: { sentPackets: 7, sentBytes: 900, droppedPackets: 2, bypassedPackets: 0 } });
    expect((await (await made.begin('clean'))()).start).toBe(T + 60_000);
  });

  test('lets nothing else begin while it lasts', async () => {
    const made = await network().shaper;
    await made.slowUp(400);
    expect(await made.begin('cut').then(() => 'began', (error: Error) => error.message)).toBe('the step slow-up has not ended');
  });

  const saying = (work: Promise<unknown>) => work.then(() => 'nothing', (error: Error) => error.message);

  test('clears only the side of the person when setting or taking away the slow way up fails', async () => {
    for (const broken of ['netem', 'tc -s']) {
      const { ran, shaper } = network((line) => line.includes(broken));
      const made = await shaper;
      const before = ran.length;
      expect(await saying(made.slowUp(100).then((end) => end()))).toBe('broke');
      const since = ran.slice(before);
      expect(since.at(-1)!.line).toContain('|| true');
      expect(since.filter(({ part }) => part !== 'tc-ana')).toEqual([]);
    }
  });

  test('clears only the side of the person later too, when that failed as well', async () => {
    let stuck = true;
    const { ran, shaper } = network((line) => stuck && (line.includes('netem') || line.includes('|| true')));
    const made = await shaper;
    const before = ran.length;
    expect(await saying(made.slowUp(100))).toBe('broke');
    expect(await saying(made.begin('clean'))).toBe('the rules of the step slow-up are still on the network');
    stuck = false;
    expect(await saying(made.begin('clean'))).toBe('nothing');
    expect(ran.slice(before).map(({ part }) => part)).toEqual(['tc-ana', 'tc-ana', 'tc-ana', 'tc-ana']);
  });

  test('is void when nothing went through the limiter', () => {
    const up = { sentPackets: 5, sentBytes: 900, droppedPackets: 0, bypassedPackets: 0 };
    for (const none of [{ sentPackets: 0 }, { sentBytes: 0 }]) {
      const mark = { kbit: 100, start: T, end: T + 10_000, up: { ...up, ...none } };
      expect(upFaults(mark)).toEqual(['slow up: nothing went through the limiter']);
    }
  });

  test('is void when a count of the limiter is missing or no number', () => {
    const up = { sentPackets: 5, sentBytes: 900, droppedPackets: 0, bypassedPackets: 0 };
    for (const name of Object.keys(up)) {
      for (const value of [undefined, null, Number.NaN]) {
        const mark = { kbit: 100, start: T, end: T + 10_000, up: { ...up, [name]: value as number } };
        expect([name, value, upFaults(mark)]).toEqual([name, value, ['slow up: a count of the limiter is missing']]);
      }
    }
  });

  test('uses the queue of the rate steps, with no delay and no loss', () => {
    const peer = { ip: server.ip, mac: '02:42:0a:e7:07:0a' };
    expect(upCommands(400, peer)).toEqual(shapeCommands('rate400', peer));
    expect(upCommands(200, peer).flat().join(' ')).toContain('netem rate 200kbit limit 60 tc');
  });

  test('is void when packets went around the filter or more than the rate came through', () => {
    const up = { sentPackets: 1, sentBytes: 900, droppedPackets: 0, bypassedPackets: 0 };
    // 10 s at 100 kbit/s are 125 000 bytes, plus a tenth, plus one full queue of 60 packets.
    const allowed = 137_500 + 60 * 1514;
    const mark = (more: Partial<typeof up>) => ({ kbit: 100, start: T, end: T + 10_000, up: { ...up, ...more } });
    expect(upFaults(mark({ sentBytes: allowed }))).toEqual([]);
    expect(upFaults(mark({ sentBytes: allowed + 1 }))).toHaveLength(1);
    expect(upFaults(mark({ bypassedPackets: 1 }))).toEqual(['slow up: traffic went around the filter']);
  });
});
