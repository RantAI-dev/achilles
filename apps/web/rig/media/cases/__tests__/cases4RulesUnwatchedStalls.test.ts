/** Broken-server rule table (part 4): unwatched-after-offer stall edge cases. */
import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import { unwatchedAfterOffer } from '../suite/unwatchedAfterOffer.ts';
import { play, type Wrong } from './call.ts';

interface Row {
  name: string;
  wrong: Wrong;
  result: 'fail' | 'not-tested';
  checkOrReason: string;
}

const UPPER_PAUSED_AGAIN = 'within 10 s after the new offer, unwatched upper layers are paused again';
const WATCHED_RUNS = 'the watched low layer runs without a break over 1 s';

const freezeWithStalls = (options: {
  stalls: { who: 'ben' | 'ana'; atOffsetMs: number; ms: number; emitAtOffsetMs?: number }[];
  freezes?: [number, number][];
  upperActive?: boolean;
  looksEvery?: number;
}): Wrong => {
  const { stalls, freezes = [[2000, 3500]], upperActive = false, looksEvery } = options;
  let micAt = 0;
  let hBytes = 0;
  let fBytes = 0;
  const emitted = new Set<number>();
  return {
    ...(looksEvery !== undefined ? { looksEvery } : {}),
    event(e: RigEvent) {
      if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
      if (!micAt) return e;
      if (upperActive && e.k === 'stats' && e.who === 'ana' && e.dir === 'out') {
        if (e.rid === 'h') {
          hBytes += 20_000;
          return { ...e, bytes: hBytes };
        }
        if (e.rid === 'f') {
          fBytes += 40_000;
          return { ...e, bytes: fBytes };
        }
      }
      if (e.k === 'picture' && e.viewer === 'ben' && e.from === 'ana') {
        for (let i = 0; i < stalls.length; i++) {
          const s = stalls[i]!;
          const emitAt = s.emitAtOffsetMs ?? s.atOffsetMs;
          if (!emitted.has(i) && e.t >= micAt + emitAt) {
            emitted.add(i);
            return { k: 'stall', t: micAt + s.atOffsetMs, who: s.who, ms: s.ms };
          }
        }
        if (freezes.some(([from, to]) => e.t >= micAt + from && e.t <= micAt + to)) {
          return null;
        }
      }
      return e;
    },
  };
};

const ROWS: Row[] = [
  {
    name: 'unwatched-after-offer: stall does not hide upper layers that never pause',
    wrong: freezeWithStalls({
      freezes: [[2000, 3500]],
      stalls: [{ who: 'ben', atOffsetMs: 3500, ms: 1500 }],
      upperActive: true,
    }),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: first freeze excused by late stall, second freeze without stall fails',
    wrong: freezeWithStalls({
      freezes: [[2000, 5000], [6000, 7800]],
      stalls: [{ who: 'ben', atOffsetMs: 4900, ms: 3000, emitAtOffsetMs: 5100 }],
    }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: stall ending as freeze begins has zero overlap and fails',
    wrong: freezeWithStalls({
      freezes: [[2000, 6000]],
      stalls: [{ who: 'ben', atOffsetMs: 2000, ms: 1500 }],
    }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: stall of ana counts',
    wrong: freezeWithStalls({
      freezes: [[2000, 3500]],
      stalls: [{ who: 'ana', atOffsetMs: 3500, ms: 1500 }],
    }),
    result: 'not-tested',
    checkOrReason: 'the page stood still for 1500 ms',
  },
  {
    name: 'unwatched-after-offer: 0.6 s stall of ben and 0.6 s stall of ana do not add up',
    wrong: freezeWithStalls({
      freezes: [[2000, 3500]],
      stalls: [
        { who: 'ben', atOffsetMs: 2600, ms: 600 },
        { who: 'ana', atOffsetMs: 3200, ms: 600 },
      ],
    }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: every freeze in one check must be covered',
    wrong: freezeWithStalls({
      freezes: [[2000, 3500], [4000, 5500]],
      stalls: [{ who: 'ben', atOffsetMs: 3500, ms: 1500, emitAtOffsetMs: 6500 }],
      looksEvery: 5000,
    }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    // The first freeze is excused, then two are left at the end of the window and a late stall covers only one.
    name: 'unwatched-after-offer: a late stall for one of two freezes left at the end fails',
    wrong: freezeWithStalls({
      freezes: [[2000, 3500], [6000, 7500], [9000, 10_500]],
      stalls: [
        { who: 'ben', atOffsetMs: 3500, ms: 1500, emitAtOffsetMs: 5000 },
        { who: 'ben', atOffsetMs: 7500, ms: 1500, emitAtOffsetMs: 14_500 },
      ],
    }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
];

for (const row of ROWS) {
  test(row.name, async () => {
    const out = await play(unwatchedAfterOffer, row.wrong);
    expect(out.result).toBe(row.result);
    if (row.result === 'fail') expect(out.check).toBe(row.checkOrReason);
    if (row.result === 'not-tested') expect(out.reason).toBe(row.checkOrReason);
  });
}
