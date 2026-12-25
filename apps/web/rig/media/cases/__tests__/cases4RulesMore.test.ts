/** Broken-server rule table (part 2): announced-never-sent, unwatched-after-offer. */
import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import type { Case } from '../types.ts';
import { announcedNeverSent } from '../suite/announcedNeverSent.ts';
import { unwatchedAfterOffer } from '../suite/unwatchedAfterOffer.ts';
import { play, type Wrong } from './call.ts';
import { patchParticipants, tells } from './wraps.ts';

interface Row {
  name: string;
  which: Case;
  wrong?: Wrong;
  result: 'fail' | 'not-tested' | 'pass';
  checkOrReason: string;
}

const PENDING_REPLIED = 'server caps pending tracks at 20 and rejects extras with LIMIT_EXCEEDED';
const OTHERS_SEE_NONE = 'other participants never see the 25 un-sent tracks as published';
const REAL_WORKS = 'a real camera published afterward arrives at ben within 5 s';
const UPPER_PAUSED_AGAIN = 'within 10 s after the new offer, unwatched upper layers are paused again';
const WATCHED_RUNS = 'the watched low layer runs without a break over 1 s';

const breakWithStall = (stallWho: 'ben' | 'ana' | null, stallMs: number, emitAfterMs = 3000): Wrong => {
  let micAt = 0;
  return {
    event(e: RigEvent) {
      if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
      if (micAt && e.k === 'picture' && e.viewer === 'ben' && e.from === 'ana' && e.t >= micAt + 2000 && e.t <= micAt + 2000 + Math.max(1800, stallMs)) {
        return null;
      }
      return e;
    },
    ...(stallWho
      ? {
          adds: {
            after: (e) => e.who === 'ana' && e.name === 'quality' && micAt > 0,
            ms: emitAfterMs,
            what: { k: 'stall', t: 0, who: stallWho, ms: stallMs },
          },
        }
      : {}),
  };
};

const twoBreaksWithStalls = (stall1Ms: number, stall2Ms: number): Wrong => {
  let micAt = 0;
  let emitted1 = false;
  let emitted2 = false;
  return {
    event(e: RigEvent) {
      if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
      if (!micAt || e.k !== 'picture' || e.viewer !== 'ben' || e.from !== 'ana') return e;
      if (e.t >= micAt + 2000 && e.t <= micAt + 3800) {
        if (!emitted1 && stall1Ms > 0 && e.t >= micAt + 3000) {
          emitted1 = true;
          return { k: 'stall', t: e.t, who: 'ben', ms: stall1Ms };
        }
        return null;
      }
      if (e.t >= micAt + 6000 && e.t <= micAt + 7800) {
        if (!emitted2 && stall2Ms > 0 && e.t >= micAt + 7000) {
          emitted2 = true;
          return { k: 'stall', t: e.t, who: 'ben', ms: stall2Ms };
        }
        return null;
      }
      return e;
    },
  };
};

