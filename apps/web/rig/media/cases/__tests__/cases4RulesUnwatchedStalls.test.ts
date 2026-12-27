/** Broken-server rule table (part 4): unwatched-after-offer stall edge cases. */
import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import { unwatchedAfterOffer } from '../suite/unwatchedAfterOffer.ts';
import { play, type Wrong } from './call.ts';
import { through, type AnyTell } from './wraps.ts';
import type { Stage } from '../types.ts';

interface Row {
  name: string;
  which?: typeof unwatchedAfterOffer;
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
  dropUpperAfterOffsetMs?: number;
  dropUpperUntilOffsetMs?: number;
  dropOnlyRid?: 'h' | 'f';
  upperGrowsRid?: 'h' | 'f';
  upperGrowsAfterOffsetMs?: number;
  looksEvery?: number;
}): Wrong => {
  const {
    stalls,
    freezes = [[2000, 3500]],
    upperActive = false,
    dropUpperAfterOffsetMs,
    dropUpperUntilOffsetMs,
    dropOnlyRid,
    upperGrowsRid,
    upperGrowsAfterOffsetMs = 0,
    looksEvery,
  } = options;
  let micAt = 0;
  let hBytes = 0;
  let fBytes = 0;
  const emitted = new Set<number>();
  return {
    ...(looksEvery !== undefined ? { looksEvery } : {}),
    event(e: RigEvent) {
      if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
      if (!micAt) return e;
      if (e.k === 'stats' && e.who === 'ana' && e.dir === 'out') {
        if (dropUpperAfterOffsetMs !== undefined && e.t >= micAt + dropUpperAfterOffsetMs) {
          const isDropRid = dropOnlyRid ? e.rid === dropOnlyRid : (e.rid === 'h' || e.rid === 'f');
          const beforeUntil = dropUpperUntilOffsetMs === undefined || e.t < micAt + dropUpperUntilOffsetMs;
          if (isDropRid && beforeUntil) return null;
        }
        if ((upperActive && (e.rid === 'h' || e.rid === 'f')) || (e.rid === upperGrowsRid && e.t >= micAt + upperGrowsAfterOffsetMs)) {
          if (e.rid === 'h') {
            hBytes += 20_000;
            return { ...e, bytes: hBytes };
          }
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

/** The new offer takes a second, so its step begins that long before its end. */
const slowOffer = through(unwatchedAfterOffer, (stage) => ({
  tell: (async (who, name, needs) => {
    if (name === 'publish' && needs.source === 'microphone') await stage.waitFor(1000, () => false);
    return (stage.tell as AnyTell)(who, name, needs);
  }) as AnyTell as Stage['tell'],
}));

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
      stalls: [{ who: 'ben', atOffsetMs: 5000, ms: 3000, emitAtOffsetMs: 5200 }],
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
  {
    name: 'unwatched-after-offer: freeze of 3 s with stall from +100 ms to its end returns not-tested',
    wrong: freezeWithStalls({
      freezes: [[2000, 5000]],
      stalls: [{ who: 'ben', atOffsetMs: 5000, ms: 3000 }],
    }),
    result: 'not-tested',
    checkOrReason: 'the page stood still for 3000 ms',
  },
  {
    name: 'unwatched-after-offer: freeze of 5 s with stall from +0 to its end returns not-tested',
    wrong: freezeWithStalls({
      freezes: [[2000, 7000]],
      stalls: [{ who: 'ben', atOffsetMs: 7000, ms: 5000 }],
    }),
    result: 'not-tested',
    checkOrReason: 'the page stood still for 5000 ms',
  },
  {
    name: 'unwatched-after-offer: freeze of 3 s with stall covering only 0.9 s fails',
    wrong: freezeWithStalls({
      freezes: [[2000, 5000]],
      stalls: [{ who: 'ben', atOffsetMs: 2900, ms: 900 }],
    }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: too few upper samples with 3 s stall of ana returns not-tested',
    wrong: freezeWithStalls({
      freezes: [],
      dropUpperAfterOffsetMs: 10_000,
      stalls: [{ who: 'ana', atOffsetMs: 13_000, ms: 3000 }],
    }),
    result: 'not-tested',
    checkOrReason: 'ana stood still for 3000 ms',
  },
  {
    name: 'unwatched-after-offer: too few upper samples without stall fails',
    wrong: freezeWithStalls({
      freezes: [],
      dropUpperAfterOffsetMs: 10_000,
      stalls: [],
    }),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: too few samples of h with stall and f still sending fails',
    wrong: freezeWithStalls({
      freezes: [],
      dropUpperAfterOffsetMs: 10_000,
      dropOnlyRid: 'h',
      upperGrowsRid: 'f',
      stalls: [{ who: 'ana', atOffsetMs: 13_000, ms: 3000 }],
    }),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: an unreadable message fails, also with too few samples and a stall of ana',
    wrong: (() => {
      const base = freezeWithStalls({
        freezes: [],
        dropUpperAfterOffsetMs: 10_000,
        stalls: [{ who: 'ana', atOffsetMs: 13_000, ms: 3000 }],
      });
      let micAt = 0;
      let told = false;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          // The upper layers were looked at before, and this comes while the case waits after the stall.
          if (micAt && !told && e.k === 'picture' && e.t >= micAt + 14_000) {
            told = true;
            return { k: 'state', t: e.t, who: 'ana', name: 'signal.unreadable', detail: { kind: 'text', length: 4 } };
          }
          return base.event!(e);
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: late stall reported after watched window ends returns not-tested',
    wrong: freezeWithStalls({
      freezes: [[8000, 10_000]],
      stalls: [{ who: 'ben', atOffsetMs: 10_000, ms: 2000, emitAtOffsetMs: 13_000 }],
    }),
    result: 'not-tested',
    checkOrReason: 'the page stood still for 2000 ms',
  },
  {
    name: 'unwatched-after-offer: too few upper samples with stall then f grows during wait fails',
    wrong: freezeWithStalls({
      freezes: [],
      dropUpperAfterOffsetMs: 10_000,
      dropUpperUntilOffsetMs: 14_000,
      upperGrowsRid: 'f',
      upperGrowsAfterOffsetMs: 14_000,
      stalls: [{ who: 'ana', atOffsetMs: 13_000, ms: 3000 }],
    }),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: after a slow offer the picture that stops for good 9.5 s after its begin fails',
    which: slowOffer,
    wrong: freezeWithStalls({ freezes: [[8500, 60_000]], stalls: [] }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: after a slow offer an excused freeze does not hide that the picture stops for good',
    which: slowOffer,
    wrong: freezeWithStalls({
      freezes: [[2000, 5000], [8500, 60_000]],
      stalls: [{ who: 'ben', atOffsetMs: 5000, ms: 3000 }],
    }),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: a break that is gone at the second look, with no stall for it, fails',
    wrong: (() => {
      const base = freezeWithStalls({ freezes: [[2000, 3500]], stalls: [] });
      let micAt = 0;
      let told = false;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          // A picture from the middle of the break is told 3 s late.
          if (micAt && !told && e.k === 'picture' && e.viewer === 'ben' && e.t >= micAt + 6000) {
            told = true;
            return { ...e, t: micAt + 2700 };
          }
          return base.event!(e);
        },
      };
    })(),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: too few upper samples with a stall of ben only fails',
    wrong: freezeWithStalls({
      freezes: [],
      dropUpperAfterOffsetMs: 10_000,
      stalls: [{ who: 'ben', atOffsetMs: 13_000, ms: 3000 }],
    }),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
];

for (const row of ROWS) {
  test(row.name, async () => {
    const out = await play(row.which ?? unwatchedAfterOffer, row.wrong);
    expect(out.result).toBe(row.result);
    if (row.result === 'fail') expect(out.check).toBe(row.checkOrReason);
    if (row.result === 'not-tested') expect(out.reason).toBe(row.checkOrReason);
  });
}
