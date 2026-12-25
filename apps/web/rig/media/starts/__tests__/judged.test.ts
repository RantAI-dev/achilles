import { describe, expect, test } from 'bun:test';
import type { RigEvent, TcCounters } from '../../types';
import { joinCongestion, judged } from '../judged';
import type { Driven, Start } from '../records';
import { spread, table } from '../table';
import { screen, start, T0 } from './made';

const painted = (who: string, source: 'camera' | 'screen_share', from: number, to: number): RigEvent[] => {
  const events: RigEvent[] = [];
  for (let at = from; at < to; at += 66) events.push({ k: 'painted', t: T0 + at, who, source, stamp: T0 + at });
  return events;
};
const counters: TcCounters = { sentPackets: 1000, sentBytes: 5_000_000, droppedPackets: 10, bypassedPackets: 0 };
const driven = (starts: Start[], up = counters): Driven => ({
  what: 'share', shape: 'jitter40', wanted: 10, starts,
  mark: { step: 'jitter40', start: T0 - 10_000, end: T0 + 60_000, shaped: { up, down: counters } },
});
const events = [...painted('ben', 'screen_share', 50, 20_800), screen(800, 960, 0.1)];
const session = (log: string, from = driven([start(0, 20_800)])) => ({
  ...judged(from, events, log),
  out: '/somewhere', recipe: 'made-up', browser: 'chrome' as const,
  versions: { server: '1', viewer: null, senders: null, client: null }, failed: null,
});

describe('one start is voided alone', () => {
  const starts = [start(0, 20_800), start(30_000, 50_800, { no: 2 })];
  const late = painted('ben', 'screen_share', 30_900, 50_800);

  test('when the sender was slow to paint, and the other one still counts', () => {
    const [first, second] = judged(driven(starts), [...events, ...late], '').starts;
    expect(first!.void).toEqual([]);
    expect(second!.void.join()).toContain('began to paint 900 ms after the command');
    expect([first!.voidForLoad, second!.voidForLoad]).toEqual([false, true]);
  });

  test('when a browser was throttled or a page stalled during it', () => {
    const throttled = judged(driven([start(0, 20_800, { throttled: { ana: 0.2 } })]), events, '').starts[0]!;
    expect(throttled.void.join()).toContain('ana: throttled');
    expect(throttled.voidForLoad).toBe(true);
    const stall: RigEvent = { k: 'stall', t: T0 + 3000, who: 'ana', ms: 900 };
    expect(judged(driven([start(0, 20_800)]), [...events, stall], '').starts[0]!.void.join()).toContain('ana: stalled 900 ms');
  });

  test('and for a join the two cameras are what has to be painted', () => {
    const cameras = [...painted('ben', 'camera', 0, 20_000), ...painted('cleo', 'camera', 0, 8000)];
    const only = judged({ ...driven([start(0, 20_000)]), what: 'join' }, cameras, '').starts[0]!;
    expect(only.void.join()).toContain('cleo camera: painted');
    expect(only.void.join()).not.toContain('ben camera');
  });

  test('all of them when packets went around the shaping', () => {
    const around = judged(driven(starts, { ...counters, bypassedPackets: 3 }), [...events, ...late], '');
    expect(around.starts.map((one) => one.void.join().includes('went around the filter'))).toEqual([true, true]);
    // The second was also slow to paint. The shaping alone is not load.
    expect(around.starts.map((one) => one.voidForLoad)).toEqual([false, true]);
  });
});

describe('the table', () => {
  test('says never sharp as a time over 20 s, and not logged for a log without the lines', () => {
    const text = table(session('listening'));
    expect(text).toContain('> 20 s');
    expect(text).toContain('first sharp    median never, worst never; never sharp 1');
    expect(text).toContain('Allocator: not logged, not even on the squeezed link at the end\n');
    expect(text).toContain('Starts: 1 of 10 driven, 0 void, 1 counted');
    expect(table(session('starting LiveKit server'))).toContain('LiveKit writes one when the state changes');
  });

  test('says not logged when the only line is about another person', () => {
    const line = `${new Date(T0 + 5000).toISOString()} stream allocator: state change {"participant": "ben", "from": "STABLE", "to": "DEFICIENT"}`;
    const text = table(session(line));
    expect(text).toMatch(/not logged +not logged/);
    expect(text).toContain('Allocator: not logged, not even');
  });

  test('does not call the log silent when no start counts', () => {
    const none = session('');
    const text = table({ ...none, starts: none.starts.map((one) => ({ ...one, void: ['ben: stalled 300 ms'] })) });
    expect(text).toContain('Allocator: no start counts');
    expect(text).not.toContain('not logged, not even');
  });

  test('counts a start that began congested apart', () => {
    const line = `2026-12-24T00:00:00.000Z stream allocator: state change {"participant": "ana", "from": "STABLE", "to": "DEFICIENT"}`;
    const before = { ...session(line.replace('2026-12-24T00:00:00.000Z', new Date(T0 - 5000).toISOString())) };
    expect(table(before)).toContain('Begun in DEFICIENT (1):');
    expect(table(before)).toContain('of 0 starts that did not begin DEFICIENT');
  });

  test('takes never for the worst of all values', () => {
    expect(spread([100, null, 300], String)).toBe('median 300, worst never');
    expect(spread([null, null, 300], String)).toBe('median never, worst never');
    expect(spread([], String)).toBe('-');
  });
});

describe('the medians of a session that lost starts to load', () => {
  const starts = (driving: number, slow: number) =>
    Array.from({ length: driving }, (_, i) => start(0, 20_800, { no: i + 1, throttled: i < slow ? { ana: 0.2 } : {} }));
  const text = (driving: number, slow: number) => table(session('', driven(starts(driving, slow))));
  const warning = 'The medians are not to be used: ';

  test('are not to be used from more than 2 of 7 of the driven starts on', () => {
    expect(text(7, 2)).toContain('Void for load: 2 of 7 driven');
    expect(text(7, 2)).not.toContain(warning);
    expect(text(7, 3)).toContain(`Starts: 7 of 10 driven, 3 void, 4 counted\nVoid for load: 3 of 7 driven\n${warning}`);
    // Of the starts driven, not of those wanted.
    expect(text(3, 1)).toContain(warning);
  });

  test('are not put in doubt by starts void for the shaping', () => {
    const around = table(session('', driven(starts(7, 0), { ...counters, bypassedPackets: 3 })));
    expect(around).toContain('7 void, 0 counted\nVoid for load: 0 of 7 driven');
    expect(around).not.toContain(warning);
  });
});

describe("the reference's own view of a join", () => {
  const stay = start(30_000, 50_000);
  const change = (at: number, from: string, to: string) => ({ t: T0 + at, participant: 'ana', from, to });
  const before = change(10_000, 'STABLE', 'DEFICIENT');

  test('does not begin in the state the stay before ended in', () => {
    const during = [change(35_000, 'STABLE', 'DEFICIENT'), change(39_000, 'DEFICIENT', 'STABLE')];
    expect(joinCongestion([before, ...during], stay, true)).toEqual({ began: 'STABLE', turnedAfterMs: 5000, deficientMs: 4000, stayed: false });
    expect(joinCongestion([before], stay, true)?.deficientMs).toBe(0);
    expect(joinCongestion([before], stay, false) === null).toBe(true);
  });
});
