/** Table of broken-server rules and proofs for eight of the cases. */
import { expect, test } from 'bun:test';
import type { Commands, PersonView } from '../../driver/protocol.ts';
import type { RigEvent } from '../../types.ts';
import type { Case, Stage } from '../types.ts';
import { lastWord } from '../suite/lastWord.ts';
import { leftWhileAway } from '../suite/leftWhileAway.ts';
import { metadataFromToken } from '../suite/metadataFromToken.ts';
import { mutedFromTheStart } from '../suite/mutedFromTheStart.ts';
import { publishAgain } from '../suite/publishAgain.ts';
import { resumeFirstWord } from '../suite/resumeFirstWord.ts';
import { roomEnds } from '../suite/roomEnds.ts';
import { subscribeRounds } from '../suite/subscribeRounds.ts';
import { play, type Wrong } from './call.ts';

const through = (which: Case, wrap: (stage: Stage) => Partial<Stage>): Case => ({
  ...which,
  run: (stage) => which.run({ ...stage, ...wrap(stage) }),
});

type AnyTell = (who: string, name: string, needs: Record<string, unknown>) => Promise<unknown>;

/** The case with somebody between it and the pages. */
const tells = (which: Case, instead: (tell: AnyTell, ...asked: Parameters<AnyTell>) => Promise<unknown>): Case =>
  through(which, (stage) => ({ tell: ((...asked) => instead(stage.tell as AnyTell, ...asked)) as AnyTell as Stage['tell'] }));

type View = Commands['look']['gives'];

/** What this person sees is changed. `nth` counts the looks from 1. */
const looks = (which: Case, person: string, change: (view: View, nth: number) => View): Case => {
  let nth = 0;
  return tells(which, async (tell, who, name, needs) => {
    const out = await tell(who, name, needs);
    return who === person && name === 'look' ? change(out as View, ++nth) : out;
  });
};

/** The camera of ana looks unmuted. */
const unmuted = (view: View): View => ({
  ...view,
  others: view.others.map((p) =>
    (p.identity === 'ana' ? { ...p, tracks: p.tracks.map((t) => (t.source === 'camera' ? { ...t, muted: false } : t)) } : p)),
});

const patchParticipants = (
  e: RigEvent,
  who: string,
  eventName: 'signal.update' | 'signal.join',
  fn: (list: Record<string, unknown>[]) => Record<string, unknown>[],
): RigEvent => {
  if (e.k !== 'state' || e.who !== who || e.name !== eventName) return e;
  if (eventName === 'signal.update') {
    return { ...e, detail: { ...e.detail, participants: fn((e.detail?.participants ?? []) as Record<string, unknown>[]) } };
  }
  return { ...e, detail: { ...e.detail, otherParticipants: fn((e.detail?.otherParticipants ?? []) as Record<string, unknown>[]) } };
};

interface Row {
  name: string;
  which: Case;
  wrong?: Wrong;
  result: 'fail' | 'not-tested' | 'pass';
  checkOrReason: string;
}

const RESUME_CHANGES = 'the mute, metadata change and new person follow it, newest state stays last, and cleo connects once';
const LEFT_CHECK = 'after resume ben is told cleo left and nobody who left stays in the list';
const END_WINDOW = 'the room disappears between 1 s before and 10 s after its departure time';
const LIVE_CALLS = 'GetParticipant and ListParticipants succeed for a live room';
const GONE_CALLS = 'GetParticipant and ListParticipants return LiveKit status and code for ended and unknown rooms';
const SUB_ROUNDS_SIGNAL = 'ben kept the signal connection through all 50 rounds';
const SUB_ROUNDS_PERM = 'after rapid rounds a permission change arrives';
const MUTED_ALL = 'ben and late joiner cleo both see ana camera and microphone as muted';
const QUICK_MUTE = 'a mute sent immediately after publishing is not lost';

