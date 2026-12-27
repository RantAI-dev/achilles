/** Broken-server rule table (part 3): many-tracks. */
import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import type { Case } from '../types.ts';
import { manyTracks, manyTracksWith } from '../suite/manyTracks.ts';
import { play, type Wrong } from './call.ts';
import { through } from './wraps.ts';

interface Row {
  name: string;
  which: Case;
  wrong?: Wrong;
  result: 'fail' | 'not-tested' | 'pass';
  checkOrReason: string;
  /** Optional check that `came` does not leak raw SDP text. */
  noSdpInMessage?: boolean;
}

const ALL_IN_OFFERS = 'all requested tracks appear in offers within 5 s, stay in later offers, and take at most 10 offers';

const sdpWith = (
  map: Record<string, string>,
  options: { kind?: string; port?: number; sectionDir?: string; sessionDir?: string; badMid?: string } = {},
): string => {
  const { kind = 'audio', port = 9, sectionDir, sessionDir, badMid } = options;
  const lines = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0'];
  if (sessionDir) lines.push(`a=${sessionDir}`);
  for (const mid of Object.keys(map)) {
    const isBad = badMid === undefined || mid === badMid;
    const mKind = isBad ? kind : 'audio';
    const mPort = isBad ? port : 9;
    const dir = isBad ? sectionDir : 'sendrecv';
    lines.push(`m=${mKind} ${mPort} UDP/TLS/RTP/SAVPF 111`, 'c=IN IP4 10.0.0.1', `a=mid:${mid}`);
    if (dir) lines.push(`a=${dir}`);
  }
  return `${lines.join('\r\n')}\r\n`;
};

const lateOfferWrong = (delayMs: number): Wrong => {
  let full: Record<string, string> | null = null;
  return {
    event(e: RigEvent) {
      if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer' || full !== null) return e;
      const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
      if (Object.keys(map).length !== 60) return e;
      full = { ...map };
      const partial: Record<string, string> = {};
      for (let i = 1; i <= 50; i++) partial[String(i)] = map[String(i)]!;
      return { ...e, detail: { ...e.detail, midToTrackId: partial, sdp: sdpWith(partial) } };
    },
    adds: {
      after: (e) => e.who === 'ana' && e.name === 'signal.offer' && full !== null,
      ms: delayMs,
      what: {
        name: 'signal.offer',
        get detail() {
          const map = full ?? {};
          return { id: 99, midToTrackId: map, sdp: sdpWith(map) };
        },
      },
    },
  };
};

const sdpOfferWrong = (options: Parameters<typeof sdpWith>[1]): Wrong => ({
  event: (e) => {
    if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
    const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
    if (Object.keys(map).length !== 60) return e;
    return { ...e, detail: { ...e.detail, sdp: sdpWith(map, options) } };
  },
});

