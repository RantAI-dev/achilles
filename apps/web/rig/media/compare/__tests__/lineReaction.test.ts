import { describe, expect, test } from 'bun:test';
import type { PaintedEvent, RigEvent, Source, StatsEvent, StepMark } from '../../types';
import { exitCode } from '../exitCode';
import { identityOf } from '../identity';
import { formatReaction, lineReactions, type LineReaction } from '../lineReaction';
import { type Meta, reportOf } from '../report';
import { schedule } from '../schedule';
import type { PairRecord } from '../session';
import { timelineOf } from '../timeline';
import { recipe, result, value } from './made';

const START = Date.parse('2026-01-02T03:01:00.000Z');
const END = START + 40_000;
const timeline = timelineOf(['rate400']);
const marks: StepMark[] = [
  { step: 'clean', start: START - 50_000, end: START },
  { step: 'rate400', start: START, end: END },
  { step: 'clean', start: END, end: END + 70_000 },
];

const stat = (
  sec: number,
  fields: Partial<StatsEvent>,
  who = 'ana',
  from = 'ben',
  dir: 'in' | 'out' = 'in',
  source: Source = 'camera',
): StatsEvent => ({
  k: 'stats',
  t: START + sec * 1000,
  who,
  from,
  source,
  dir,
  ...fields,
});

const painted = (fromSec: number, toSec: number, who = 'ben'): PaintedEvent[] => {
  const rows: PaintedEvent[] = [];
  for (let s = fromSec; s <= toSec; s++) {
    rows.push({ k: 'painted', t: START + s * 1000, who, source: 'camera', stamp: START + s * 1000 });
  }
  return rows;
};

const read = (events: readonly RigEvent[], stepMarks = marks, parts = timeline) =>
  lineReactions(events, 'ana', ['ben'], stepMarks, parts);

