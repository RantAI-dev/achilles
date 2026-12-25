/** Table of broken-server rules and proofs for the six cases in cases-4. */
import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import type { Case } from '../types.ts';
import { announcedNeverSent } from '../suite/announcedNeverSent.ts';
import { firstMessage } from '../suite/firstMessage.ts';
import { manyTracks } from '../suite/manyTracks.ts';
import { subscribeWithSettings } from '../suite/subscribeWithSettings.ts';
import { trackFacts } from '../suite/trackFacts.ts';
import { unwatchedAfterOffer } from '../suite/unwatchedAfterOffer.ts';
import { play, type Wrong } from './call.ts';
import { looks, patchParticipants, tells, through } from './wraps.ts';

interface Row {
  name: string;
  which: Case;
  wrong?: Wrong;
  result: 'fail' | 'not-tested' | 'pass';
  checkOrReason: string;
}

const WIRE_ONCE = 'cleo gets ana camera once in an offer after subscribing with settings';
const FITS_SETTINGS = 'ben receives ana camera at 180 lines';
const BEN_ONCE = 'ben gets ana camera once';
const FIRST_ARRIVES = 'ben receives the message sent right after join once within 5 s';
const HELD_ARRIVES = 'cleo receives the reliable messages sent while her connection was held, once and in order';
const SAME_SHAPE = 'early update and late join answer report the same track facts';
const MATCHES_EXPECTED = 'camera and shared screen match the expected LiveKit track shapes';
const PENDING_REPLIED = 'server caps pending tracks at 20 and rejects extras with LIMIT_EXCEEDED';
const OTHERS_SEE_NONE = 'other participants never see the 25 un-sent tracks as published';
const REAL_WORKS = 'a real camera published afterward arrives at ben within 5 s';
const ALL_IN_OFFER = 'the first offer contains all requested tracks within 5 s and none arrive late';
const UPPER_PAUSED_AGAIN = 'within 10 s after the new offer, unwatched upper layers are paused again';
const WATCHED_RUNS = 'the watched low layer runs without a break over 1 s';

const mutateBothTracks = (
  e: RigEvent,
  fn: (track: Record<string, unknown>) => Record<string, unknown>,
): RigEvent => {
  const mapTracks = (list: Record<string, unknown>[]) =>
    list.map((p) => (p.identity === 'ana'
      ? { ...p, tracks: ((p.tracks ?? []) as Record<string, unknown>[]).map(fn) }
      : p));
  return patchParticipants(patchParticipants(e, 'ben', 'signal.update', mapTracks), 'cleo', 'signal.join', mapTracks);
};

