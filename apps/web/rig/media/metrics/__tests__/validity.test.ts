import { describe, expect, test } from 'bun:test';
import type { RigEvent, StepMark, TcCounters } from '../../types';
import { BURST_BYTES } from '../../stack/shape';
import { uncheckedLoss, validity, type ValidityInput } from '../validity';
import { step, T0 } from './run';

const counters = (sent: number, dropped: number, bypassed = 0): TcCounters => ({
  sentPackets: sent,
  sentBytes: sent * 100,
  droppedPackets: dropped,
  bypassedPackets: bypassed,
});
const shaped = (name: StepMark['step'], up: TcCounters, down = up): StepMark => ({
  ...step(5000, 10_000),
  step: name,
  shaped: { up, down },
});

const painted = (count: number): RigEvent[] =>
  Array.from({ length: count }, (_, i) => ({
    k: 'painted',
    t: T0 + (i * 10_000) / count,
    who: 'ann',
    source: 'camera',
    stamp: i,
  }));
const encoder = (limited: number): RigEvent[] =>
  Array.from({ length: 100 }, (_, i) => ({
    k: 'stats',
    t: T0 + i * 100,
    who: 'ann',
    from: 'ann',
    source: 'camera',
    dir: 'out',
    qualityLimitationReason: i < limited ? 'cpu' : 'bandwidth',
  }));

const good: ValidityInput = {
  events: [...painted(150), ...encoder(5), { k: 'stall', t: T0 + 100, who: 'bob', ms: 200 }],
  steps: [step(0, 5000), shaped('loss10', counters(900, 100))],
  senders: [{ who: 'ann', source: 'camera', fps: 15 }],
  throttledShare: { chrome: 0.05 },
};
const reasons = (change: Partial<ValidityInput>) => validity({ ...good, ...change }).reasons.map(({ text }) => text);