describe('observing whether the server reacted on a rate step', () => {
  test('reports smaller height with time to the first drop and lowest height reached', () => {
    const events: RigEvent[] = [
      stat(-1, { frameHeight: 720, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(1, { frameHeight: 720, framesDecoded: 115, packets: 230, packetsLost: 0 }),
      stat(4.2, { frameHeight: 360, framesDecoded: 120, packets: 245, packetsLost: 5 }),
      stat(9.0, { frameHeight: 180, framesDecoded: 130, packets: 260, packetsLost: 6 }),
      ...painted(-2, 10),
    ];
    const [entry] = read(events);
    expect(entry).toEqual({
      label: 'rate400', viewer: 'ana', from: 'ben', kind: 'smaller', afterMs: 4200, heightBefore: 720, lowestHeight: 180,
    });
    expect(formatReaction(entry!)).toBe('smaller after 4.2 s (720 to 180)');
  });

  test('ignores zero frame heights, outgoing sender rows, and non-camera sources', () => {
    const events: RigEvent[] = [
      stat(-2, { frameHeight: 360, framesDecoded: 50 }),
      stat(-1, { frameHeight: 0, framesDecoded: 50 }),
      stat(1, { frameHeight: 180, framesSent: 10 }, 'ben', 'ben', 'out'),
      stat(1, { frameHeight: 180, framesDecoded: 10 }, 'ana', 'ben', 'in', 'screen_share'),
      stat(2, { frameHeight: 0, framesDecoded: 55 }),
      stat(3, { frameHeight: 360, framesDecoded: 70 }),
      ...painted(-2, 5),
    ];
    const [entry] = read(events);
    expect(entry).toEqual({
      label: 'rate400', viewer: 'ana', from: 'ben', kind: 'no-reaction', heightBefore: 360, lowestHeight: 360,
    });
    expect(formatReaction(entry!)).toBe('no reaction');
  });

  test('reports a pause when decoded frames, packets, and loss stop while the sender paints', () => {
    const events: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2.1, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3.1, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(5.0, { frameHeight: 180, framesDecoded: 112, packets: 224, packetsLost: 0 }),
      ...painted(-1, 6),
    ];
    const [entry] = read(events);
    expect(entry).toEqual({
      label: 'rate400', viewer: 'ana', from: 'ben', kind: 'paused', afterMs: 3100, heightBefore: 360, lowestHeight: 180,
    });
    expect(formatReaction(entry!)).toBe('paused after 3.1 s');
  });

  test('does not count flat frames as a pause when packets keep arriving or dropping, or when the sender stopped painting', () => {
    const congested: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 105, packets: 215, packetsLost: 40 }),
      stat(3, { frameHeight: 360, framesDecoded: 105, packets: 230, packetsLost: 95 }),
      ...painted(-1, 4),
    ];
    expect(read(congested)[0]!.kind).toBe('no-reaction');

    const senderQuiet: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
    ];
    expect(read(senderQuiet)[0]!.kind).toBe('no-reaction');

    const lossOnly: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 20 }),
      ...painted(-1, 4),
    ];
    expect(read(lossOnly)[0]!.kind).toBe('no-reaction');

    const packetsOnly: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 360, framesDecoded: 110, packets: 235, packetsLost: 0 }),
      ...painted(-1, 4),
    ];
    expect(read(packetsOnly)[0]!.kind).toBe('no-reaction');
  });

  test('picks smaller when it arrives before or at the same time as a pause', () => {
    const tie: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 180, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      ...painted(-1, 4),
    ];
    expect(read(tie)[0]!.kind).toBe('smaller');
  });

  test('marks already-lowest, no-rows, missing-before-step, and step-not-reached distinctly', () => {
    const lowest: RigEvent[] = [
      stat(-1, { frameHeight: 180, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 180, framesDecoded: 115, packets: 230, packetsLost: 0 }),
      ...painted(-1, 3),
    ];
    expect(formatReaction(read(lowest)[0]!)).toBe('already at lowest height (180)');

    const lowestPaused: RigEvent[] = [
      stat(-1, { frameHeight: 180, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 180, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 180, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      ...painted(-1, 4),
    ];
    expect(formatReaction(read(lowestPaused)[0]!)).toBe('paused after 3.0 s');

    expect(formatReaction(read([])[0]!)).toBe('no rows');

    const noBefore: RigEvent[] = [
      stat(2, { frameHeight: 360, framesDecoded: 115, packets: 230, packetsLost: 0 }),
    ];
    expect(formatReaction(read(noBefore)[0]!)).toBe('no rows before step');

    expect(formatReaction(read(lowest, marks.slice(0, 1))[0]!)).toBe('step not reached');
  });

  test('checks every rate step in order and marks an unreached second step', () => {
    const both = timelineOf(['rate400', 'rate600']);
    const events: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(3, { frameHeight: 180, framesDecoded: 110, packets: 220, packetsLost: 0 }),
    ];
    const entries = read(events, marks.slice(0, 2), both);
    expect(entries.map((e) => [e.label, e.kind])).toEqual([
      ['rate400', 'smaller'],
      ['rate600', 'step-not-reached'],
    ]);
  });
});

