/** Broken-server rule table (part 2): announced-never-sent, many-tracks, unwatched-after-offer. */
import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import type { Case } from '../types.ts';
import { announcedNeverSent } from '../suite/announcedNeverSent.ts';
import { manyTracks, manyTracksWith } from '../suite/manyTracks.ts';
import { unwatchedAfterOffer } from '../suite/unwatchedAfterOffer.ts';
import { play, type Wrong } from './call.ts';
import { patchParticipants, tells, through } from './wraps.ts';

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
const ALL_IN_OFFERS = 'all requested tracks appear in offers within 5 s, stay in later offers, and take at most 10 offers';
const UPPER_PAUSED_AGAIN = 'within 10 s after the new offer, unwatched upper layers are paused again';
const WATCHED_RUNS = 'the watched low layer runs without a break over 1 s';

const lateOfferWrong = (delayMs: number): Wrong => {
  let full: Record<string, string> | null = null;
  return {
    event(e: RigEvent) {
      if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer' || full !== null) return e;
      const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
      if (Object.keys(map).length !== 200) return e;
      full = { ...map };
      const partial: Record<string, string> = {};
      for (let i = 1; i <= 190; i++) partial[String(i)] = map[String(i)]!;
      return { ...e, detail: { ...e.detail, midToTrackId: partial } };
    },
    adds: {
      after: (e) => e.who === 'ana' && e.name === 'signal.offer' && full !== null,
      ms: delayMs,
      what: {
        name: 'signal.offer',
        get detail() {
          return { id: 99, midToTrackId: full ?? {} };
        },
      },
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

  // many-tracks
  {
    name: 'many-tracks: good server passes',
    which: manyTracks,
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'many-tracks: fewer than 200 tracks published in setup',
    which: through(manyTracks, (stage) => ({
      wired: { ...stage.wired, senders: () => Promise.resolve() },
    })),
    result: 'not-tested',
    checkOrReason: 'only 0 of 200 tracks were published within 45 s',
  },
  {
    name: 'many-tracks: a sender stopped before all tracks offered',
    which: through(manyTracks, (stage) => {
      let called = false;
      return {
        host: {
          ...stage.host,
          people: async () => {
            const list = await stage.host.people();
            if (!called && list.length >= 200) {
              called = true;
              return list;
            }
            return list.slice(0, 150);
          },
        },
      };
    }),
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = { ...((e.detail?.midToTrackId ?? {}) as Record<string, string>) };
        delete map['200'];
        return { ...e, detail: { ...e.detail, midToTrackId: map } };
      },
    },
    result: 'not-tested',
    checkOrReason: 'a sender stopped',
  },
  {
    name: 'many-tracks: server sends 190 then 200 passes',
    which: manyTracks,
    wrong: lateOfferWrong(200),
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'many-tracks: late and busy returns not-tested',
    which: manyTracksWith(() => 4),
    wrong: lateOfferWrong(8000),
    result: 'not-tested',
    checkOrReason: 'complete after 8.00 s on a busy machine',
  },
  {
    name: 'many-tracks: late and calm fails',
    which: manyTracksWith(() => 1),
    wrong: lateOfferWrong(8000),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: never and busy fails',
    which: manyTracksWith(() => 4),
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = { ...((e.detail?.midToTrackId ?? {}) as Record<string, string>) };
        delete map['200'];
        return { ...e, detail: { ...e.detail, midToTrackId: map } };
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: one track on two mids in one offer fails',
    which: manyTracks,
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
        if (Object.keys(map).length !== 200) return e;
        return { ...e, detail: { ...e.detail, midToTrackId: { ...map, dup: map['1']! } } };
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: midToTrackId key missing a=mid line in sdp fails',
    which: manyTracks,
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
        if (Object.keys(map).length !== 200) return e;
        return { ...e, detail: { ...e.detail, sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\n' } };
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: first offer at 8 s with all 200, busy returns not-tested',
    which: manyTracksWith(() => 4),
    wrong: (() => {
      let full: Record<string, string> | null = null;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer' || full !== null) return e;
          const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
          if (Object.keys(map).length !== 200) return e;
          full = { ...map };
          return null;
        },
        adds: {
          after: (e) => e.who === 'ana' && e.name === 'signal.answered',
          ms: 8000,
          what: {
            who: 'ana',
            name: 'signal.offer',
            get detail() {
              return { id: 99, midToTrackId: full ?? {} };
            },
          },
        },
      };
    })(),
    result: 'not-tested',
    checkOrReason: 'complete after 8.00 s on a busy machine',
  },
  {
    name: 'many-tracks: first offer at 8 s with all 200, calm fails',
    which: manyTracksWith(() => 1),
    wrong: (() => {
      let full: Record<string, string> | null = null;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer' || full !== null) return e;
          const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
          if (Object.keys(map).length !== 200) return e;
          full = { ...map };
          return null;
        },
        adds: {
          after: (e) => e.who === 'ana' && e.name === 'signal.answered',
          ms: 8000,
          what: {
            who: 'ana',
            name: 'signal.offer',
            get detail() {
              return { id: 99, midToTrackId: full ?? {} };
            },
          },
        },
      };
    })(),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: never an offer, busy fails',
    which: manyTracksWith(() => 4),
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
        if (Object.keys(map).length === 200) return null;
        return e;
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: server leaves one track out',
    which: manyTracks,
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = { ...((e.detail?.midToTrackId ?? {}) as Record<string, string>) };
        delete map['200'];
        return { ...e, detail: { ...e.detail, midToTrackId: map } };
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: server adds tracks one by one (over 10 offers)',
    which: manyTracks,
    wrong: { oneByOneOffers: true },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: second offer during hold drops one track',
    which: manyTracks,
    wrong: {
      adds: {
        after: (e) => e.who === 'ana' && e.name === 'signal.offer' && Object.keys((e.detail?.midToTrackId ?? {}) as object).length === 200,
        ms: 500,
        what: {
          name: 'signal.offer',
          detail: { id: 99, midToTrackId: { '1': 'TR_load_1' } },
        },
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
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
];

for (const row of ROWS) {
  test(row.name, async () => {
    const out = await play(row.which, row.wrong);
    expect(out.result).toBe(row.result);
    if (row.result === 'fail') expect(out.check).toBe(row.checkOrReason);
    if (row.result === 'not-tested') expect(out.reason).toBe(row.checkOrReason);
  });
}
