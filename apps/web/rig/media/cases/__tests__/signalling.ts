/** The part of the made-up server that speaks with people without a browser, and with the host that asks for lists. */
import type { Source, StateEvent } from '../../types.ts';
import { isPicture } from '../../signal/people.ts';
import type { Address } from '../../wire/protocol.ts';

export const SERVER = '10.0.0.1';
/** How long an empty room stays in the list. */
const DEPARTURE_S = 20;
const PING_S = 5;
const RIGHTS = { canSubscribe: true, canPublish: true, canPublishData: true };

export interface Track {
  sid: string;
  muted?: boolean;
}

export interface Wired {
  address: Address;
  holds: boolean;
  rights: typeof RIGHTS;
  /** The offer that waits for an answer, and whether something changed since. */
  open: number | null;
  again: boolean;
  wants: Set<string>;
  autoSubscribe?: boolean;
  /** True while the signal socket is dropped waiting for a resume. */
  dropped?: boolean;
  /** Pending participant updates buffered while dropped, newest state per identity. */
  pending?: Map<string, Record<string, unknown>>;
}

export interface Member {
  name: string;
  identity?: string;
  sid: string;
  room: string | null;
  displayName?: string;
  metadata?: string;
  attributes?: Record<string, string>;
  tracks: Map<Source, Track>;
  wired?: Wired;
}

export interface Reply {
  status: number;
  body: unknown;
}

export interface WrongSignals {
  /** Another answer to the host. */
  service?(method: string, reply: Reply, body: Record<string, unknown>): Reply;
  /** Offers again although the last offer has no answer. */
  offersAgain?: boolean;
  /** An answer that comes late is as good as none. */
  ignoresAnswers?: boolean;
  /** Delivers a buffered update before ReconnectResponse on resume. */
  updateBeforeReconnect?: boolean;
  /** Delivers stale duplicate updates on resume. */
  duplicateUpdatesOnResume?: boolean;
  /** Drops a departure update that happened while the peer was away. */
  losesLeaveWhileAway?: boolean;
  /** Simulates SDP growth across subscribe rounds. */
  sdpGrows?: boolean;
  /** Adds this many bytes per subscribe round without adding sections. */
  sdpBytesPerRound?: number;
  /** Drops every trackUnsubscribed event. */
  dropUnsubscribe?: boolean;
  /** Ignores the mute sent right after republishing camera. */
  losesQuickMute?: boolean;
  /** Omits quality events so missing quality can be tested. */
  noQuality?: boolean;
  /** Overrides how long an empty room stays listed (in ms). */
  roomEndsAfterMs?: number;
  /** Splits a bulk subscription across more than 10 offers. */
  oneByOneOffers?: boolean;
}

// Duplicated intentionally from trackFacts.ts so a mistake in the case does not mend its own test.
const EXPECTED_CAMERA = {
  width: 1280,
  height: 720,
  simulcast: true,
  mid: '1',
  stream: 'camera',
  layers: [
    { quality: 'LOW', width: 320, height: 180, bitrate: 160000, spatialLayer: 0, rid: 'q' },
    { quality: 'MEDIUM', width: 640, height: 360, bitrate: 450000, spatialLayer: 1, rid: 'h' },
    { quality: 'HIGH', width: 1280, height: 720, bitrate: 1700000, spatialLayer: 2, rid: 'f' },
  ],
  codecs: [{
    mimeType: 'video/VP8',
    mid: '1',
    cid: 'cam',
    videoLayerMode: 'ONE_SPATIAL_LAYER_PER_STREAM',
    layers: [
      { quality: 'LOW', width: 320, height: 180, bitrate: 160000, spatialLayer: 0, rid: 'q' },
      { quality: 'MEDIUM', width: 640, height: 360, bitrate: 450000, spatialLayer: 1, rid: 'h' },
      { quality: 'HIGH', width: 1280, height: 720, bitrate: 1700000, spatialLayer: 2, rid: 'f' },
    ],
  }],
};

const EXPECTED_SCREEN = {
  width: 1920,
  height: 1080,
  simulcast: true,
  mid: '2',
  stream: 'screen',
  layers: [
    { quality: 'LOW', width: 960, height: 540, bitrate: 625000, spatialLayer: 0, rid: 'q' },
    { quality: 'MEDIUM', width: 1920, height: 1080, bitrate: 2500000, spatialLayer: 1, rid: 'h' },
  ],
  codecs: [{
    mimeType: 'video/VP8',
    mid: '2',
    cid: 'scr',
    videoLayerMode: 'ONE_SPATIAL_LAYER_PER_STREAM',
    layers: [
      { quality: 'LOW', width: 960, height: 540, bitrate: 625000, spatialLayer: 0, rid: 'q' },
      { quality: 'MEDIUM', width: 1920, height: 1080, bitrate: 2500000, spatialLayer: 1, rid: 'h' },
    ],
  }],
};