describe('the line reaction section in the report', () => {
  const identity = identityOf(recipe('livekit'), () => 'sha256:image');
  const meta = (steps: Meta['timeline']): Meta => ({
    quick: false, browser: 'chrome', state: 'finished', timeline: steps, dropped: [], planned: 2,
    servers: { reference: identity, candidate: identity }, serverCores: 1,
  });
  const load = { load: 1, freeMemoryMb: 1 };
  const entry = (more: Partial<LineReaction>): LineReaction => ({
    label: 'rate400', viewer: 'ana', from: 'ben', kind: 'no-reaction', ...more,
  });
  const side = (reaction?: LineReaction[]) => ({
    server: 'livekit',
    cores: '0-3',
    result: result([value('rate400', 'frozenMs', 1000)], { reaction }),
  });
  const [main, noise] = schedule(1, 1).sort((a, b) => a.kind.localeCompare(b.kind)) as [PairRecord['slot'], PairRecord['slot']];
  const pairs: PairRecord[] = [
    {
      slot: main, attempt: 1, before: load, after: load,
      voidBecause: [{ side: 'b', kind: 'load', reason: 'ana: stalled 300 ms' }],
      sides: { a: side([entry({ kind: 'no-reaction' })]), b: side([entry({ kind: 'smaller', afterMs: 1000, heightBefore: 360, lowestHeight: 180 })]) },
    },
    {
      slot: main, attempt: 2, before: load, after: load, voidBecause: [],
      sides: {
        a: side([entry({ kind: 'smaller', afterMs: 4200, heightBefore: 720, lowestHeight: 180 })]),
        b: side([entry({ kind: 'no-reaction' }), entry({ from: 'cleo', kind: 'no-reaction' })]),
      },
    },
    {
      slot: noise, attempt: 1, before: load, after: load, voidBecause: [],
      sides: {
        a: side([entry({ kind: 'paused', afterMs: 3100 })]),
        b: side([entry({ kind: 'already-lowest', heightBefore: 180 })]),
      },
    },
  ];
  const sectionOf = (report: string) => report.split('## Did the server react to the slow line\n')[1]!.split('\n## ')[0]!;
  const rowsOfSection = (report: string) => sectionOf(report).split('\n').filter((l) => l.startsWith('|')).slice(2);

  test('sits before the result table, excludes void pairs, and warns when a side never reacted', () => {
    const built = reportOf(meta(timeline), pairs);
    expect(built.markdown.indexOf('## Did the server react to the slow line')).toBeLessThan(built.markdown.indexOf('## Result'));
    expect(sectionOf(built.markdown)).toContain(
      'The candidate showed no reaction in any run of rate400, so its other numbers for that step mean little.',
    );
    expect(sectionOf(built.markdown)).not.toContain('The reference showed no reaction');
    expect(rowsOfSection(built.markdown)).toEqual([
      '| P1 | reference | ana sees ben | rate400 | smaller after 4.2 s (720 to 180) |',
      '| P1 | candidate | ana sees ben | rate400 | no reaction |',
      '| P1 | candidate | ana sees cleo | rate400 | no reaction |',
      '| N1 | reference | ana sees ben | rate400 | paused after 3.1 s |',
      '| N1 | second reference | ana sees ben | rate400 | already at lowest height (180) |',
    ]);
    expect(built.markdown.includes('|  |')).toBe(false);
  });

  test('does not warn when any run of a side was missing or already lowest', () => {
    const mixed: PairRecord[] = [
      {
        slot: main, attempt: 1, before: load, after: load, voidBecause: [],
        sides: {
          a: side([entry({ kind: 'no-reaction' }), entry({ from: 'cleo', kind: 'no-rows' })]),
          b: side([entry({ kind: 'no-reaction' }), entry({ from: 'cleo', kind: 'already-lowest', heightBefore: 180 })]),
        },
      },
    ];
    expect(sectionOf(reportOf(meta(timeline), mixed).markdown)).not.toContain('showed no reaction in any run');
  });

  test('changes no outcome, count, or exit code, and is omitted without a rate step', () => {
    const m = meta(timeline);
    const without = pairs.map((pair) => ({ ...pair, sides: { a: side(), b: side() } }));
    const strip = (md: string) =>
      `${md.split('## Did the server react to the slow line\n')[0]}${md.split('## Result')[1]}`;
    expect(strip(reportOf(m, pairs).markdown)).toBe(strip(reportOf(m, without).markdown));
    expect(exitCode(m, pairs, false)).toBe(exitCode(m, without, false));
    expect(reportOf(meta(timelineOf(['loss10'])), [{ ...pairs[1]!, sides: { a: { ...side(), result: result() }, b: { ...side(), result: result() } } }]).markdown)
      .not.toContain('## Did the server react to the slow line');
  });

  test('produces the exact same markdown when values.json is read back', () => {
    const first = reportOf(meta(timeline), pairs);
    const saved = JSON.parse(first.values) as { meta: Meta; pairs: PairRecord[] };
    expect(reportOf(saved.meta, saved.pairs).markdown).toBe(first.markdown);
  });
});