const ROWS: Row[] = [
  // resume-first-word rules + Proof B
  {
    name: 'resume-first-word: ana mic not muted',
    which: resumeFirstWord,
    wrong: {
      event: (e) => patchParticipants(e, 'ben', 'signal.update', (list) =>
        list.map((p) => (p.identity === 'ana'
          ? { ...p, tracks: ((p.tracks ?? []) as Record<string, unknown>[]).map((t) => (t.source === 'MICROPHONE' ? { ...t, muted: false } : t)) }
          : p))),
    },
    result: 'fail',
    checkOrReason: RESUME_CHANGES,
  },
  {
    name: 'resume-first-word: ana metadata stale',
    which: resumeFirstWord,
    wrong: {
      event: (e) => patchParticipants(e, 'ben', 'signal.update', (list) =>
        list.map((p) => (p.identity === 'ana' && p.metadata === 'second' ? { ...p, metadata: 'first' } : p))),
    },
    result: 'fail',
    checkOrReason: RESUME_CHANGES,
  },
  {
    name: 'resume-first-word: cleo is not announced after the resume',
    which: resumeFirstWord,
    wrong: { event: (e) => patchParticipants(e, 'ben', 'signal.update', (list) => list.filter((p) => p.identity !== 'cleo')) },
    result: 'fail',
    checkOrReason: RESUME_CHANGES,
  },
  {
    name: 'resume-first-word: cleo connects twice',
    which: resumeFirstWord,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'participantConnected' && e.detail?.person === 'cleo',
        ms: 200,
      },
    },
    result: 'fail',
    checkOrReason: RESUME_CHANGES,
  },
  {
    name: 'resume-first-word (B): stale update 500 ms after reconnect',
    which: resumeFirstWord,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'signal.reconnect',
        ms: 500,
        what: { name: 'signal.update', detail: { participants: [{ identity: 'ana', state: 'ACTIVE', metadata: 'first', tracks: [] }] } },
      },
    },
    result: 'fail',
    checkOrReason: RESUME_CHANGES,
  },
  // left-while-away rules + Proof C
  {
    name: 'left-while-away: cleo stays in ben list via active re-add',
    which: leftWhileAway,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'signal.update' && JSON.stringify(e.detail).includes('DISCONNECTED'),
        ms: 100,
        what: { name: 'signal.update', detail: { participants: [{ identity: 'cleo', state: 'ACTIVE', tracks: [] }] } },
      },
    },
    result: 'fail',
    checkOrReason: LEFT_CHECK,
  },
  {
    name: 'left-while-away: cleo remains in ben look()',
    which: looks(leftWhileAway, 'ben', (view) => ({ ...view, others: [{ identity: 'cleo', sid: 'PA_stale', tracks: [] }] })),
    result: 'fail',
    checkOrReason: 'ben room view no longer lists cleo',
  },
  {
    name: 'left-while-away (C): ben resumes before cleo leaves',
    which: tells(leftWhileAway, async (tell, who, name, needs) => {
      const out = await tell(who, name, needs);
      if (name === 'holdSignal' && needs.on) await tell(who, name, { on: false });
      return out;
    }),
    result: 'not-tested',
    checkOrReason: 'ben reconnected before cleo left',
  },
  {
    name: 'left-while-away: signal hold never in force',
    which: leftWhileAway,
    wrong: { event: (e) => (e.k === 'state' && e.name === 'signalHeld' ? null : e) },
    result: 'not-tested',
    checkOrReason: 'signal hold was never in force',
  },
  {
    name: 'left-while-away: ben comes back with a new join instead of resume',
    which: leftWhileAway,
    wrong: {
      event: (e) => (e.k === 'state' && e.who === 'ben' && e.name === 'signal.reconnect' ? { ...e, name: 'signal.join', detail: { otherParticipants: [] } } : e),
    },
    result: 'not-tested',
    checkOrReason: 'ben came back with a new join instead of a resume',
  },
  {
    name: 'left-while-away: told that cleo left only before the resume is answered',
    which: leftWhileAway,
    wrong: (() => {
      let answered = false;
      return {
        updateBeforeReconnect: true,
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ben') return e;
          if (e.name === 'signal.reconnect') answered = true;
          return answered && e.name === 'signal.update' ? null : e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: LEFT_CHECK,
  },
  {
    name: 'left-while-away: told 3 s after the resume passes',
    which: leftWhileAway,
    wrong: (() => {
      const left = (e: RigEvent) =>
        e.k === 'state' && e.who === 'ben' && e.name === 'signal.update' && JSON.stringify(e.detail).includes('DISCONNECTED');
      let held = 0;
      return { event: (e: RigEvent) => (left(e) && ++held === 1 ? null : e), adds: { after: left, ms: 3000 } };
    })(),
    result: 'pass',
    checkOrReason: '',
  },
  // last-word
  {
    name: 'last-word: dan missing leave on room delete',
    which: lastWord,
    wrong: { event: (e) => (e.k === 'state' && e.who === 'dan' && e.name === 'signal.leave' ? null : e) },
    result: 'fail',
    checkOrReason: 'the client in a deleted room gets leave with ROOM_DELETED and DISCONNECT before close',
  },
  // metadata-from-token + Proof E
  {
    name: 'metadata-from-token: name missing',
    which: metadataFromToken,
    wrong: {
      event: (e) => patchParticipants(e, 'ana', 'signal.update', (list) =>
        list.map((p) => (p.identity === 'ben' ? { ...p, name: '' } : p))),
    },
    result: 'fail',
    checkOrReason: 'ana is told about ben with name, metadata and attributes',
  },
  {
    name: 'metadata-from-token (E): later update wipes metadata',
    which: metadataFromToken,
    wrong: {
      adds: {
        after: (e) => e.who === 'ana' && e.name === 'signal.update' && JSON.stringify(e.detail).includes('"ben"'),
        ms: 100,
        what: { name: 'signal.update', detail: { participants: [{ identity: 'ben', state: 'ACTIVE', name: '', metadata: '', attributes: {}, tracks: [] }] } },
      },
    },
    result: 'fail',
    checkOrReason: 'ana is told about ben with name, metadata and attributes',
  },
  {
    name: 'metadata-from-token: later update to the late joiner wipes metadata',
    which: metadataFromToken,
    wrong: {
      adds: {
        after: (e) => e.who === 'cleo' && e.name === 'signal.join',
        ms: 1000,
        what: { name: 'signal.update', detail: { participants: [{ identity: 'ben', state: 'ACTIVE', name: '', metadata: '', attributes: {}, tracks: [] }] } },
      },
    },
    result: 'fail',
    checkOrReason: 'cleo sees ben with name, metadata and attributes in her join answer',
  },
  {
    name: 'metadata-from-token: news of ben sent on a beat of 3 s passes',
    which: metadataFromToken,
    wrong: (() => {
      const ofBen = (e: RigEvent) =>
        e.k === 'state' && e.who === 'ana' && e.name === 'signal.update' && JSON.stringify(e.detail).includes('"ben"');
      let held = 0;
      return {
        event: (e: RigEvent) => (ofBen(e) && ++held === 1 ? null : e),
        adds: { after: ofBen, ms: 3100 },
      };
    })(),
    result: 'pass',
    checkOrReason: '',
  },
  // room-ends rules + whole-second truncation
  {
    name: 'room-ends: live ListParticipants wrong count',
    which: roomEnds,
    wrong: {
      service: (method, reply, body) =>
        method === 'ListParticipants' && body.room === 'room-ends-live' ? { status: 200, body: { participants: [] } } : reply,
    },
    result: 'fail',
    checkOrReason: LIVE_CALLS,
  },
  {
    name: 'room-ends: live GetParticipant fails',
    which: roomEnds,
    wrong: {
      service: (method, reply, body) =>
        method === 'GetParticipant' && body.room === 'room-ends-live' ? { status: 500, body: { code: 'internal' } } : reply,
    },
    result: 'fail',
    checkOrReason: LIVE_CALLS,
  },
  {
    name: 'room-ends: gone ListParticipants non-empty',
    which: roomEnds,
    wrong: {
      service: (method, reply, body) =>
        method === 'ListParticipants' && body.room === 'room-ends' ? { status: 200, body: { participants: [{ identity: 'ana' }] } } : reply,
    },
    result: 'fail',
    checkOrReason: GONE_CALLS,
  },
  {
    name: 'room-ends: ends 1 s early (worst whole-second phase) passes',
    which: roomEnds,
    wrong: { roomEndsAfterMs: 19_000 },
    result: 'pass',
    checkOrReason: '',
  },
  {
    name: 'room-ends: ends 2 s early fails window check',
    which: roomEnds,
    wrong: { roomEndsAfterMs: 18_000 },
    result: 'fail',
    checkOrReason: END_WINDOW,
  },
  // subscribe-rounds + Proofs A1, A2
  {
    name: 'subscribe-rounds (A1): nothing told after round 1',
    which: subscribeRounds,
    wrong: (() => {
      let off = 0;
      let on = 0;
      return {
        event(e: RigEvent) {
          if (e.k !== 'state' || e.who !== 'ben') return e;
          if (e.name === 'trackUnsubscribed') return ++off > 1 ? null : e;
          if (e.name === 'trackSubscribed') return ++on > 2 ? null : e;
          return e;
        },
      };
    })(),
    result: 'fail',
    checkOrReason: 'the step can be made',
  },
  {
    name: 'subscribe-rounds (A2): last rapid subscribe lost',
    which: tells(subscribeRounds, (() => {
      let n = 0;
      return (tell, who, name, needs) =>
        name === 'subscribe' && needs.on && ++n === 70 ? Promise.resolve(null) : tell(who, name, needs);
    })()),
    result: 'fail',
    checkOrReason: 'ben still receives ana camera after rapid rounds',
  },
  {
    name: 'subscribe-rounds: signal reconnects during rounds',
    which: subscribeRounds,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'trackUnsubscribed',
        ms: 10,
        what: { who: 'ben', name: 'signalReconnecting' },
      },
    },
    result: 'fail',
    checkOrReason: SUB_ROUNDS_SIGNAL,
  },
  {
    name: 'subscribe-rounds: permission change missing',
    which: subscribeRounds,
    wrong: { event: (e) => (e.k === 'state' && e.name === 'permissionsChanged' ? null : e) },
    result: 'fail',
    checkOrReason: SUB_ROUNDS_PERM,
  },
  // publish-again rules + Proof D
  {
    name: 'publish-again: old track kept by viewer',
    which: looks(publishAgain, 'ben', (view) => ({
      ...view,
      others: view.others.map((p) =>
        (p.identity === 'ana' ? { ...p, tracks: [...p.tracks, { source: 'camera', sid: 'TR_old', muted: false }] } : p)),
    })),
    result: 'fail',
    checkOrReason: 'round 1: nobody keeps the old track and ana sid is unchanged',
  },
  {
    name: 'publish-again: old track kept after the race',
    which: looks(publishAgain, 'ben', (view, nth) => (nth <= 5 ? view : {
      ...view,
      others: view.others.map((p) =>
        (p.identity === 'ana' ? { ...p, tracks: [...p.tracks, { source: 'camera', sid: 'TR_old', muted: false }] } : p)),
    })),
    result: 'fail',
    checkOrReason: 'after the race nobody keeps the old track',
  },
  {
    name: 'publish-again: the camera keeps its track id',
    which: tells(publishAgain, async (tell, who, name, needs) => {
      const out = await tell(who, name, needs);
      if (name === 'publish' && needs.source === 'camera') return { ...(out as object), trackId: 'TR_same' };
      if (name !== 'look') return out;
      const same = (p: PersonView) => ({ ...p, tracks: p.tracks.map((t) => (t.source === 'camera' ? { ...t, sid: 'TR_same' } : t)) });
      const view = out as View;
      return { ...view, me: same(view.me), others: view.others.map(same) };
    }),
    wrong: {
      event: (e) => (e.k === 'state' && e.name === 'trackSubscribed' && e.detail?.source === 'camera'
        ? { ...e, detail: { ...e.detail, track: 'TR_same' } } : e),
    },
    result: 'fail',
    checkOrReason: 'round 1: nobody keeps the old track and ana sid is unchanged',
  },
  {
    name: 'publish-again: ana sid changes on republish',
    which: looks(publishAgain, 'ana', (view, nth) => (nth < 2 ? view : { ...view, me: { ...view.me, sid: 'PA_changed' } })),
    result: 'fail',
    checkOrReason: 'round 1: nobody keeps the old track and ana sid is unchanged',
  },
  {
    name: 'publish-again (D): racing subscribe lost to unpublish',
    which: tells(publishAgain, (tell, who, name, needs) =>
      (who === 'ben' && name === 'subscribe' && needs.on ? Promise.reject(new Error('ana does not publish camera')) : tell(who, name, needs))),
    result: 'not-tested',
    checkOrReason: 'ben subscribe reached the page after ana unpublished camera',
  },
  {
    name: 'publish-again: unexpected subscribe error fails case',
    which: tells(publishAgain, (tell, who, name, needs) =>
      (who === 'ben' && name === 'subscribe' && needs.on ? Promise.reject(new Error('boom')) : tell(who, name, needs))),
    result: 'fail',
    checkOrReason: 'the step can be made',
  },
  // muted-from-the-start rules + Proof F
  {
    name: 'muted-from-the-start: media leaks while muted',
    which: mutedFromTheStart,
    wrong: {
      adds: {
        after: (e) => e.who === 'ana' && e.name === 'participantConnected' && e.detail?.person === 'cleo',
        ms: 500,
        what: { k: 'picture', viewer: 'ben', from: 'ana', source: 'camera', stamp: 50_000, saw: 1, width: 640, height: 360 },
      },
    },
    result: 'fail',
    checkOrReason: 'no media leaks while published muted',
  },
  {
    name: 'muted-from-the-start: late joiner sees unmuted',
    which: looks(mutedFromTheStart, 'cleo', unmuted),
    result: 'fail',
    checkOrReason: MUTED_ALL,
  },
  {
    name: 'muted-from-the-start: published muted is taken back without a word',
    which: looks(mutedFromTheStart, 'ben', (view, nth) => (nth < 2 ? view : unmuted(view))),
    result: 'fail',
    checkOrReason: MUTED_ALL,
  },
  {
    name: 'muted-from-the-start: quick mute is taken back without a word',
    which: looks(mutedFromTheStart, 'ben', (view, nth) => (nth < 4 ? view : unmuted(view))),
    result: 'fail',
    checkOrReason: QUICK_MUTE,
  },
  {
    name: 'muted-from-the-start: quality turns poor some seconds after the quick mute',
    which: mutedFromTheStart,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'trackMuted' && e.detail?.person === 'ana' && e.detail?.source === 'camera',
        ms: 3500,
        what: { name: 'quality', detail: { person: 'ana', quality: 'poor' } },
      },
    },
    result: 'fail',
    checkOrReason: 'ana connection quality is never poor or lost',
  },
  {
    name: 'muted-from-the-start: quick mute over 100 ms returns not-tested',
    which: through(mutedFromTheStart, (stage) => {
      let ticks = 0;
      return { now: () => (ticks++ <= 1 ? 1000 : 1200) };
    }),
    result: 'not-tested',
    checkOrReason: 'quick mute took 200 ms after publish (limit 100 ms)',
  },
  {
    name: 'muted-from-the-start (F): viewer told trackUnmuted 800 ms after quick mute',
    which: mutedFromTheStart,
    wrong: {
      adds: {
        after: (e) => e.who === 'ben' && e.name === 'trackMuted' && e.detail?.person === 'ana' && e.detail?.source === 'camera',
        ms: 800,
        what: { who: 'ben', name: 'trackUnmuted', detail: { person: 'ana', source: 'camera' } },
      },
    },
    result: 'fail',
    checkOrReason: QUICK_MUTE,
  },
  {
    name: 'muted-from-the-start: viewer told trackUnmuted 800 ms after publish muted',
    which: mutedFromTheStart,
    wrong: {
      adds: {
        after: (e) => e.who === 'ana' && e.name === 'participantConnected' && e.detail?.person === 'cleo',
        ms: 800,
        what: { who: 'ben', name: 'trackUnmuted', detail: { person: 'ana', source: 'camera' } },
      },
    },
    result: 'fail',
    checkOrReason: MUTED_ALL,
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