export function madeUpSignalling(call: {
  wrong: WrongSignals;
  inside(room: string | null): Member[];
  state(who: string, name: string, detail?: StateEvent['detail']): void;
  at(ms: number, what: () => void): void;
}) {
  const { wrong, inside, state, at } = call;
  const rooms = new Map<string, string>();
  let ids = 0;

  const person = ({ name, identity, sid, displayName, metadata, attributes, tracks, wired }: Member, now = 'ACTIVE') => ({
    identity: identity ?? name, sid, state: now, permission: wired?.rights ?? RIGHTS,
    name: displayName ?? identity ?? name, metadata: metadata ?? '', attributes: attributes ?? {},
    tracks: [...tracks].map(([source, track]) => ({
      sid: track.sid, source: source.toUpperCase(), muted: track.muted ?? false,
      ...(source === 'camera'
        ? { type: 'VIDEO', mimeType: 'video/VP8', ...EXPECTED_CAMERA }
        : source === 'screen_share'
          ? { type: 'VIDEO', mimeType: 'video/VP8', ...EXPECTED_SCREEN }
          : isPicture(source)
            ? { type: 'VIDEO', mimeType: 'video/VP8' }
            : { type: 'AUDIO', mimeType: 'audio/opus' }),
    })),
  });

  function offer(member: Member, wired: Wired) {
    wired.open = ++ids;
    wired.again = false;
    const there = inside(member.room)
      .flatMap(({ tracks }) => [...tracks])
      .filter(([, { sid }]) => wired.wants.has(sid));
    const midToTrackId = Object.fromEntries(there.map(([, { sid }], i) => [String(i + 1), sid]));
    const sdp = [
      'v=0',
      ...there.flatMap(([source], i) => [
        `m=${isPicture(source) ? 'video' : 'audio'} 9 UDP/TLS/RTP/SAVPF 111`,
        'a=sendrecv',
        `a=mid:${i + 1}`,
      ]),
    ].join('\r\n');
    state(member.name, 'signal.offer', { id: ids, midToTrackId, sdp: `${sdp}\r\n` });
    if (!wired.holds) answer(member, wired);
  }
  function answer(member: Member, wired: Wired) {
    if (wired.open === null) return;
    state(member.name, 'signal.answered', { id: wired.open });
    if (wrong.ignoresAnswers) return;
    wired.open = null;
    if (wired.again) offer(member, wired);
  }
  const changed = (member: Member, wired: Wired) => {
    if (wired.address !== 'older') return;
    if (wired.open === null || wrong.offersAgain) offer(member, wired);
    else wired.again = true;
  };

  /** Everybody without a browser is told, also the one it is about. */
  function news(about: Member, now?: string, room = about.room) {
    const info = person(about, now);
    for (const { name, wired } of inside(room)) {
      if (!wired) continue;
      if (wired.dropped) {
        if (now === 'DISCONNECTED' && wrong.losesLeaveWhileAway) continue;
        wired.pending ??= new Map();
        wired.pending.set(about.name, info);
      } else {
        state(name, 'signal.update', { participants: [info] });
      }
    }
  }

  return {
    news,
    opens: (room: string) => void (rooms.has(room) || rooms.set(room, `RM_${++ids}`)),
    empties: (room: string) => {
      const delay = wrong.roomEndsAfterMs ?? DEPARTURE_S * 1000;
      if (delay === Infinity) return;
      at(delay, () => void (inside(room).length === 0 && rooms.delete(room)));
    },
    /** Somebody took a track away. New ones are given only to who has media. */
    without({ sid }: Track, room: string | null) {
      for (const member of inside(room)) if (member.wired?.wants.has(sid)) changed(member, member.wired);
    },
    joined(member: Member, wired: Wired, others: Member[]) {
      const { name, room } = member;
      const detail = {
        room: { name: room, sid: rooms.get(room!), departureTimeout: DEPARTURE_S },
        participant: person(member, 'JOINING'), otherParticipants: others.map((each) => person(each)),
        pingInterval: PING_S, pingTimeout: 3 * PING_S, subscriberPrimary: wired.address === 'older', iceServers: [{ urls: ['stun:stun.example.com:3478'] }],
      };
      state(name, 'signal.join', detail);
      state(name, 'signal.trickle', { candidateInit: JSON.stringify({ candidate: `candidate:1 1 udp 1 ${SERVER} 7882 typ host` }) });
      const pong = () => {
        if (member.room === null || member.wired?.dropped) return;
        state(name, 'signal.pongResp');
        at(PING_S * 1000, pong);
      };
      at(PING_S * 1000, pong);
      if (wired.autoSubscribe !== false) {
        for (const each of others) for (const { sid } of each.tracks.values()) wired.wants.add(sid);
      }
      if (wired.address === 'older') offer(member, wired);
      return detail;
    },
    resumed(member: Member, wired: Wired) {
      wired.dropped = false;
      const pending = [...(wired.pending?.values() ?? [])];
      wired.pending = undefined;
      if (wrong.updateBeforeReconnect && pending.length > 0) state(member.name, 'signal.update', { participants: pending });
      state(member.name, 'signal.reconnect', { iceServers: [{ urls: ['stun:stun.example.com:3478'] }], lastMessageSeq: 0 });
      if (pending.length > 0) {
        for (const info of pending) state(member.name, 'signal.update', { participants: [info] });
        if (wrong.duplicateUpdatesOnResume) state(member.name, 'signal.update', { participants: [pending[0]!] });
      }
      const pong = () => {
        if (member.room === null || member.wired?.dropped) return;
        state(member.name, 'signal.pongResp');
        at(PING_S * 1000, pong);
      };
      at(PING_S * 1000, pong);
      return { iceServers: [{ urls: ['stun:stun.example.com:3478'] }], lastMessageSeq: 0 };
    },
    dropped(member: Member) {
      if (!member.wired) return;
      member.wired.dropped = true;
      member.wired.pending = new Map();
      state(member.name, 'signal.closed', { code: 1000 });
      state(member.name, 'signalHeld', {});
    },
    sentAway(name: string, reason: string) {
      state(name, 'signal.leave', { reason, action: 'DISCONNECT' });
      state(name, 'signal.closed', { code: 1000 });
    },
    answers(member: Member, on: boolean) {
      member.wired!.holds = !on;
      if (on) answer(member, member.wired!);
    },
    asksFor(member: Member, sids: string[]) {
      if (wrong.oneByOneOffers && sids.length > 10) {
        for (let i = 0; i < 10; i++) {
          member.wired!.wants.add(sids[i]!);
          offer(member, member.wired!);
        }
        for (const sid of sids) member.wired!.wants.add(sid);
        offer(member, member.wired!);
        return;
      }
      for (const sid of sids) member.wired!.wants.add(sid);
      changed(member, member.wired!);
    },
    knocked(who: string, about: string, address: Address, door: 'join' | 'check') {
      const status = about === 'good' ? (door === 'join' ? 101 : 200) : 401;
      state(who, 'signal.knocked', { address, at: door, about, status });
      return { status };
    },
    /** What the host asks and what does not change who is inside. */
    asked(method: string, body: Record<string, unknown>, grant: { roomList?: true }): Reply {
      const members = inside(body.room as string);
      const one = members.find((each) => (each.identity ?? each.name) === body.identity);
      const reply = (): Reply => {
        if (method === 'ListRooms') {
          if (!grant.roomList) return { status: 401, body: { code: 'unauthenticated' } };
          return { status: 200, body: { rooms: [...rooms].map(([name, sid]) => ({ name, sid, num_participants: inside(name).length })) } };
        }
        if (method === 'DeleteRoom') rooms.delete(body.room as string);
        if (method === 'MutePublishedTrack') {
          [...one!.tracks.values()].find(({ sid }) => sid === body.trackSid)!.muted = true;
          news(one!);
        }
        if (method === 'UpdateParticipant' && one) {
          if (typeof body.metadata === 'string') one.metadata = body.metadata;
          if (typeof body.name === 'string') one.displayName = body.name;
          if (body.permission && typeof body.permission === 'object') {
            const p = body.permission as Record<string, boolean>;
            state(one.name, 'permissionsChanged', {
              person: one.identity ?? one.name,
              canPublish: p.canPublish ?? false,
              canSubscribe: p.canSubscribe ?? false,
              canPublishData: p.canPublishData ?? false,
            });
          }
          news(one);
          return { status: 200, body: person(one) };
        }
        if (method === 'GetParticipant' && !one) return { status: 404, body: { code: 'not_found' } };
        if (method === 'ListParticipants' && !rooms.has(body.room as string)) return { status: 200, body: { participants: [] } };
        return { status: 200, body: method === 'GetParticipant' ? person(one!) : { participants: members.map((each) => person(each)) } };
      };
      return wrong.service?.(method, reply(), body) ?? reply();
    },
  };
}
