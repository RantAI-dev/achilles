import { describe, expect, test } from 'bun:test';
import type { StepMark } from '../../types';
import { allocatorSteps, type AllocatorStep } from '../allocatorSteps';
import { identityOf } from '../identity';
import { type Meta, reportOf } from '../report';
import { schedule } from '../schedule';
import type { PairRecord } from '../session';
import { timelineOf } from '../timeline';
import { recipe, result, value } from './made';

const at = (time: string) => Date.parse(`2026-01-02T${time}Z`);
const line = (time: string, participant: string, from: string, to: string) =>
  `2026-01-02T${time}026054Z INFO\tstream allocator: state change\t{"participant": "${participant}", "from": "${from}", "to": "${to}"}`;

const timeline = timelineOf(['jitter']);
/** The `jitter` step runs from 03:01:00 to 03:01:25, with clean steps around it. */
const marks: StepMark[] = [
  { step: 'clean', start: at('03:00:00.000'), end: at('03:01:00.000') },
  { step: 'jitter', start: at('03:01:00.000'), end: at('03:01:25.000') },
  { step: 'clean', start: at('03:01:25.000'), end: at('03:01:40.000') },
];
const read = (...lines: string[]) => allocatorSteps(lines.join('\n'), 'ana', marks, timeline);
const step = (began: string, deficientMs: number, stayed = false): AllocatorStep => ({ label: 'jitter', began, deficientMs, stayed });

describe('the allocator of one run during jitter', () => {
  test('counts the time of the shaped person inside the step only', () => {
    expect(
      read(
        line('03:00:10.000', 'ana', 'STABLE', 'DEFICIENT'),
        line('03:00:20.000', 'ana', 'DEFICIENT', 'STABLE'),
        line('03:01:02.000', 'ana', 'STABLE', 'DEFICIENT'),
        line('03:01:03.000', 'ben', 'STABLE', 'DEFICIENT'),
        line('03:01:04.500', 'ana', 'DEFICIENT', 'STABLE'),
      ),
    ).toEqual([step('STABLE', 2500)]);
  });

  test('takes a log with lines about others only for silent, unless it is that of a LiveKit', () => {
    const other = line('03:01:03.000', 'ben', 'STABLE', 'DEFICIENT');
    expect(read(other)).toEqual([]);
    expect(read('2026-01-02T03:00:00.000Z INFO\tstarting LiveKit server', other)).toEqual([step('STABLE', 0)]);
  });

  test('knows a step that began in DEFICIENT', () => {
    expect(
      read(line('03:00:50.000', 'ana', 'STABLE', 'DEFICIENT'), line('03:01:05.000', 'ana', 'DEFICIENT', 'STABLE')),
    ).toEqual([step('DEFICIENT', 5000)]);
  });

  test('counts to the end of the step when the state stayed', () => {
    expect(
      read(line('03:01:10.000', 'ana', 'STABLE', 'DEFICIENT'), line('03:01:30.000', 'ana', 'DEFICIENT', 'STABLE')),
    ).toEqual([step('STABLE', 15_000, true)]);
  });

  test('knows that nothing changed when LiveKit wrote no line', () => {
    expect(read('2026-01-02T03:00:00.000Z INFO\tstarting LiveKit server')).toEqual([step('STABLE', 0)]);
  });

  test('says nothing, and no zero, without a line in the log, without a log, or for a step not reached', () => {
    expect(read('2026-01-02T03:00:00.000Z listening on 7880')).toEqual([]);
    expect(allocatorSteps(null, 'ana', marks, timeline)).toEqual([]);
    const lines = line('03:00:10.000', 'ana', 'STABLE', 'DEFICIENT');
    expect(allocatorSteps(lines, 'ana', marks.slice(0, 1), timeline)).toEqual([]);
  });
});

describe('the allocator in the report', () => {
  const meta = (steps: Meta['timeline']): Meta => {
    const identity = identityOf(recipe('livekit'), () => 'sha256:image');
    return {
      quick: false, browser: 'chrome', state: 'finished', timeline: steps, dropped: [], planned: 2,
      servers: { reference: identity, candidate: identity }, serverCores: 1,
    };
  };
  const side = (allocator?: AllocatorStep[]) => ({
    server: 'livekit',
    cores: '0-3',
    result: result([value('jitter', 'frozenMs', 1000)], { allocator }),
  });
  const load = { load: 1, freeMemoryMb: 1 };
  const [main, noise] = schedule(1, 1).sort((a, b) => a.kind.localeCompare(b.kind)) as [PairRecord['slot'], PairRecord['slot']];
  const pairs: PairRecord[] = [
    {
      slot: main, attempt: 1, before: load, after: load,
      voidBecause: [{ side: 'b', kind: 'load', reason: 'ana: stalled 300 ms' }],
      sides: { a: side([step('STABLE', 9999)]), b: side() },
    },
    {
      slot: main, attempt: 2, before: load, after: load, voidBecause: [],
      sides: { a: side([step('DEFICIENT', 5400, true)]), b: side([]) },
    },
    { slot: noise, attempt: 1, before: load, after: load, voidBecause: [], sides: { a: side([step('STABLE', 0)]), b: side() } },
  ];
  const section = (report: string) =>
    report.split('## Allocator during jitter\n')[1]!.split('\n## ')[0]!.split('\n').filter((l) => l.startsWith('|')).slice(2);

  test('has a line for each run of the pairs that count, with empty fields where nothing is known', () => {
    expect(section(reportOf(meta(timeline), pairs).markdown)).toEqual([
      '| P1 | reference | DEFICIENT | 5.4+ |',
      '| P1 | candidate |  |  |',
      '| N1 | reference | STABLE | 0.0 |',
      '| N1 | second reference |  |  |',
    ]);
  });

  test('changes no row and no count, and is left out without a jitter step', () => {
    const without = pairs.map((pair) => ({ ...pair, sides: { a: side(), b: side() } }));
    const rest = (markdown: string) => markdown.split('\n').filter((l) => !/^\| [PN]1 \| [a-z ]+ \| (STABLE|DEFICIENT|) \|/.test(l));
    expect(rest(reportOf(meta(timeline), pairs).markdown)).toEqual(rest(reportOf(meta(timeline), without).markdown));
    // The made-up values name the `jitter` part, which this timeline does not have.
    const empty = { ...side(), result: result() };
    const other = pairs.map((pair) => ({ ...pair, sides: { a: empty, b: empty } }));
    expect(reportOf(meta(timelineOf(['loss10'])), other).markdown.includes('## Allocator')).toBe(false);
  });
});
