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

const painted = (fromSec: number, toSec: number, who = 'ben', source: Source = 'camera'): PaintedEvent[] => {
  const rows: PaintedEvent[] = [];
  for (let s = fromSec; s <= toSec; s++) {
    rows.push({ k: 'painted', t: START + s * 1000, who, source, stamp: START + s * 1000 });
  }
  return rows;
};

/** Rows every second with advancing counters so the whole step is covered. */
const cover = (
  fromSec: number,
  toSec: number,
  height: number,
  fps = 15,
  startFrame = 100,
): StatsEvent[] => {
  const rows: StatsEvent[] = [];
  for (let s = fromSec; s <= toSec; s++) {
    const offset = s - fromSec;
    rows.push(stat(s, {
      frameHeight: height,
      framesDecoded: startFrame + offset * fps,
      packets: 200 + offset * 30,
      packetsLost: 0,
    }));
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

  test('reports no smaller picture and no pause when positive rows cover the step', () => {
    const events: RigEvent[] = [
      ...cover(-5, -1, 360, 15, 25),
      ...cover(0, 39, 360, 4, 100),
      ...painted(-5, 40),
    ];
    const [entry] = read(events);
    expect(entry?.kind).toBe('no-reaction');
    expect(formatReaction(entry!)).toBe('no smaller picture, no pause');
  });

  test('treats gaps over 3 s or missing heights as rows missing, unless a reaction was seen', () => {
    const startGap = [...cover(-2, -1, 360, 15, 50), ...cover(4, 39, 360, 15, 100), ...painted(-2, 40)];
    expect(formatReaction(read(startGap)[0]!)).toBe('rows missing');

    const middleGap = [...cover(-2, -1, 360, 15, 50), ...cover(0, 10, 360, 15, 100), ...cover(14, 39, 360, 15, 300), ...painted(-2, 40)];
    expect(formatReaction(read(middleGap)[0]!)).toBe('rows missing');

    const endGap = [...cover(-2, -1, 360, 15, 50), ...cover(0, 36, 360, 15, 100), ...painted(-2, 40)];
    expect(formatReaction(read(endGap)[0]!)).toBe('rows missing');

    const noHeights: RigEvent[] = [
      ...cover(-2, -1, 360, 15, 50),
      stat(1, { framesDecoded: 105, packets: 210, packetsLost: 0 }),
      stat(10, { frameHeight: 0, framesDecoded: 120, packets: 240, packetsLost: 0 }),
      stat(39, { framesDecoded: 150, packets: 300, packetsLost: 0 }),
      ...painted(-2, 40),
    ];
    expect(formatReaction(read(noHeights)[0]!)).toBe('rows missing');

    // Exact 3 s gaps at start, middle, and end still count as covered.
    const exact: RigEvent[] = [
      ...cover(-2, -1, 360, 15, 50),
      stat(3, { frameHeight: 360, framesDecoded: 115, packets: 230, packetsLost: 0 }),
      stat(6, { frameHeight: 360, framesDecoded: 130, packets: 260, packetsLost: 0 }),
      ...Array.from({ length: 10 }, (_, i) => stat(9 + i * 3, {
        frameHeight: 360, framesDecoded: 145 + i * 15, packets: 290 + i * 30, packetsLost: 0,
      })),
      stat(37, { frameHeight: 360, framesDecoded: 310, packets: 620, packetsLost: 0 }),
      ...painted(-2, 40),
    ];
    expect(read(exact)[0]!.kind).toBe('no-reaction');

    // A reaction really observed during a sparsely covered step is still reported.
    const sparseSmaller: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(1, { frameHeight: 180, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      ...painted(-1, 2),
    ];
    expect(read(sparseSmaller)[0]!.kind).toBe('smaller');
  });

  test('reports resubscribed without a verdict when framesDecoded falls', () => {
    const inside: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(5, { frameHeight: 360, framesDecoded: 160, packets: 320, packetsLost: 0 }),
      stat(8, { frameHeight: 180, framesDecoded: 5, packets: 10, packetsLost: 0 }),
      ...painted(-1, 10),
    ];
    expect(formatReaction(read(inside)[0]!)).toBe('resubscribed');

    const atStart: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 500, packets: 1000, packetsLost: 0 }),
      stat(1, { frameHeight: 180, framesDecoded: 2, packets: 5, packetsLost: 0 }),
      ...painted(-1, 2),
    ];
    expect(formatReaction(read(atStart)[0]!)).toBe('resubscribed');
  });

  test('compares with the last height before the step and any higher one seen in it', () => {
    // Before 180, during 360 then back to 180.
    const roseThenFell: RigEvent[] = [
      stat(-1, { frameHeight: 180, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 120, packets: 240, packetsLost: 0 }),
      stat(5, { frameHeight: 180, framesDecoded: 140, packets: 280, packetsLost: 0 }),
      ...painted(-1, 6),
    ];
    expect(formatReaction(read(roseThenFell)[0]!)).toBe('smaller after 5.0 s (360 to 180)');

    // Before 360, during 720 then back to 360.
    const peakedInStep: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 720, framesDecoded: 120, packets: 240, packetsLost: 0 }),
      stat(6, { frameHeight: 360, framesDecoded: 140, packets: 280, packetsLost: 0 }),
      ...painted(-1, 7),
    ];
    expect(formatReaction(read(peakedInStep)[0]!)).toBe('smaller after 6.0 s (720 to 360)');

    // Earlier higher row before the step does not override a lower last row.
    const lowLast: RigEvent[] = [
      stat(-5, { frameHeight: 360, framesDecoded: 50, packets: 100, packetsLost: 0 }),
      stat(-1, { frameHeight: 180, framesDecoded: 90, packets: 180, packetsLost: 0 }),
      ...cover(0, 39, 180),
      ...painted(-5, 40),
    ];
    expect(formatReaction(read(lowLast)[0]!)).toBe('already at lowest height (180)');

    // Earlier lower row before the step does not mask a higher last row.
    const lowFirst: RigEvent[] = [
      stat(-5, { frameHeight: 180, framesDecoded: 50, packets: 100, packetsLost: 0 }),
      stat(-1, { frameHeight: 360, framesDecoded: 90, packets: 180, packetsLost: 0 }),
      ...cover(0, 39, 360),
      ...painted(-5, 40),
    ];
    expect(read(lowFirst)[0]!.kind).toBe('no-reaction');

    const lowFirstThenLow: RigEvent[] = [
      stat(-5, { frameHeight: 180, framesDecoded: 50, packets: 100, packetsLost: 0 }),
      stat(-1, { frameHeight: 360, framesDecoded: 90, packets: 180, packetsLost: 0 }),
      ...cover(0, 39, 180),
      ...painted(-5, 40),
    ];
    expect(formatReaction(read(lowFirstThenLow)[0]!)).toBe('smaller after 0.0 s (360 to 180)');

    // A picture that fell in rate400 and stayed at 180 in rate600 is already at lowest height in rate600.
    const twoSteps = timelineOf(['rate400', 'rate600']);
    const twoMarks: StepMark[] = [
      { step: 'clean', start: START - 50_000, end: START },
      { step: 'rate400', start: START, end: END },
      { step: 'clean', start: END, end: END + 70_000 },
      { step: 'rate600', start: END + 70_000, end: END + 110_000 },
      { step: 'clean', start: END + 110_000, end: END + 180_000 },
    ];
    const stayLow: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 50, packets: 100, packetsLost: 0 }),
      ...cover(0, 39, 180, 15, 100),
      ...cover(40, 109, 180, 15, 700),
      ...cover(110, 149, 180, 15, 1800),
      ...painted(-1, 150),
    ];
    const both = read(stayLow, twoMarks, twoSteps);
    expect(both.map((e) => formatReaction(e))).toEqual([
      'smaller after 0.0 s (360 to 180)',
      'already at lowest height (180)',
    ]);
  });

  test('ignores zero frame heights, outgoing rows (even for same viewer), and non-camera sources', () => {
    const events: RigEvent[] = [
      stat(-2, { frameHeight: 360, framesDecoded: 50, packets: 100, packetsLost: 0 }),
      stat(-1, { frameHeight: 0, framesDecoded: 50, packets: 100, packetsLost: 0 }),
      stat(1, { frameHeight: 180, framesSent: 10 }, 'ben', 'ben', 'out'),
      stat(2, { frameHeight: 180, framesSent: 10 }, 'ana', 'ben', 'out', 'camera'),
      stat(1, { frameHeight: 180, framesDecoded: 10 }, 'ana', 'ben', 'in', 'screen_share'),
      ...cover(0, 39, 360, 15, 60),
      stat(2, { frameHeight: 0, framesDecoded: 90, packets: 260, packetsLost: 0 }),
      ...painted(-2, 40),
    ];
    const [entry] = read(events);
    expect(entry?.kind).toBe('no-reaction');
    expect(entry?.heightBefore).toBe(360);
    expect(entry?.lowestHeight).toBe(360);
  });

  test('ignores reactions before step start and at or after step end', () => {
    const beforeStart: RigEvent[] = [
      stat(-2, { frameHeight: 360, framesDecoded: 50, packets: 100, packetsLost: 0 }),
      stat(-1, { frameHeight: 180, framesDecoded: 65, packets: 130, packetsLost: 0 }),
      ...cover(0, 39, 360, 15, 80),
      ...painted(-2, 40),
    ];
    expect(read(beforeStart)[0]!.kind).toBe('no-reaction');

    const atOrAfterEnd: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 85, packets: 170, packetsLost: 0 }),
      ...cover(0, 39, 360, 15, 100),
      stat(40, { frameHeight: 180, framesDecoded: 700, packets: 1400, packetsLost: 0 }),
      stat(42, { frameHeight: 180, framesDecoded: 730, packets: 1460, packetsLost: 0 }),
      ...painted(-2, 43),
    ];
    expect(read(atOrAfterEnd)[0]!.kind).toBe('no-reaction');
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

  test('does not count flat frames as a pause without matching camera painting during the quiet interval', () => {
    const base = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      ...cover(0, 1, 360, 10, 100),
      stat(2, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      ...cover(4, 39, 360, 10, 120),
    ];
    expect(read(base)[0]!.kind).toBe('no-reaction');
    expect(read([...base, ...painted(-1, 40, 'cleo')])[0]!.kind).toBe('no-reaction');
    expect(read([...base, ...painted(-1, 40, 'ben', 'screen_share')])[0]!.kind).toBe('no-reaction');
    // Painted outside the quiet interval (2, 3] must not count as proof of a pause.
    expect(read([...base, ...painted(10, 15, 'ben', 'camera')])[0]!.kind).toBe('no-reaction');
  });

  test('does not count flat frames as a pause when packets keep arriving or dropping', () => {
    const congested: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 105, packets: 215, packetsLost: 40 }),
      stat(3, { frameHeight: 360, framesDecoded: 105, packets: 230, packetsLost: 95 }),
      ...cover(4, 39, 360, 10, 110),
      ...painted(-1, 40),
    ];
    expect(read(congested)[0]!.kind).toBe('no-reaction');

    const lossOnly: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 20 }),
      ...cover(4, 39, 360, 10, 115),
      ...painted(-1, 40),
    ];
    expect(read(lossOnly)[0]!.kind).toBe('no-reaction');

    const packetsOnly: RigEvent[] = [
      stat(-1, { frameHeight: 360, framesDecoded: 100, packets: 200, packetsLost: 0 }),
      stat(2, { frameHeight: 360, framesDecoded: 110, packets: 220, packetsLost: 0 }),
      stat(3, { frameHeight: 360, framesDecoded: 110, packets: 235, packetsLost: 0 }),
      ...cover(4, 39, 360, 10, 115),
      ...painted(-1, 40),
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
      ...cover(0, 39, 180, 15, 115),
      ...painted(-1, 40),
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

    expect(formatReaction(read([...cover(0, 39, 360)])[0]!)).toBe('no rows before step');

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
      'The candidate showed no smaller picture and no pause in any run of rate400, so its other numbers for that step mean little.',
    );
    expect(sectionOf(built.markdown)).toContain('what the sender painted');
    expect(sectionOf(built.markdown)).not.toContain('The reference showed no smaller picture');
    expect(rowsOfSection(built.markdown)).toEqual([
      '| P1 | reference | ana sees ben | rate400 | smaller after 4.2 s (720 to 180) |',
      '| P1 | candidate | ana sees ben | rate400 | no smaller picture, no pause |',
      '| P1 | candidate | ana sees cleo | rate400 | no smaller picture, no pause |',
      '| N1 | reference | ana sees ben | rate400 | paused after 3.1 s |',
      '| N1 | second reference | ana sees ben | rate400 | already at lowest height (180) |',
    ]);
    expect(built.markdown.includes('|  |')).toBe(false);
  });

  test('does not warn when any run of a side was missing, empty, resubscribed, or already lowest', () => {
    const mixed: PairRecord[] = [
      {
        slot: main, attempt: 1, before: load, after: load, voidBecause: [],
        sides: {
          a: side([entry({ kind: 'no-reaction' }), entry({ from: 'cleo', kind: 'no-rows' })]),
          b: side([entry({ kind: 'no-reaction' }), entry({ from: 'cleo', kind: 'already-lowest', heightBefore: 180 })]),
        },
      },
    ];
    expect(sectionOf(reportOf(meta(timeline), mixed).markdown)).not.toContain('showed no smaller picture');

    const [p1, p2] = schedule(2, 0);
    const missingEntries: PairRecord[] = [
      { slot: p1!, attempt: 1, before: load, after: load, voidBecause: [], sides: { a: side([]), b: side([entry({ kind: 'no-reaction' })]) } },
      { slot: p2!, attempt: 1, before: load, after: load, voidBecause: [], sides: { a: side([entry({ kind: 'no-reaction' })]), b: side(undefined) } },
    ];
    const section = sectionOf(reportOf(meta(timeline), missingEntries).markdown);
    expect(section).not.toContain('showed no smaller picture');

    const withResub: PairRecord[] = [
      { slot: main, attempt: 1, before: load, after: load, voidBecause: [], sides: { a: side([entry({ kind: 'resubscribed' })]), b: side([entry({ kind: 'rows-missing' })]) } },
    ];
    expect(sectionOf(reportOf(meta(timeline), withResub).markdown)).not.toContain('showed no smaller picture');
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
