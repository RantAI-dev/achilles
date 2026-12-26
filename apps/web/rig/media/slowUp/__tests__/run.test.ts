import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { symbolAt } from '../../signal/melody.ts';
import { STAMP_PERIOD } from '../../signal/strip.ts';
import type { RigEvent, ServerRecipe } from '../../types.ts';
import { sideFolder, sideValues, writeReport, type Meta } from '../report.ts';
import { casesFrom, driveSides } from '../run.ts';
import type { CaseRun } from '../values.ts';
import { anaHeard } from './heard.ts';

const T = 1_700_000_000_000;
const server = (name: string) => ({ name, image: name, recipeSha256: name });
const meta: Meta = { browser: 'chrome', pairs: 1, cases: ['a'], servers: { reference: server('one'), candidate: server('two') } };
const recipes = { reference: { name: 'one' } as ServerRecipe, candidate: { name: 'two' } as ServerRecipe };
const up = { sentPackets: 500, sentBytes: 500_000, droppedPackets: 0, bypassedPackets: 0 };
/** A case a that counts, with what `clean` gives. */
const stored = (more: Partial<CaseRun> = {}): CaseRun => ({
  id: 'a', attempt: 1, load: 1, published: T - 5000, start: T, end: T + 60_000,
  slow: { kbit: 100, start: T, end: T + 60_000, up }, commands: [], throttled: {}, failed: [], void: [], ...more,
});

/**
 * The events of a case a in which every row is inside: ben and cleo see and hear each other all along.
 * `concealed` of ana's 48 000 samples were filled in, and her sound is there from `from` to `to`.
 */
function clean(concealed = 0, from = -2000, to = 61_000): RigEvent[] {
  const melodyAt = T - 4000;
  const events: RigEvent[] = anaHeard(T, from, to);
  for (const [who, number, other] of [['ben', 2, 'cleo'], ['cleo', 3, 'ben']] as const) {
    events.push({ k: 'melody-start', t: melodyAt, who, source: 'microphone', person: number, ctx: 0 });
    for (let t = melodyAt; t <= T + 62_000; t += 1000) events.push({ k: 'clock', t, who, ctx: (t - melodyAt) / 1000 });
    // Heard by the other one, 180 ms after it was played.
    const symbols = Array.from({ length: 6200 }, (_, i) => symbolAt(number, Math.floor((T - 1000 + i * 10 + 5 - 180 - melodyAt) / 60)));
    events.push({ k: 'tone', t: T - 1000, viewer: other, from: who, source: 'microphone', hop: 10, symbols });
    for (let i = 0; i < 900; i++) events.push({ k: 'painted', t: T + (i * 1000) / 15, who, source: 'camera', stamp: i });
    for (let t = T; t < T + 60_000; t += 100) {
      events.push({ k: 'picture', t, viewer: other, from: who, source: 'camera', stamp: t % STAMP_PERIOD, saw: number, width: 640, height: 360 });
    }
    for (const [t, total, filled] of [[T - 1000, 0, 0], [T + 59_000, 48_000, concealed]] as const) {
      events.push({
        k: 'stats', t, who, from: 'ana', source: 'microphone', dir: 'in',
        totalSamplesReceived: total, concealedSamples: filled, silentConcealedSamples: 0,
      });
    }
  }
  return events;
}

function session(work: (out: string) => void | Promise<void>, of: Meta = meta) {
  return async () => {
    const out = mkdtempSync(join(tmpdir(), 'mrig-slowup-test-'));
    try {
      writeFileSync(join(out, 'session.json'), JSON.stringify(of));
      await work(out);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  };
}

function side(out: string, role: 'reference' | 'candidate', run = stored(), events = clean(), failed: string | null = null, finished: boolean | 'absent' = true) {
  const folder = sideFolder(out, 1, role);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'cases.json'), JSON.stringify({ runs: [run], failed, ...(finished === 'absent' ? {} : { finished }) }));
  writeFileSync(join(folder, 'events.ndjson'), events.map((event) => `${JSON.stringify(event)}\n`).join(''));
}

const runsOf = (out: string) => readFileSync(join(out, 'report.md'), 'utf8').split('## Runs')[1]!;
const valuesIn = (out: string) => JSON.parse(readFileSync(join(out, 'values.json'), 'utf8'));
/** The sound of a minute is found again for every side. */
const LONG = 60_000;

test('the cases are some of the four, and no name that every object has', () => {
  expect(casesFrom('d,a')).toEqual(['a', 'd']);
  for (const no of ['constructor', 'toString', 'a,__proto__', 'e', '']) expect(() => casesFrom(no)).toThrow('--cases');
});

