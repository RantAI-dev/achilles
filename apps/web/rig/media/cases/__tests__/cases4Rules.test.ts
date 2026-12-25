/** Broken-server rule table (part 1): subscribe-with-settings, first-message, track-facts. */
import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import type { Case } from '../types.ts';
import { firstMessage } from '../suite/firstMessage.ts';
import { subscribeWithSettings } from '../suite/subscribeWithSettings.ts';
import { trackFacts } from '../suite/trackFacts.ts';
import { play, type Wrong } from './call.ts';
import { looks, patchParticipants, tells } from './wraps.ts';

interface Row {
  name: string;
  which: Case;
  wrong?: Wrong;
  result: 'fail' | 'not-tested' | 'pass';
  checkOrReason: string;
}

const WIRE_ONCE = 'cleo gets ana camera once per offer after subscribing with settings';
const FITS_SETTINGS = 'ben receives ana camera at 180 lines';
const BEN_ONCE = 'ben gets ana camera once';
const FIRST_ARRIVES = 'ben receives the message sent right after join once within 5 s';
const HELD_ARRIVES = 'cleo receives the reliable messages sent while her connection was held, once and in order';
const SAME_SHAPE = 'early update and late join answer report the same track facts';
const MATCHES_EXPECTED = 'camera and shared screen match the expected LiveKit track shapes';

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
    name: 'subscribe-with-settings: second offer with same track once passes',
    which: subscribeWithSettings,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'signal.offer' && Object.keys((e.detail?.midToTrackId ?? {}) as object).length > 0,
        ms: 500,
      },
    },
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'subscribe-with-settings: second offer about 1 s later has track twice',
    which: subscribeWithSettings,
    wrong: (() => {
      let sid = '';
      return {
        event(e: RigEvent) {
          if (e.k === 'state' && e.who === 'cleo' && e.name === 'signal.offer') {
            const first = Object.values((e.detail?.midToTrackId ?? {}) as Record<string, string>)[0];
            if (first) sid = first;
          }
          return e;
        },
        adds: {
          after: (e) => e.who === 'cleo' && e.name === 'signal.offer' && sid !== '',
          ms: 1000,
          what: {
            name: 'signal.offer',
            get detail() {
              return { id: 99, midToTrackId: { '1': sid, dup: sid } };
            },
          },
        },
      };
    })(),
    result: 'fail',
    checkOrReason: WIRE_ONCE,
  },
  {
    name: 'subscribe-with-settings: offer contains track twice fails',
    which: subscribeWithSettings,
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'cleo' || e.name !== 'signal.offer') return e;
        const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
        const firstSid = Object.values(map)[0];
        return firstSid ? { ...e, detail: { ...e.detail, midToTrackId: { ...map, dup: firstSid } } } : e;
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
    name: 'subscribe-with-settings: ben never subscribes',
    which: tells(subscribeWithSettings, (tell, who, name, needs) =>
      who === 'ben' && name === 'subscribe' ? Promise.resolve(null) : tell(who, name, needs)),
    result: 'fail',
    checkOrReason: 'ben sees ana camera',
  },
  {
    name: 'subscribe-with-settings: ben starts at 180 then rises to 360 after 2 s',
    which: subscribeWithSettings,
    wrong: (() => {
      let first180At = 0;
      return {
        event(e: RigEvent) {
          if (e.k !== 'picture' || e.viewer !== 'ben' || e.from !== 'ana') return e;
          if (!first180At && e.height === 180) first180At = e.t;
          if (first180At && e.t >= first180At + 2000) return { ...e, width: 640, height: 360 };
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: FITS_SETTINGS,
  },
  {
    name: 'subscribe-with-settings: ben gets 360 then switches to 180 after 3 s passes',
    which: subscribeWithSettings,
    wrong: (() => {
      let firstAt = 0;
      return {
        event(e: RigEvent) {
          if (e.k !== 'picture' || e.viewer !== 'ben' || e.from !== 'ana') return e;
          if (!firstAt) firstAt = e.t;
          if (e.t < firstAt + 3000) return { ...e, width: 640, height: 360 };
          return e;
        },
      };
    })(),
    result: 'pass',
    checkOrReason: '',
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
    name: 'first-message: cleo held no offer',
    which: firstMessage,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'held' ? null : e),
    },
    result: 'not-tested',
    checkOrReason: 'cleo held no offer',
  },
  {
    name: 'first-message: cleo offer released before all five sent',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'held',
        ms: 200,
        what: { who: 'cleo', name: 'released', detail: { what: 'offer' } },
      },
    },
    result: 'not-tested',
    checkOrReason: 'held offer released before all five messages were sent',
  },
  {
    name: 'first-message: cleo connected before held offer was released',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'held',
        ms: 7000,
        what: { who: 'cleo', name: 'connected' },
      },
    },
    result: 'not-tested',
    checkOrReason: 'cleo connected before held offer was released',
  },
  {
    name: 'first-message: cleo received data before held offer was released',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'held',
        ms: 200,
        what: { who: 'cleo', name: 'data', detail: { topic: 'during-hold', text: 'm-1' } },
      },
    },
    result: 'not-tested',
    checkOrReason: 'cleo received data before held offer was released',
  },
  {
    name: 'first-message: cleo offer never released',
    which: firstMessage,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'released' ? null : e),
    },
    result: 'not-tested',
    checkOrReason: 'cleo never released the held offer',
  },
  {
    name: 'first-message: cleo never connected after offer release',
    which: firstMessage,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'connected' ? null : e),
    },
    result: 'fail',
    checkOrReason: 'cleo connects after held offer is released',
  },
  {
    name: 'first-message: ben receives wrong text for first message',
    which: firstMessage,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'ben' && e.name === 'data' && e.detail?.topic === 'first'
        ? { ...e, detail: { ...e.detail, text: 'wrong-text' } }
        : e),
    },
    result: 'fail',
    checkOrReason: FIRST_ARRIVES,
  },
  {
    name: 'first-message: cleo receives an extra sixth held message',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'data' && e.detail?.topic === 'during-hold' && e.detail?.text === 'm-5',
        ms: 100,
        what: { who: 'cleo', name: 'data', detail: { topic: 'during-hold', text: 'm-6' } },
      },
    },
    result: 'fail',
    checkOrReason: HELD_ARRIVES,
  },
  {
    name: 'first-message: cleo never receives the last held message',
    which: firstMessage,
    wrong: { event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'data' && e.detail?.text === 'm-5' ? null : e) },
    result: 'fail',
    checkOrReason: HELD_ARRIVES,
  },
  {
    name: 'first-message: cleo receives duplicate over 1 s after five messages',
    which: firstMessage,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'data' && e.detail?.topic === 'during-hold' && e.detail?.text === 'm-5',
        ms: 1200,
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
    name: 'track-facts: empty browser name is not tested',
    which: trackFacts,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'ana' && e.name === 'page' ? { ...e, detail: { agent: '' } } : e),
    },
    result: 'not-tested',
    checkOrReason: 'browser name was empty',
  },
  {
    name: 'track-facts: Firefox is not tested',
    which: trackFacts,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'ana' && e.name === 'page'
        ? { ...e, detail: { agent: 'Mozilla/5.0 Gecko/20100101 Firefox/162.0' } }
        : e),
    },
    result: 'not-tested',
    checkOrReason: 'the expected values are those of Chrome, Firefox sends other layers',
  },
  {
    name: 'track-facts: first update without mid then second complete 1 s later passes',
    which: trackFacts,
    wrong: (() => {
      let sawBoth = false;
      let savedComplete: Record<string, unknown>[] | null = null;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ben' || e.name !== 'signal.update') return e;
          const ps = (e.detail?.participants ?? []) as { identity: string; tracks: Record<string, unknown>[] }[];
          const ana = ps.find((p) => p.identity === 'ana');
          if (sawBoth || !ana || ana.tracks.length < 2) return e;
          sawBoth = true;
          savedComplete = ana.tracks;
          return {
            ...e,
            detail: {
              ...e.detail,
              participants: ps.map((p) =>
                p.identity === 'ana'
                  ? { ...p, tracks: p.tracks.map((t) => ({ ...t, mid: '' })) }
                  : p),
            },
          };
        },
        adds: {
          after: (e) => e.who === 'ben' && e.name === 'signal.update' && sawBoth && savedComplete !== null,
          ms: 1000,
          what: {
            who: 'ben',
            name: 'signal.update',
            get detail() {
              return { participants: [{ identity: 'ana', sid: 'PA_ana', state: 'ACTIVE', tracks: savedComplete ?? [] }] };
            },
          },
        },
      };
    })(),
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'track-facts: server lists layers high to low passes',
    which: trackFacts,
    wrong: {
      event: (e) => mutateBothTracks(e, (t) => ({
        ...t,
        layers: [...((t.layers ?? []) as Record<string, unknown>[])].reverse(),
        codecs: ((t.codecs ?? []) as Record<string, unknown>[]).map((c) => ({
          ...c,
          layers: [...((c.layers ?? []) as Record<string, unknown>[])].reverse(),
        })),
      })),
    },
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
  {
    name: 'track-facts: ben sees duplicate camera for ana in early update',
    which: trackFacts,
    wrong: {
      event: (e) => patchParticipants(e, 'ben', 'signal.update', (list) =>
        list.map((p) => {
          if (p.identity !== 'ana') return p;
          const tracks = (p.tracks ?? []) as Record<string, unknown>[];
          const cam = tracks.find((t) => t.source === 'CAMERA');
          if (!cam || tracks.length < 2) return p;
          return { ...p, tracks: [{ ...cam, sid: 'TR_ghost_cam', simulcast: false }, ...tracks] };
        })),
    },
    result: 'fail',
    checkOrReason: 'ben receives both tracks of ana in updates',
  },
  {
    name: 'track-facts: cleo sees duplicate camera for ana in late join answer',
    which: trackFacts,
    wrong: {
      event: (e) => patchParticipants(e, 'cleo', 'signal.join', (list) =>
        list.map((p) => {
          if (p.identity !== 'ana') return p;
          const tracks = (p.tracks ?? []) as Record<string, unknown>[];
          const cam = tracks.find((t) => t.source === 'CAMERA');
          if (!cam || tracks.length < 2) return p;
          return { ...p, tracks: [{ ...cam, sid: 'TR_ghost_cam', simulcast: false }, ...tracks] };
        })),
    },
    result: 'fail',
    checkOrReason: 'cleo receives both tracks in her join answer',
  },
  {
    name: 'track-facts: ben sees two cameras and no screen in early update',
    which: trackFacts,
    wrong: {
      event: (e) => patchParticipants(e, 'ben', 'signal.update', (list) =>
        list.map((p) => {
          if (p.identity !== 'ana') return p;
          const tracks = (p.tracks ?? []) as Record<string, unknown>[];
          const cam = tracks.find((t) => t.source === 'CAMERA');
          if (!cam || tracks.length < 2) return p;
          return { ...p, tracks: [cam, { ...cam, sid: 'TR_cam_2' }] };
        })),
    },
    result: 'fail',
    checkOrReason: 'ben receives both tracks of ana in updates',
  },
  {
    name: 'track-facts: ben sees two screens and no camera in early update',
    which: trackFacts,
    wrong: {
      event: (e) => patchParticipants(e, 'ben', 'signal.update', (list) =>
        list.map((p) => {
          if (p.identity !== 'ana') return p;
          const tracks = (p.tracks ?? []) as Record<string, unknown>[];
          const screen = tracks.find((t) => t.source === 'SCREEN_SHARE');
          if (!screen || tracks.length < 2) return p;
          return { ...p, tracks: [screen, { ...screen, sid: 'TR_scr_2' }] };
        })),
    },
    result: 'fail',
    checkOrReason: 'ben receives both tracks of ana in updates',
  },
  {
    name: 'track-facts: cleo sees two cameras and no screen in late join answer',
    which: trackFacts,
    wrong: {
      event: (e) => patchParticipants(e, 'cleo', 'signal.join', (list) =>
        list.map((p) => {
          if (p.identity !== 'ana') return p;
          const tracks = (p.tracks ?? []) as Record<string, unknown>[];
          const cam = tracks.find((t) => t.source === 'CAMERA');
          if (!cam || tracks.length < 2) return p;
          return { ...p, tracks: [cam, { ...cam, sid: 'TR_cam_2' }] };
        })),
    },
    result: 'fail',
    checkOrReason: 'cleo receives both tracks in her join answer',
  },
  {
    name: 'track-facts: cleo sees two screens and no camera in late join answer',
    which: trackFacts,
    wrong: {
      event: (e) => patchParticipants(e, 'cleo', 'signal.join', (list) =>
        list.map((p) => {
          if (p.identity !== 'ana') return p;
          const tracks = (p.tracks ?? []) as Record<string, unknown>[];
          const screen = tracks.find((t) => t.source === 'SCREEN_SHARE');
          if (!screen || tracks.length < 2) return p;
          return { ...p, tracks: [screen, { ...screen, sid: 'TR_scr_2' }] };
        })),
    },
    result: 'fail',
    checkOrReason: 'cleo receives both tracks in her join answer',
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
