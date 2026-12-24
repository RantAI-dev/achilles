/** A whole session against a server that drops sound and numbers the packets anew. */
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audio, pictures, sender, step, T0, video } from '../../metrics/__tests__/run';
import type { RunResult as RigResult } from '../../run/result';
import { measure } from '../../run/measure';
import { symbolAt } from '../../signal/melody';
import type { RigEvent, StepMark } from '../../types';
import { compareServers } from '../compare';
import { resultOf } from '../connect';
import { parseOptions } from '../options';
import { timelineOf } from '../timeline';
import { machine, recipe } from './made';

const PERSON = 3;
const END = 8000;
const timeline = timelineOf(['loss10']);
const marks: StepMark[] = [step(0, 1000), { ...step(1000, 7000), step: 'loss10' }, step(7000, END)];

/** What reaches the ear for ten tones of the sender while the step runs: how long each one sounds. */
type Server = (tone: number) => { ms: number; silent?: boolean };
const whole: Server = () => ({ ms: 60 });
/** Two of ten are never sent. The browser has no hole in the numbers to see, runs short and plays slower. */
const renumbers: Server = (tone) => ({ ms: tone % 10 < 8 ? 75 : 0 });
/** Five of ten are replaced by silence, which arrives like any other sound. */
const silences: Server = (tone) => ({ ms: 60, silent: tone % 10 >= 5 });

function run(server: Server): RigResult {
  const symbols: number[] = [];
  // 180 ms on the way, and the melody began 2 s before T0.
  for (let slot = 30; symbols.length * 10 < END + 1000; slot++) {
    const at = symbols.length * 10;
    const { ms, silent = false } = at >= 1300 && at < 6700 ? server(slot) : whole(slot);
    for (let i = 0; i < ms; i += 10) symbols.push(silent ? -1 : symbolAt(PERSON, slot));
  }
  const events: RigEvent[] = [
    ...sender(-4000, END + 1000), ...pictures(-500, END),
    { k: 'tone', t: T0 - 20, ...audio, hop: 10, symbols },
    // The browser played all the time, on one receiver, and filled nothing in.
    ...Array.from({ length: END / 1000 + 3 }, (_, i): RigEvent => ({
      k: 'stats', t: T0 + (i - 1) * 1000, who: 'bob', from: 'ann', source: 'microphone', dir: 'in',
      packets: 40 * i, totalSamplesReceived: 48_000 * i, concealedSamples: 0, silentConcealedSamples: 0,
    })),
  ];
  const watched = measure(events, video, marks, 'small');
  return {
    out: '/x', recipe: 'x', browser: 'chrome', size: 'small', people: ['ann', 'bob'], shaped: 'bob',
    versions: { server: null, browser: null, client: null }, failed: null, validity: { valid: true, reasons: [] },
    steps: marks.map((mark, i) => ({ mark, load: 1, freeMemoryMb: 1, watched: [watched[i]!] })),
    loopback: null, cpu: {}, serverCpu: null,
  };
}

const reference = resultOf(run(whole), timeline);

async function reportFor(candidate: Server): Promise<string> {
  const out = mkdtempSync(join(tmpdir(), 'compare-test-'));
  const recipes = { reference: recipe('livekit'), candidate: recipe('other') };
  const identity = { name: 'x', image: 'x', recipeSha256: 'x' } as never;
  const results = { livekit: reference, other: candidate === whole ? reference : resultOf(run(candidate), timeline) };
  await compareServers({
    options: parseOptions(['--reference', 'a', '--candidate', 'b', '--steps', 'loss10']),
    recipes, identities: { reference: identity, candidate: identity }, out,
    run: async ({ recipe: { name } }) => results[name as keyof typeof results],
    machine: machine(),
  });
  const report = readFileSync(join(out, 'report.md'), 'utf8');
  rmSync(out, { recursive: true });
  return report;
}
const cellsOf = (report: string, metric: string) =>
  report.split('\n').find((line) => line.startsWith(`| loss10 | bob sees ann | ${metric}`))!.split(' | ').map((c) => c.replaceAll(/^\| | \|$/g, ''));

test('sound that a server drops unseen by the browser reads worse', async () => {
  for (const server of [renumbers, silences]) {
    const report = await reportFor(server);
    const row = cellsOf(report, 'sound gone, ms');
    // Nothing explains it away, and the browser's own silence about it is only a mark.
    expect([row[2], row[3], row.at(-1)]).toEqual(['sound gone, ms (sources disagree)', '0', 'worse']);
    expect(Number(row[4])).toBeGreaterThan(1000);
    expect(report).toContain('7 of 7 pairs run, 7 count');
    expect(report).toContain('Nothing was taken out.');
  }
});

test('the same session with a server that drops nothing is not worse and has no mark', async () => {
  const row = cellsOf(await reportFor(whole), 'sound gone, ms');
  expect([row[2], row[4], row.at(-1)]).toEqual(['sound gone, ms', '0', 'not worse']);
});

test('sound that only arrives stretched is heard, and shows in its own row without a verdict', async () => {
  const report = await reportFor((tone) => ({ ms: tone % 30 < 15 ? 80 : 40 }));
  expect(cellsOf(report, 'sound gone, ms').at(-1)).toBe('not worse');
  const row = cellsOf(report, 'stretched sound, ms');
  expect([row[3], row.at(-1)]).toEqual(['0', 'not judged']);
  expect(Number(row[4])).toBeGreaterThan(100);
  expect(row[5]).toBe(row[4]!);
});
