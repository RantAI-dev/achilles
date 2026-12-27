import { describe, expect, test } from 'bun:test';
import type { StepName } from '../../types';
import { type HeardSound, unevenPauses } from '../pausedSound';
import { runSession } from '../session';
import { schedule } from '../schedule';
import { timelineOf } from '../timeline';
import { reportOf } from '../report';
import { machine, recipe, result, value } from './made';

const heard = (pausedMs: number, step: StepName = 'loss10', who = 'ana sees ben'): HeardSound => ({ label: step, step, who, pausedMs, sources: 'agrees' });
const sides = (a: HeardSound[], b: HeardSound[]) => ({
  a: { server: 'livekit', cores: '0-3', result: result([], { sound: a }) },
  b: { server: 'other', cores: '4-7', result: result([], { sound: b }) },
});
const reasons = (a: HeardSound[], b: HeardSound[]) => unevenPauses(sides(a, b)).map(({ side, reason }) => `${side}: ${reason}`);

describe('pauses of the sound device in a pair', () => {
  test('void it when its sides differ by more than half the limit of the step, in either direction', () => {
    // Sound gone may be 500 ms more on this step.
    expect(reasons([heard(0)], [heard(250)])).toEqual([]);
    expect(reasons([heard(1000)], [heard(1000)])).toEqual([]);
    expect(reasons([heard(10)], [heard(261)])).toEqual([
      'both: the sound devices paused unevenly: loss10, ana sees ben, 10 and 261 ms, 250 ms apart is allowed',
    ]);
    expect(reasons([heard(300)], [heard(0)])).toHaveLength(1);
  });

  test('are compared track by track, with one reason for the pair', () => {
    const [ben, cleo] = [(ms: number) => heard(ms), (ms: number) => heard(ms, 'loss10', 'ana sees cleo')];
    // The same sum on both sides.
    expect(reasons([ben(400), cleo(0)], [ben(0), cleo(900)])).toEqual([
      'both: the sound devices paused unevenly: loss10, ana sees cleo, 0 and 900 ms, 250 ms apart is allowed, and 1 more tracks',
    ]);
  });

  test('name the side that paused longer, summed over the uneven tracks', () => {
    const [ben, cleo] = [(ms: number) => heard(ms), (ms: number) => heard(ms, 'loss10', 'ana sees cleo')];
    const longer = (a: HeardSound[], b: HeardSound[]) => unevenPauses(sides(a, b)).map((why) => [why.side, why.kind, why.longer]);
    expect(longer([ben(0)], [ben(261)])).toEqual([['both', 'rig', 'b']]);
    expect(longer([ben(900), cleo(0)], [ben(0), cleo(400)])).toEqual([['both', 'rig', 'a']]);
    // The 200 ms on the other track are within what is allowed.
    expect(longer([ben(300), cleo(0)], [ben(0), cleo(200)])).toEqual([['both', 'rig', 'a']]);
    expect(longer([ben(400), cleo(0)], [ben(0), cleo(400)])).toEqual([['both', 'rig', undefined]]);
  });

  test('do not matter on a step whose sound is not judged, or that one side did not reach', () => {
    expect(reasons([heard(0, 'clean')], [heard(5000, 'clean')])).toEqual([]);
    expect(reasons([], [heard(5000)])).toEqual([]);
    expect(unevenPauses(null)).toEqual([]);
  });

  test('are printed by track and by server, and a pair they void says which side was longer', async () => {
    const timeline = timelineOf(['loss10']);
    const session = { reference: recipe('livekit'), candidate: recipe('other'), browser: 'chrome' as const, timeline, slots: schedule(2, 0), out: '/x' };
    const pairs = await runSession(
      session,
      async ({ recipe: { name }, out }) =>
        result([value('loss10', 'goneMs', 0)], { sound: [heard(name === 'other' ? (out.includes('main-1/') ? 900 : 120) : 40)] }),
      machine(),
      () => {},
    );
    // Only the first try of the first pair is uneven, so it is run again.
    expect(pairs.map(({ slot, voidBecause }) => [slot.no, voidBecause.map((v) => v.side)])).toEqual([[1, ['both']], [1, []], [2, []]]);
    const identity = { name: 'x', image: 'x', recipeSha256: 'x' } as never;
    const { markdown } = reportOf(
      { quick: true, browser: 'chrome', state: 'finished', timeline, dropped: [], planned: 2, servers: { reference: identity, candidate: identity } },
      pairs,
    );
    expect(markdown).toContain('| loss10 | ana sees ben | 40 / 120 | 40 / 120 |');
    expect(markdown).toContain('- livekit: 80 ms in 2 runs\n- other: 240 ms in 2 runs');
    expect(markdown).toContain('Pairs voided by a reference side: 0. By the candidate: 0. For uneven pauses: 1, longer on the reference\'s side: 0, on the candidate\'s: 1.');
    expect(markdown).toContain('| P1 | both | longer: candidate | the sound devices paused unevenly');
  });
});