const ROWS: Row[] = [
  // announced-never-sent
  {
    name: 'announced-never-sent: good server passes',
    which: announcedNeverSent,
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'announced-never-sent: dan never learned cleo joined',
    which: announcedNeverSent,
    wrong: {
      event: (e) => {
        const dropCleo = (list: Record<string, unknown>[]) => list.filter((p) => p.identity !== 'cleo');
        return patchParticipants(patchParticipants(e, 'dan', 'signal.join', dropCleo), 'dan', 'signal.update', dropCleo);
      },
    },
    result: 'not-tested',
    checkOrReason: 'dan never learned cleo joined',
  },
  {
    name: 'announced-never-sent: no update about ana reaches dan',
    which: announcedNeverSent,
    wrong: {
      event: (e) => patchParticipants(e, 'dan', 'signal.update', (list) => list.filter((p) => p.identity !== 'ana')),
    },
    result: 'not-tested',
    checkOrReason: 'dan was told nothing',
  },
  {
    name: 'announced-never-sent: server omits LIMIT_EXCEEDED replies',
    which: announcedNeverSent,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'signal.requestResponse' ? null : e),
    },
    result: 'fail',
    checkOrReason: PENDING_REPLIED,
  },
  {
    name: 'announced-never-sent: server sends 25 trackPublished and 5 LIMIT_EXCEEDED',
    which: announcedNeverSent,
    wrong: (() => {
      let extra = false;
      return {
        adds: {
          after: (e) => {
            if (extra || e.who !== 'cleo' || e.name !== 'signal.requestResponse') return false;
            extra = true;
            return true;
          },
          ms: 0,
          what: { who: 'cleo', name: 'signal.trackPublished', detail: { cid: 'ghost-21' } },
        },
        event: (e: RigEvent) => e,
      };
    })(),
    result: 'fail',
    checkOrReason: PENDING_REPLIED,
  },
  {
    name: 'announced-never-sent: dan sees ghost track after real camera',
    which: announcedNeverSent,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'trackSubscribed' && e.detail?.from === 'ana',
        ms: 100,
        what: {
          who: 'dan',
          name: 'signal.update',
          detail: { participants: [{ identity: 'cleo', sid: 'PA_cleo', state: 'ACTIVE', tracks: [{ sid: 'TR_ghost', type: 'VIDEO', source: 'CAMERA', muted: false, mimeType: 'video/VP8' }] }] },
        },
      },
    },
    result: 'fail',
    checkOrReason: OTHERS_SEE_NONE,
  },
  {
    name: 'announced-never-sent: real camera never arrives',
    which: announcedNeverSent,
    wrong: {
      event: (e) => (e.k === 'picture' && e.viewer === 'ben' && e.from === 'ana' ? null : e),
    },
    result: 'fail',
    checkOrReason: REAL_WORKS,
  },

  // unwatched-after-offer
  {
    name: 'unwatched-after-offer: good server passes',
    which: unwatchedAfterOffer,
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'unwatched-after-offer: broken server fails upper paused again',
    which: tells(unwatchedAfterOffer, (tell, who, name, needs) => {
      if (who === 'ana' && name === 'publish' && needs.source === 'microphone') {
        return tell(who, name, needs).then(async (out) => {
          await tell('ben', 'subscribe', { from: 'ana', source: 'camera', on: true, settings: { width: 1280, height: 720, quality: 'HIGH' } });
          return out;
        });
      }
      return tell(who, name, needs);
    }),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: no layer sends before the offer',
    which: unwatchedAfterOffer,
    wrong: {
      event: (e) => (e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'q' ? { ...e, bytes: 0 } : e),
    },
    result: 'not-tested',
    checkOrReason: 'upper camera layers never paused while layer q was sending before the new offer',
  },
  {
    name: 'unwatched-after-offer: layer q stats missing before new offer',
    which: unwatchedAfterOffer,
    wrong: {
      event: (e) => (e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'q' ? null : e),
    },
    result: 'not-tested',
    checkOrReason: 'upper camera layers never paused while layer q was sending before the new offer',
  },
  {
    name: 'unwatched-after-offer: upper layers never pause before new offer',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let bytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'h') {
            bytes += 20_000;
            return { ...e, bytes };
          }
          return e;
        },
      };
    })(),
    result: 'not-tested',
    checkOrReason: 'upper camera layers never paused while layer q was sending before the new offer',
  },
  {
    name: 'unwatched-after-offer: layer f never pauses before new offer',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let bytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'f') {
            bytes += 40_000;
            return { ...e, bytes };
          }
          return e;
        },
      };
    })(),
    result: 'not-tested',
    checkOrReason: 'upper camera layers never paused while layer q was sending before the new offer',
  },
  {
    name: 'unwatched-after-offer: layer f stats missing before new offer',
    which: unwatchedAfterOffer,
    wrong: {
      event: (e) => (e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'f' ? null : e),
    },
    result: 'not-tested',
    checkOrReason: 'upper camera layers never paused while layer q was sending before the new offer',
  },
  {
    name: 'unwatched-after-offer: layer h resumes sending during hold',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      let hBytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'h') {
            hBytes += 20_000;
            return { ...e, bytes: hBytes };
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: layer f resumes sending during hold',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      let fBytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'f') {
            fBytes += 40_000;
            return { ...e, bytes: fBytes };
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: layer f stats missing after new offer',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'f' && e.t >= micAt) {
            return null;
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: h and f restart at 6 s and stay on',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      let hBytes = 0;
      let fBytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.t >= micAt + 6000) {
            if (e.rid === 'h') {
              hBytes += 20_000;
              return { ...e, bytes: hBytes };
            }
            if (e.rid === 'f') {
              fBytes += 40_000;
              return { ...e, bytes: fBytes };
            }
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: layers pause again only at 11.5 s (limit 10 s)',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      let hBytes = 0;
      let fBytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out') {
            if (e.rid === 'h') {
              if (e.t < micAt + 11_500) hBytes += 20_000;
              return { ...e, bytes: hBytes };
            }
            if (e.rid === 'f') {
              if (e.t < micAt + 11_500) fBytes += 40_000;
              return { ...e, bytes: fBytes };
            }
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: layers pause again only at 15 s (limit 10 s)',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      let hBytes = 0;
      let fBytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out') {
            if (e.rid === 'h') {
              if (e.t < micAt + 15_000) hBytes += 20_000;
              return { ...e, bytes: hBytes };
            }
            if (e.rid === 'f') {
              if (e.t < micAt + 15_000) fBytes += 40_000;
              return { ...e, bytes: fBytes };
            }
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
  {
    name: 'unwatched-after-offer: upper layers pause again at 7 s passes',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      let hBytes = 0;
      let fBytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out') {
            if (e.rid === 'h') {
              if (e.t < micAt + 7000) hBytes += 20_000;
              return { ...e, bytes: hBytes };
            }
            if (e.rid === 'f') {
              if (e.t < micAt + 7000) fBytes += 40_000;
              return { ...e, bytes: fBytes };
            }
          }
          return e;
        },
      };
    })(),
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'unwatched-after-offer: watched layer stops from 5 s to 9 s',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'picture' && e.viewer === 'ben' && e.from === 'ana' && e.t >= micAt + 5000 && e.t <= micAt + 9000) {
            return null;
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: watched low layer has gap of 1.5 s (limit 1 s)',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'picture' && e.viewer === 'ben' && e.from === 'ana' && e.t >= micAt + 2000 && e.t <= micAt + 3500) {
            return null;
          }
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: break with a stall of 1.5 s returns not-tested',
    which: unwatchedAfterOffer,
    wrong: breakWithStall('ben', 1500, 3400),
    result: 'not-tested',
    checkOrReason: 'the page stood still for 1500 ms',
  },
  {
    name: 'unwatched-after-offer: break with a stall of 3 s reported at its end returns not-tested',
    which: unwatchedAfterOffer,
    wrong: breakWithStall('ben', 3000, 4900),
    result: 'not-tested',
    checkOrReason: 'the page stood still for 3000 ms',
  },
  {
    name: 'unwatched-after-offer: 3 s break with a stall event that never comes fails',
    which: unwatchedAfterOffer,
    wrong: breakWithStall(null, 3000),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: break without a stall fails',
    which: unwatchedAfterOffer,
    wrong: breakWithStall(null, 0),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: break with a stall of 0.5 s fails',
    which: unwatchedAfterOffer,
    wrong: breakWithStall('ben', 500),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: stall in first break does not hide second break without stall',
    which: unwatchedAfterOffer,
    wrong: twoBreaksWithStalls(1500, 0),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: two 0.6 s stalls in separate breaks do not add up',
    which: unwatchedAfterOffer,
    wrong: twoBreaksWithStalls(600, 600),
    result: 'fail',
    checkOrReason: WATCHED_RUNS,
  },
  {
    name: 'unwatched-after-offer: stall of 1.5 s with no break does not hide wrong upper layers',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let micAt = 0;
      let hBytes = 0;
      let fBytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'melody-start' && e.who === 'ana' && !micAt) micAt = e.t;
          if (micAt && e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.t >= micAt + 6000) {
            if (e.rid === 'h') {
              hBytes += 20_000;
              return { ...e, bytes: hBytes };
            }
            if (e.rid === 'f') {
              fBytes += 40_000;
              return { ...e, bytes: fBytes };
            }
          }
          return e;
        },
        adds: {
          after: (e) => e.who === 'ana' && e.name === 'quality' && micAt > 0,
          ms: 3000,
          what: { k: 'stall', t: 0, who: 'ana', ms: 1500 },
        },
      };
    })(),
    result: 'fail',
    checkOrReason: UPPER_PAUSED_AGAIN,
  },
];

for (const row of ROWS) {
  test(row.name, async () => {
    const out = await play(row.which, row.wrong);
    expect(out.result).toBe(row.result);
    if (row.result === 'fail') expect(out.check).toBe(row.checkOrReason);
    if (row.result === 'not-tested') expect(out.reason).toBe(row.checkOrReason);
  });
}