test('a side that failed ends the session before the next server is started', session(async (out) => {
  const driven = async (failsAt: number) => {
    const started: string[] = [];
    const said: string[] = [];
    await driveSides(out, { ...meta, pairs: 2 }, recipes, async (recipe) => {
      started.push(recipe.name);
      return started.length === failsAt ? 'the teardown broke' : null;
    }, (line) => said.push(line));
    return { started, last: said.at(-1)! };
  };
  expect((await driven(0)).started).toEqual(['one', 'two', 'two', 'one']);
  const stopped = await driven(3);
  expect(stopped.started).toEqual(['one', 'two', 'two']);
  expect(stopped.last).toContain('the teardown broke');
}, { ...meta, pairs: 2 }));

test('a side that failed keeps the report from passing, and hides nothing that is outside', session((out) => {
  side(out, 'reference');
  side(out, 'candidate');
  expect(writeReport(out)).toBe(0);
  side(out, 'candidate', stored(), clean(), 'the teardown broke');
  expect(writeReport(out)).toBe(2);
  expect(valuesIn(out).exit).toBe(2);
  side(out, 'candidate', stored(), clean(24_000), 'the teardown broke');
  expect(writeReport(out)).toBe(1);
}), LONG);

test('the void reasons of a stored run are worked out anew, and the report and the values agree', session((out) => {
  const nothing = 'slow up: nothing went through the limiter';
  const failed = 'mute camera: no answer';
  const run = stored({ failed: [failed], slow: { kbit: 100, start: T, end: T + 60_000, up: { ...up, sentPackets: 0 } } });
  side(out, 'reference');
  // Once stored with no reason at all, and once with one of the two already there.
  for (const before of [[], [nothing]]) {
    side(out, 'candidate', { ...run, void: before });
    expect(writeReport(out)).toBe(2);
    const [pair] = valuesIn(out).pairs;
    expect(pair.reference.a.own.filled).toBe(0);
    expect(pair.candidate.a.own.filled.missing).toContain(nothing);
    for (const reason of [nothing, failed]) expect(runsOf(out).split(`VOID ${reason}`)).toHaveLength(2);
  }
  // A reason that only the drive had is not dropped.
  side(out, 'candidate', stored({ void: ['the drive saw it'] }));
  expect(writeReport(out)).toBe(2);
  expect(valuesIn(out).pairs[0].candidate.a.own.filled.missing).toBe('void: the drive saw it');
  expect(runsOf(out)).toContain('VOID the drive saw it');
}), LONG);

test('a stored run that does not say when she was muted is judged from 20 s before the unmute', () => {
  const slow = { kbit: 400, start: T, end: T + 120_000, up };
  const reasons = (at: number) => {
    const heard: RigEvent = { k: 'tone', t: T + at, viewer: 'ben', from: 'ana', source: 'microphone', hop: 10, symbols: [3, 3, 3] };
    const run = stored({ id: 'c', end: T + 120_000, slow, commands: [T + 20_000] });
    return sideValues({ runs: [run], failed: null }, [heard]).side.runs[0]!.void;
  };
  const muted = 'ana was still heard while muted (unmute 1)';
  expect(reasons(10_000)).toContain(muted);
  expect(reasons(1000)).not.toContain(muted);
});

test('a case in which nobody ever heard her is void, and losing her once the line is slow is not', session((out) => {
  const silent = clean(0, -2000, 61_000).filter((e) => !(e.k === 'tone' && e.from === 'ana'));
  for (const role of ['reference', 'candidate'] as const) side(out, role, stored(), silent);
  expect(writeReport(out)).toBe(2);
  expect(runsOf(out)).toContain('VOID ben did not hear ana on pair1-reference before the line was slowed');
  expect(runsOf(out)).toContain('VOID cleo did not hear ana on pair1-candidate before the line was slowed');
  // Heard until the line is slow, and never again.
  side(out, 'reference');
  side(out, 'candidate', stored(), clean(0, -2000, 0));
  expect(writeReport(out)).toBe(1);
  expect(runsOf(out)).not.toContain('VOID');
  expect(valuesIn(out).pairs[0].candidate.a.own.gone).toBe(60_000);
}), LONG);

test('a side that did not finish has failed, and of one that does not say nothing can be told', session((out) => {
  side(out, 'reference');
  side(out, 'candidate', stored(), clean(), null, false);
  expect(writeReport(out)).toBe(2);
  expect(runsOf(out)).toContain('pair 1 candidate: did not finish');
  side(out, 'candidate', stored(), clean(), null, 'absent');
  expect(writeReport(out)).toBe(2);
  expect(runsOf(out)).toContain('pair 1 candidate: can not be told whether it finished');
  // Its rows are printed, and even one outside is no verdict.
  side(out, 'candidate', stored(), clean(24_000), null, 'absent');
  expect(writeReport(out)).toBe(2);
  expect(valuesIn(out).rows.find((row: { name: string }) => row.name === 'filled').verdict).toBe('outside');
}), LONG);