describe('validity', () => {
  test('holds at the edges of every limit', () => {
    expect(validity(good)).toEqual({ valid: true, reasons: [] });
    expect(reasons({ events: painted(135) })).toEqual([]);
  });

  test('names what the instrument did wrong', () => {
    expect(validity({ ...good, events: painted(134) }).valid).toBe(false);
    expect(reasons({ events: [...painted(150), ...encoder(6)] })).toHaveLength(1);
    expect(reasons({ events: [...painted(150), { k: 'stall', t: T0 + 100, who: 'bob', ms: 201 }] })).toEqual([
      'bob: stalled 201 ms',
    ]);
    expect(reasons({ throttledShare: { chrome: 0.06 } })).toHaveLength(1);
  });

  test('tells what too little CPU can cause from what no server can', () => {
    const kinds = (change: Partial<ValidityInput>) => [...new Set(validity({ ...good, ...change }).reasons.map(({ kind }) => kind))];
    const clock: RigEvent[] = [1000, 2000].map((at) => ({ k: 'clock', t: T0 + at, who: 'bob', ctx: at === 1000 ? 1 : 1.7 }));
    expect(kinds({ events: painted(134) })).toEqual(['load']);
    expect(kinds({ events: painted(150).filter((e) => e.t < T0 + 4000 || e.t >= T0 + 5000) })).toEqual(['load']);
    expect(kinds({ events: [...painted(150), ...encoder(6)] })).toEqual(['load']);
    expect(kinds({ events: [...painted(150), { k: 'stall', t: T0 + 100, who: 'bob', ms: 201 }] })).toEqual(['load']);
    expect(kinds({ events: [...painted(150), ...clock] })).toEqual(['load']);
    expect(kinds({ throttledShare: { chrome: 0.06 } })).toEqual(['load']);
    expect(kinds({ steps: [step(0, 5000), shaped('cut', counters(1, 9))] })).toEqual(['rig']);
  });

  test('is void when the sender paints nothing for longer than a freeze', () => {
    // 1 s of 10 is missing: 90% are painted, which alone would pass.
    const hole = (from: number, to: number) => painted(150).filter((e) => e.t < T0 + from || e.t >= T0 + to);
    expect(reasons({ events: hole(4000, 5000) })).toEqual(['ann camera: painted nothing for 1067 ms']);
    expect(reasons({ events: hole(4000, 4400) })).toEqual([]);
  });

  test('forgives what a page does while it loads, before the first step', () => {
    const loading: RigEvent[] = [{ k: 'stall', t: T0 - 10, who: 'bob', ms: 900 }];
    expect(reasons({ events: [...good.events, ...loading] })).toEqual([]);
    expect(reasons({ events: [...good.events, { ...loading[0], t: T0 + 10 } as RigEvent] })).toEqual(['bob: stalled 900 ms']);
  });

  test('is void when the audio of a page stood still for longer than a stall', () => {
    const clock = (lost: number): RigEvent[] =>
      [1000, 2000, 3000].map((at) => ({ k: 'clock', t: T0 + at, who: 'bob', ctx: (at - (at > 2000 ? lost : 0)) / 1000 }));
    expect(reasons({ events: [...good.events, ...clock(190)] })).toEqual([]);
    expect(reasons({ events: [...good.events, ...clock(250)] })).toEqual(['bob: the audio clock stepped 250 ms']);
  });

  test('takes a browser that does not say what limits its encoder', () => {
    const silent = encoder(100).map((e) => ({ ...e, qualityLimitationReason: undefined }) as RigEvent);
    expect(reasons({ events: [...painted(150), ...silent] })).toEqual([]);
  });

  test('checks the shaping of each step', () => {
    const steps = (mark: StepMark) => reasons({ steps: [step(0, 5000), mark] });
    expect(steps(shaped('loss10', counters(8700, 1300)))).toEqual([]);
    expect(steps(shaped('loss10', counters(9000, 1000), counters(9400, 600)))).toEqual(['loss10 down: lost 6.0% instead of 10%']);
    expect(steps(shaped('jitter', counters(9700, 300)))).toEqual([]);
    expect(steps(shaped('bunched', counters(9000, 1000)))).toHaveLength(2);
    // A rate step that dropped nothing is fine, one with traffic around the filter is not.
    expect(steps(shaped('rate400', counters(500, 0)))).toEqual([]);
    expect(steps(shaped('rate400', counters(500, 0, 1), counters(500, 0)))).toHaveLength(1);
    expect(steps({ ...step(5000, 10_000), step: 'cut' })).toHaveLength(1);
  });

  test('takes a step in which nothing was sent for a result', () => {
    for (const name of ['loss10', 'jitter', 'bunched'] as const) {
      expect(reasons({ steps: [step(0, 5000), shaped(name, counters(0, 0))] })).toEqual([]);
    }
  });

  test('allows the lost share to stray further when there are few packets', () => {
    const lost = (sent: number, dropped: number) =>
      reasons({ steps: [step(0, 5000), shaped('loss10', counters(sent, dropped), counters(9000, 1000))] });
    // Of 100 packets, 4 * sqrt(0.1 * 0.9 / 100) is 12 points.
    expect(lost(78, 22)).toEqual([]);
    expect(lost(77, 23)).toEqual(['loss10 up: lost 23.0% instead of 10%']);
    // Of 10,000 it is 1.2 points, so the 3 points hold.
    expect(lost(8690, 1310)).toHaveLength(1);
  });

  test('says where too few packets came to check the loss, and voids nothing for it', () => {
    const steps = [step(0, 5000), shaped('loss10', counters(6, 4), counters(900, 100)), shaped('jitter', counters(970, 30), counters(0, 0))];
    expect(reasons({ steps })).toEqual([]);
    expect(uncheckedLoss(steps)).toEqual([
      { step: 1, direction: 'up', packets: 10, lost: 0.4 },
      { step: 2, direction: 'down', packets: 0, lost: null },
    ]);
    // Of 144 packets, 4 * sqrt(0.1 * 0.9 / 144) is 10 points.
    expect(uncheckedLoss([shaped('loss10', counters(130, 14), counters(129, 14))]).map(({ direction }) => direction)).toEqual(['down']);
    // No loss is set on these, and a step without counters is a fault already.
    expect(uncheckedLoss([shaped('rate400', counters(5, 5)), shaped('cut', counters(0, 5)), { ...step(0, 1), step: 'loss10' }])).toEqual([]);
  });

  test('is void when a slow link let through more than its rate and one burst', () => {
    const through = (name: StepMark['step'], bytes: number) => {
      const fast = { ...counters(5000, 0), sentBytes: bytes };
      return reasons({ steps: [step(0, 5000), shaped(name, counters(500, 200), fast)] });
    };
    // 5 s at 400 kbit/s are 250,000 bytes.
    expect(through('rate400', 275_000 + BURST_BYTES)).toEqual([]);
    expect(through('rate400', 275_001 + BURST_BYTES)).toEqual(['rate400 down: 585 kbit/s came through instead of 400']);
    expect(through('rate600', 275_001 + BURST_BYTES)).toEqual([]);
    expect(through('rate600', 412_501 + BURST_BYTES)).toHaveLength(1);
  });

  test('is void when anything came through a cut', () => {
    const cut = (up: number) => reasons({ steps: [step(0, 5000), shaped('cut', counters(up, 900), counters(0, 900))] });
    expect(cut(0)).toEqual([]);
    expect(cut(1)).toEqual(['cut up: 1 packets came through']);
  });

  test('never blames the run for a bad server', () => {
    const failed: RigEvent[] = [
      ...painted(150),
      { k: 'state', t: T0 + 10, who: 'bob', name: 'error', detail: { message: 'join failed' } },
    ];
    expect(reasons({ events: failed })).toEqual([]);
  });
});