const ROWS: Row[] = [
  // subscribe-with-settings
  {
    name: 'subscribe-with-settings: good server passes',
    which: subscribeWithSettings,
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'subscribe-with-settings: cleo gets duplicate offer containing track',
    which: subscribeWithSettings,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'signal.offer' && Object.keys((e.detail?.midToTrackId ?? {}) as object).length > 0,
        ms: 500,
      },
    },
    result: 'fail',
    checkOrReason: WIRE_ONCE,
  },
  {
    name: 'subscribe-with-settings: cleo gets no offer containing track',
    which: subscribeWithSettings,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'signal.offer'
        ? { ...e, detail: { ...e.detail, midToTrackId: {} } }
        : e),
    },
    result: 'fail',
    checkOrReason: WIRE_ONCE,
  },
  {
    name: 'subscribe-with-settings: ana has no camera track sid in setup',
    which: looks(subscribeWithSettings, 'ana', (view) => ({ ...view, me: { ...view.me, tracks: [] } })),
    result: 'not-tested',
    checkOrReason: 'ana has no camera track sid',
  },
  {
    name: 'subscribe-with-settings: ben gets 360 instead of 180',
    which: subscribeWithSettings,
    wrong: {
      event: (e) => (e.k === 'picture' && e.viewer === 'ben' && e.from === 'ana' ? { ...e, width: 640, height: 360 } : e),
    },
    result: 'fail',
    checkOrReason: FITS_SETTINGS,
  },
  {
    name: 'subscribe-with-settings: ben gets trackSubscribed twice',
    which: subscribeWithSettings,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'trackSubscribed' && e.detail?.from === 'ana',
        ms: 800,
      },
    },
    result: 'fail',
    checkOrReason: BEN_ONCE,
  },

  // first-message
  {
    name: 'first-message: good server passes',
    which: firstMessage,
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'first-message: ben misses first message',
    which: firstMessage,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'ben' && e.name === 'data' && e.detail?.topic === 'first' ? null : e),
    },
    result: 'fail',
    checkOrReason: FIRST_ARRIVES,
  },
  {
    name: 'first-message: ben gets duplicate first message during hold',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'data' && e.detail?.topic === 'first',
        ms: 500,
      },
    },
    result: 'fail',
    checkOrReason: FIRST_ARRIVES,
  },
  {
    name: 'first-message: cleo held no ICE candidate',
    which: firstMessage,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'held' ? null : e),
    },
    result: 'not-tested',
    checkOrReason: 'cleo held no ICE candidate',
  },
  {
    name: 'first-message: cleo candidate released before all five sent',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'held',
        ms: 200,
        what: { who: 'cleo', name: 'released', detail: { what: 'candidate' } },
      },
    },
    result: 'not-tested',
    checkOrReason: 'held ICE candidate released before all five messages were sent',
  },
  {
    name: 'first-message: cleo candidate never released',
    which: firstMessage,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'released' ? null : e),
    },
    result: 'not-tested',
    checkOrReason: 'cleo never released the held ICE candidate',
  },
  {
    name: 'first-message: cleo receives duplicate sixth held message during hold',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'released',
        ms: 500,
        what: { who: 'cleo', name: 'data', detail: { topic: 'during-hold', text: 'm-5' } },
      },
    },
    result: 'fail',
    checkOrReason: HELD_ARRIVES,
  },

  // track-facts
  {
    name: 'track-facts: good server passes',
    which: trackFacts,
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'track-facts: simulcast differs between early and late',
    which: trackFacts,
    wrong: {
      event: (e) => patchParticipants(e, 'cleo', 'signal.join', (list) =>
        list.map((p) => (p.identity === 'ana'
          ? { ...p, tracks: ((p.tracks ?? []) as Record<string, unknown>[]).map((t) => (t.source === 'CAMERA' ? { ...t, simulcast: false } : t)) }
          : p))),
    },
    result: 'fail',
    checkOrReason: SAME_SHAPE,
  },
  {
    name: 'track-facts: screen share width differs from expected',
    which: trackFacts,
    wrong: {
      event: (e) => mutateBothTracks(e, (t) => (t.source === 'SCREEN_SHARE' ? { ...t, width: 1280 } : t)),
    },
    result: 'fail',
    checkOrReason: MATCHES_EXPECTED,
  },
  {
    name: 'track-facts: camera mid missing in both',
    which: trackFacts,
    wrong: {
      event: (e) => mutateBothTracks(e, (t) => (t.source === 'CAMERA' ? { ...t, mid: '' } : t)),
    },
    result: 'fail',
    checkOrReason: MATCHES_EXPECTED,
  },
  {
    name: 'track-facts: camera layer bitrate differs from expected',
    which: trackFacts,
    wrong: {
      event: (e) => mutateBothTracks(e, (t) => (t.source === 'CAMERA'
        ? { ...t, layers: ((t.layers ?? []) as Record<string, unknown>[]).map((l, i) => (i === 0 ? { ...l, bitrate: 100000 } : l)) }
        : t)),
    },
    result: 'fail',
    checkOrReason: MATCHES_EXPECTED,
  },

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
    name: 'announced-never-sent: server omits LIMIT_EXCEEDED replies',
    which: announcedNeverSent,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'signal.requestResponse' ? null : e),
    },
    result: 'fail',
    checkOrReason: PENDING_REPLIED,
  },
  {
    name: 'announced-never-sent: dan sees ghost track during hold',
    which: announcedNeverSent,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'signal.requestResponse',
        ms: 500,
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
    name: 'many-tracks: first offer misses one track',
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
    checkOrReason: ALL_IN_OFFER,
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
    checkOrReason: ALL_IN_OFFER,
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
    name: 'unwatched-after-offer: layer f resumes sending during hold',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let sawMic = false;
      let afterMic = 0;
      let bytes = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'tone' && e.viewer === 'ben' && e.from === 'ana') sawMic = true;
          if (sawMic && e.k === 'stats' && e.who === 'ana' && e.dir === 'out' && e.rid === 'f') {
            if (++afterMic >= 3) {
              bytes += 40_000;
              return { ...e, bytes };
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
    name: 'unwatched-after-offer: watched low layer has gap over 1 s',
    which: unwatchedAfterOffer,
    wrong: (() => {
      let sawMic = false;
      let micAt = 0;
      return {
        event(e: RigEvent) {
          if (e.k === 'tone' && e.viewer === 'ben' && e.from === 'ana') {
            if (!sawMic) micAt = e.t;
            sawMic = true;
          }
          if (sawMic && e.k === 'picture' && e.viewer === 'ben' && e.from === 'ana' && e.t >= micAt && e.t <= micAt + 2500) {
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