const ROWS: Row[] = [
  {
    name: 'many-tracks: good server passes',
    which: manyTracks,
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'many-tracks: passes with a server that takes 60 tracks in one order and no more',
    which: through(manyTracks, (stage) => ({
      wired: { ...stage.wired, subscribe: async (who, sids) => void (sids.length <= 60 && (await stage.wired.subscribe(who, sids))) },
    })),
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'many-tracks: fewer than 60 tracks published in setup',
    which: through(manyTracks, (stage) => ({
      wired: { ...stage.wired, senders: () => Promise.resolve() },
    })),
    result: 'not-tested',
    checkOrReason: 'only 0 of 60 tracks were published within 45 s',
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
            if (!called && list.length >= 60) {
              called = true;
              return list;
            }
            return list.slice(0, 40);
          },
        },
      };
    }),
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = { ...((e.detail?.midToTrackId ?? {}) as Record<string, string>) };
        delete map['60'];
        return { ...e, detail: { ...e.detail, midToTrackId: map } };
      },
    },
    result: 'not-tested',
    checkOrReason: 'a sender stopped',
  },
  {
    name: 'many-tracks: a sender stops before the busy wait expires',
    which: through(manyTracksWith(() => 4), (stage) => {
      let calls = 0;
      return {
        host: {
          ...stage.host,
          people: async () => {
            const list = await stage.host.people();
            calls++;
            // Call 1 is setup, call 2 is checkSenders after until; drop on call 3 (after waitFor expires).
            return calls >= 3 ? list.slice(0, 40) : list;
          },
        },
      };
    }),
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = { ...((e.detail?.midToTrackId ?? {}) as Record<string, string>) };
        delete map['60'];
        return { ...e, detail: { ...e.detail, midToTrackId: map } };
      },
    },
    result: 'not-tested',
    checkOrReason: 'a sender stopped',
  },
  {
    name: 'many-tracks: an unreadable message during the hold fails, also when a sender stopped',
    which: through(manyTracks, (stage) => {
      let calls = 0;
      return {
        host: {
          ...stage.host,
          people: async () => {
            const list = await stage.host.people();
            calls++;
            return calls >= 2 ? list.slice(0, 40) : list;
          },
        },
      };
    }),
    wrong: {
      adds: {
        after: (e) => e.who === 'ana' && e.name === 'signal.offer',
        ms: 500,
        what: { name: 'signal.unreadable', detail: { kind: 'text', length: 4 } },
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: a sender stops during hold after all tracks offered',
    which: through(manyTracks, (stage) => {
      let calls = 0;
      return {
        host: {
          ...stage.host,
          people: async () => {
            const list = await stage.host.people();
            calls++;
            return calls >= 2 ? list.slice(0, 40) : list;
          },
        },
      };
    }),
    wrong: {
      adds: {
        after: (e) => e.who === 'ana' && e.name === 'signal.offer' && Object.keys((e.detail?.midToTrackId ?? {}) as object).length === 60,
        ms: 500,
        what: {
          name: 'signal.offer',
          detail: { id: 99, midToTrackId: { '1': 'TR_load_1' }, sdp: sdpWith({ '1': 'TR_load_1' }) },
        },
      },
    },
    result: 'not-tested',
    checkOrReason: 'a sender stopped',
  },
  {
    name: 'many-tracks: offer timestamped inside 5 s but delivered late on a busy machine returns not-tested',
    which: manyTracksWith(() => 4),
    wrong: (() => {
      let full: Record<string, string> | null = null;
      let firstOfferT = 0;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
          if (e.detail?.id === 99 && firstOfferT) return { ...e, t: firstOfferT };
          if (full !== null) return e;
          const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
          if (Object.keys(map).length !== 60) return e;
          full = { ...map };
          firstOfferT = e.t;
          const partial: Record<string, string> = {};
          for (let i = 1; i <= 50; i++) partial[String(i)] = map[String(i)]!;
          return { ...e, detail: { ...e.detail, midToTrackId: partial, sdp: sdpWith(partial) } };
        },
        adds: {
          after: (e) => e.who === 'ana' && e.name === 'signal.offer' && full !== null,
          ms: 8000,
          what: {
            name: 'signal.offer',
            get detail() {
              const map = full ?? {};
              return { id: 99, midToTrackId: map, sdp: sdpWith(map) };
            },
          },
        },
      };
    })(),
    result: 'not-tested',
    checkOrReason: 'complete after 0.00 s on a busy machine',
  },
  {
    name: 'many-tracks: unreadable signal message with late tracks on a busy machine fails',
    which: manyTracksWith(() => 4),
    wrong: (() => {
      const base = lateOfferWrong(8000);
      let injected = false;
      return {
        event(e: RigEvent) {
          if (!injected && e.k === 'state' && e.who === 'ana' && e.name === 'signal.answered') {
            injected = true;
            return { k: 'state', t: e.t, who: 'ana', name: 'signal.unreadable', detail: { kind: 'text', length: 4 } };
          }
          return base.event ? base.event(e) : e;
        },
        adds: base.adds,
      };
    })(),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: a sender returns with a new sid before offer completes',
    which: through(manyTracks, (stage) => {
      let called = false;
      return {
        host: {
          ...stage.host,
          people: async () => {
            const list = await stage.host.people();
            if (!called && list.length >= 60) {
              called = true;
              return list;
            }
            return list.map((p) => ({
              ...p,
              tracks: (p.tracks ?? []).map((t) => (t.sid === 'TR_load_60' ? { ...t, sid: 'TR_load_new_60' } : t)),
            }));
          },
        },
      };
    }),
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = { ...((e.detail?.midToTrackId ?? {}) as Record<string, string>) };
        delete map['60'];
        return { ...e, detail: { ...e.detail, midToTrackId: map } };
      },
    },
    result: 'not-tested',
    checkOrReason: 'a sender stopped',
  },
  {
    name: 'many-tracks: server sends 50 then 60 passes',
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
    name: 'many-tracks: complete at 21 s on a busy machine fails',
    which: manyTracksWith(() => 4),
    wrong: lateOfferWrong(21_000),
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
        delete map['60'];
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
        if (Object.keys(map).length !== 60) return e;
        const next = { ...map, dup: map['1']! };
        return { ...e, detail: { ...e.detail, midToTrackId: next, sdp: sdpWith(next) } };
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
        if (Object.keys(map).length !== 60) return e;
        return { ...e, detail: { ...e.detail, sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\n' } };
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
    noSdpInMessage: true,
  },
  {
    name: 'many-tracks: offer without sdp fails',
    which: manyTracks,
    wrong: {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer') return e;
        const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
        if (Object.keys(map).length !== 60) return e;
        const { sdp: _sdp, ...rest } = e.detail ?? {};
        return { ...e, detail: rest };
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
    noSdpInMessage: true,
  },
  {
    name: 'many-tracks: offer section has port 0 fails',
    which: manyTracks,
    wrong: sdpOfferWrong({ port: 0, sectionDir: 'sendrecv', badMid: '5' }),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
    noSdpInMessage: true,
  },
  {
    name: 'many-tracks: offer section is inactive fails',
    which: manyTracks,
    wrong: sdpOfferWrong({ sectionDir: 'inactive', badMid: '5' }),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
    noSdpInMessage: true,
  },
  {
    name: 'many-tracks: offer section is recvonly fails',
    which: manyTracks,
    wrong: sdpOfferWrong({ sectionDir: 'recvonly', badMid: '5' }),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
    noSdpInMessage: true,
  },
  {
    name: 'many-tracks: offer section is m=video fails',
    which: manyTracks,
    wrong: sdpOfferWrong({ kind: 'video', sectionDir: 'sendrecv', badMid: '5' }),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
    noSdpInMessage: true,
  },
  {
    name: 'many-tracks: session level inactive fails',
    which: manyTracks,
    wrong: sdpOfferWrong({ sessionDir: 'inactive' }),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
    noSdpInMessage: true,
  },
  {
    name: 'many-tracks: offer section with no direction at all passes',
    which: manyTracks,
    wrong: sdpOfferWrong({}),
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'many-tracks: session level sendonly only passes',
    which: manyTracks,
    wrong: sdpOfferWrong({ sessionDir: 'sendonly' }),
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'many-tracks: first offer at 8 s with all 60, busy returns not-tested',
    which: manyTracksWith(() => 4),
    wrong: (() => {
      let full: Record<string, string> | null = null;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer' || full !== null) return e;
          const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
          if (Object.keys(map).length !== 60) return e;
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
              const map = full ?? {};
              return { id: 99, midToTrackId: map, sdp: sdpWith(map) };
            },
          },
        },
      };
    })(),
    result: 'not-tested',
    checkOrReason: 'complete after 8.00 s on a busy machine',
  },
  {
    name: 'many-tracks: first offer at 8 s with all 60, calm fails',
    which: manyTracksWith(() => 1),
    wrong: (() => {
      let full: Record<string, string> | null = null;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer' || full !== null) return e;
          const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
          if (Object.keys(map).length !== 60) return e;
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
              const map = full ?? {};
              return { id: 99, midToTrackId: map, sdp: sdpWith(map) };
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
        if (Object.keys(map).length === 60) return null;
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
        delete map['60'];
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
        after: (e) => e.who === 'ana' && e.name === 'signal.offer' && Object.keys((e.detail?.midToTrackId ?? {}) as object).length === 60,
        ms: 500,
        what: {
          name: 'signal.offer',
          detail: { id: 99, midToTrackId: { '1': 'TR_load_1' }, sdp: sdpWith({ '1': 'TR_load_1' }) },
        },
      },
    },
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
  {
    name: 'many-tracks: offer drops a track on a busy machine fails',
    which: manyTracksWith(() => 4),
    wrong: (() => {
      let full: Record<string, string> | null = null;
      let sentDrop = false;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.offer' || full !== null) return e;
          const map = (e.detail?.midToTrackId ?? {}) as Record<string, string>;
          if (Object.keys(map).length !== 60) return e;
          full = { ...map };
          const partial: Record<string, string> = {};
          for (let i = 1; i <= 50; i++) partial[String(i)] = map[String(i)]!;
          return { ...e, detail: { ...e.detail, midToTrackId: partial } };
        },
        adds: {
          after: (e) => {
            if (sentDrop || e.who !== 'ana' || e.name !== 'signal.offer' || full === null) return false;
            sentDrop = true;
            return true;
          },
          ms: 500,
          what: {
            name: 'signal.offer',
            get detail() {
              const dropped: Record<string, string> = {};
              for (let i = 1; i <= 49; i++) dropped[String(i)] = full![String(i)]!;
              return { id: 98, midToTrackId: dropped, sdp: sdpWith(dropped) };
            },
          },
        },
      };
    })(),
    result: 'fail',
    checkOrReason: ALL_IN_OFFERS,
  },
];

for (const row of ROWS) {
  test(row.name, async () => {
    const out = await play(row.which, row.wrong);
    expect(out.result).toBe(row.result);
    if (row.result === 'fail') expect(out.check).toBe(row.checkOrReason);
    if (row.result === 'not-tested') expect(out.reason).toBe(row.checkOrReason);
    if (row.noSdpInMessage) {
      expect(out.came ?? '').not.toContain('v=0');
      expect(out.came ?? '').not.toContain('10.0.0.1');
    }
  });
}
