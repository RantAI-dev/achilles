import { describe, expect, test } from 'bun:test';
import { basename, dirname } from 'node:path';
import type { RunOne } from '../oneRun';
import { schedule } from '../schedule';
import { type PairRecord, runSession, type Session } from '../session';
import { timelineOf } from '../timeline';
import { machine, recipe, result } from './made';

const session = (pairs: number, noisePairs: number): Session => ({
  reference: recipe('livekit'),
  candidate: recipe('other'),
  browser: 'chrome',
  timeline: timelineOf(['rate400']),
  slots: schedule(pairs, noisePairs),
  serverCores: 1,
  out: '/nowhere',
});

/** `pair/side` of the folder a run was given, for example `main-1/a`. */
const at = (out: string) => `${basename(dirname(out))}/${basename(out)}`;
const run = (s: Session, one: RunOne, m = machine(), saved: number[] = []) =>
  runSession(s, one, m, (pairs) => saved.push(pairs.length));
const names = (pairs: PairRecord[]) => pairs.map((p) => `${p.slot.kind}-${p.slot.no}/${p.attempt}`);

describe('a pair', () => {
  test('starts both stacks in the order of the slot and lets them step together', async () => {
    const log: string[] = [];
    await run(session(2, 0), async ({ out, ready }) => {
      // Side b needs longer to join.
      if (basename(out) === 'b') for (let i = 0; i < 20; i++) await null;
      log.push(`joined ${at(out)}`);
      await ready();
      log.push(`step ${at(out)}`);
      return result();
    });
    expect(log.slice(0, 4)).toEqual(['joined main-1/a', 'joined main-1/b', 'step main-1/a', 'step main-1/b']);
    const starts: string[] = [];
    await run(session(2, 0), async ({ out }) => {
      starts.push(at(out));
      return result();
    });
    expect(starts).toEqual(['main-1/a', 'main-1/b', 'main-2/b', 'main-2/a']);
  });

  test('does not wait for a side that is gone, and keeps its error', async () => {
    const [pair] = await run(session(1, 0), async ({ out, ready }) => {
      if (basename(out) === 'b') throw new Error('no such image');
      await ready();
      return result();
    });
    expect(pair!.voidBecause).toEqual([{ side: 'b', kind: 'rig', reason: 'no such image' }]);
    expect(pair!.sides.a.result?.valid).toBe(true);
  });

  test('gives both servers the same number of cores for themselves', async () => {
    const given: string[] = [];
    await run({ ...session(1, 0), serverCores: 2 }, async ({ cores, serverCores }) => {
      given.push(`${serverCores} of ${cores}`);
      return result();
    });
    expect(given).toEqual(['2 of 0-3', '2 of 4-7']);
  });

  test('gives each server its side, and the reference both sides of a noise pair', async () => {
    const pairs = await run(session(1, 1), async () => result());
    expect(pairs.map((p) => `${p.sides.a.server} ${p.sides.b.server}`)).toEqual(['livekit other', 'livekit livekit']);
  });
});

describe('a void pair', () => {
  const bad = (slot: string): RunOne => async ({ out }) =>
    at(out) === `${slot}/b` || at(out).startsWith(`${slot}-again`)
      ? result([], { valid: false, reasons: [{ kind: 'load', text: 'ana: stalled 300 ms' }] })
      : result();

  test('is run again on the same cores', async () => {
    const pairs = await run(session(2, 0), bad('main-1'));
    expect(names(pairs)).toEqual(['main-1/1', 'main-1/2', 'main-1/3', 'main-2/1']);
    expect(pairs[2]!.sides.a.cores).toBe(pairs[0]!.sides.a.cores);
    expect(pairs[0]!.voidBecause).toEqual([{ side: 'b', kind: 'load', reason: 'ana: stalled 300 ms' }]);
  });

  test('is run again at most twice in a session', async () => {
    const pairs = await run(session(3, 0), async () => result([], { valid: false, reasons: [{ kind: 'load', text: 'x' }, { kind: 'load', text: 'y' }] }));
    expect(names(pairs)).toEqual(['main-1/1', 'main-1/2', 'main-1/3', 'main-2/1', 'main-3/1']);
  });
});

test('a session that is told to stop keeps the finished pairs and starts no other', async () => {
  const m = machine();
  const saved: number[] = [];
  let calls = 0;
  const pairs = await run(
    session(4, 0),
    async () => {
      // The third run of a stack is the first of the second pair.
      if (++calls === 3) m.stop();
      return result();
    },
    m,
    saved,
  );
  expect(names(pairs)).toEqual(['main-1/1']);
  expect(saved).toEqual([1]);
  expect(calls).toBe(4);
});
