/**
 * Parser of one plain `ACHLOG01` object. It accepts every byte or refuses the whole object, with the
 * rule number of the format (4 to 12).
 */
import { createHash } from 'node:crypto';
import { readEvent, readState, type Event, type Kind, type State, type Track } from './records';
import { Refusal } from './refusal';

export const MAGIC = 'ACHLOG01';
const STATE = 1;
const EVENT = 2;
const FRAME = 3;
const REPORT = 4;
const MAX_FRAME: Record<Kind, number> = { video: 4 * 1024 * 1024, audio: 1500 };
/** 1 January 2026 in microseconds. */
const EARLIEST_US = 1_767_225_600_000_000;
const MAX_SPAN_US = 5 * 3600 * 1_000_000;
/** The allowed times are judged with this margin, so it can not be whatever the writer claims. */
const MAX_ERR_US = 1_000_000;

export interface Who {
  id: string;
  conn: string;
}

export interface Frame {
  track: number;
  kind: Kind;
  keyframe: boolean;
  lostBefore: boolean;
  rtp: number;
  us: number;
  data: Uint8Array;
  offset: number;
  /** The person of the track and their connection at this place. */
  who: Who;
}

/** A record that names people, for the judgement against allowed times. */
export interface Mention {
  us: number;
  offset: number;
  who: Who[];
  /** `leave` and `untrack` may carry the very end of an allowed time. */
  closing: boolean;
}

export type TrackStep =
  | { what: 'declare'; n: number; person: string; kind: Kind; source: string; offset: number }
  | { what: 'untrack'; n: number; offset: number };

export interface Log {
  stateUs: number;
  errUs: number;
  firstUs: number;
  lastUs: number;
  frames: Frame[];
  mentions: Mention[];
  tracks: TrackStep[];
  /** Numbers of the tracks that were not muted at some time, so they should have given something. */
  unmuted: Set<number>;
  /** The JSON records written again without escapes, for the search of names and ids. */
  texts: { offset: number; text: string }[];
}

interface Live {
  people: Map<string, string>;
  tracks: Map<number, Track>;
}

function checkTrack(live: Live, t: Track, offset: number): void {
  if (live.tracks.has(t.n)) throw new Refusal(11, offset, `track ${t.n} is live already`);
  if (!live.people.has(t.person)) throw new Refusal(11, offset, `track ${t.n} of a person who is not present`);
  for (const other of live.tracks.values()) {
    if (other.person === t.person && other.source === t.source) throw new Refusal(11, offset, 'second live track of one person and source');
  }
}

function liveTrack(live: Live, n: number, offset: number): Track {
  const track = live.tracks.get(n);
  if (!track) throw new Refusal(10, offset, `track ${n} is not live here`);
  return track;
}

function checkSpeakers(live: Live, ids: string[], offset: number): void {
  if (ids.some((id) => !live.people.has(id))) throw new Refusal(11, offset, 'a speaker who is not present');
}

export function parseLog(plain: Uint8Array): Log {
  if (plain.length < 40) throw new Refusal(4, 0, 'shorter than 40 bytes');
  const bytes = Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength);
  if (bytes.toString('latin1', 0, 8) !== MAGIC) throw new Refusal(4, 0, 'no ACHLOG01 magic');
  const end = bytes.length - 32;
  if (!createHash('sha256').update(bytes.subarray(0, end)).digest().equals(bytes.subarray(end))) {
    throw new Refusal(4, end, 'the trailer does not fit');
  }

  const log: Log = { stateUs: 0, errUs: 0, firstUs: Infinity, lastUs: -Infinity, frames: [], mentions: [], tracks: [], unmuted: new Set(), texts: [] };
  const live: Live = { people: new Map(), tracks: new Map() };

  const time = (us: number, offset: number): number => {
    if (!(us >= EARLIEST_US && Number.isSafeInteger(us))) throw new Refusal(12, offset, 'a time before 2026 or out of range');
    if (log.stateUs !== 0 && Math.abs(us - log.stateUs) > MAX_SPAN_US) {
      throw new Refusal(12, offset, 'a time more than 5 hours from the state record');
    }
    log.firstUs = Math.min(log.firstUs, us);
    log.lastUs = Math.max(log.lastUs, us);
    return us;
  };
  const who = (id: string): Who => ({ id, conn: live.people.get(id)! });
  const mention = (us: number, offset: number, ids: string[], closing = false): void => {
    if (ids.length > 0) log.mentions.push({ us, offset, who: ids.map(who), closing });
  };
  const declare = (t: Track, offset: number): void => {
    checkTrack(live, t, offset);
    live.tracks.set(t.n, t);
    if (!t.muted) log.unmuted.add(t.n);
    log.tracks.push({ what: 'declare', n: t.n, person: t.person, kind: t.kind, source: t.source, offset });
  };

  const state = (record: State, offset: number): void => {
    log.stateUs = time(record.us, offset);
    const { errUs } = record.clock;
    if (errUs < 0 || errUs > MAX_ERR_US) throw new Refusal(12, offset, 'a clock error below 0 or above one second');
    log.errUs = errUs;
    for (const person of record.people) {
      if (live.people.has(person.id)) throw new Refusal(11, offset, 'one person twice in the state record');
      live.people.set(person.id, person.conn);
    }
    for (const t of record.tracks) declare(t, offset);
    checkSpeakers(live, record.speakers, offset);
    mention(record.us, offset, record.people.map((p) => p.id));
  };

  const event = (record: Event, offset: number): void => {
    const us = time(record.us, offset);
    switch (record.e) {
      case 'connected':
      case 'disconnected':
        return;
      case 'join':
        if (live.people.has(record.id)) throw new Refusal(11, offset, 'join of a person who is present');
        live.people.set(record.id, record.conn);
        return mention(us, offset, [record.id]);
      case 'leave':
        if (!live.people.has(record.id)) throw new Refusal(11, offset, 'leave of a person who is not present');
        if ([...live.tracks.values()].some((t) => t.person === record.id)) throw new Refusal(11, offset, 'leave of a person who still has a track');
        mention(us, offset, [record.id], true);
        live.people.delete(record.id);
        return;
      case 'track':
        declare(record, offset);
        return mention(us, offset, [record.person]);
      case 'untrack':
        mention(us, offset, [liveTrack(live, record.n, offset).person], true);
        live.tracks.delete(record.n);
        log.tracks.push({ what: 'untrack', n: record.n, offset });
        return;
      case 'unmute':
        log.unmuted.add(record.n);
        return mention(us, offset, [liveTrack(live, record.n, offset).person]);
      case 'mute':
        return mention(us, offset, [liveTrack(live, record.n, offset).person]);
      case 'speakers':
        checkSpeakers(live, record.speakers, offset);
        return mention(us, offset, record.speakers);
    }
  };

  const frame = (payload: Buffer, offset: number): void => {
    if (payload.length < 16) throw new Refusal(9, offset, 'a frame without a byte of picture or sound');
    const n = payload.readUInt16LE(0);
    const flags = payload[2]!;
    const track = liveTrack(live, n, offset);
    const data = payload.subarray(15);
    if (data.length > MAX_FRAME[track.kind]) throw new Refusal(9, offset, `a ${track.kind} frame that is too large`);
    if (flags > 3) throw new Refusal(9, offset, 'unknown flag bits');
    const keyframe = (flags & 1) === 1;
    if (track.kind === 'audio' && keyframe) throw new Refusal(9, offset, 'sound with the keyframe bit');
    if (track.kind === 'video') {
      if (keyframe !== ((data[0]! & 1) === 0)) throw new Refusal(9, offset, 'the keyframe bit contradicts the frame');
      if (keyframe && (data.length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a)) {
        throw new Refusal(9, offset, 'a keyframe without its start code');
      }
    }
    const us = time(Number(payload.readBigUInt64LE(7)), offset);
    mention(us, offset, [track.person]);
    log.frames.push({ track: n, kind: track.kind, keyframe, lostBefore: (flags & 2) === 2, rtp: payload.readUInt32LE(3), us, data: new Uint8Array(data), offset, who: who(track.person) });
  };

  const report = (payload: Buffer, offset: number): void => {
    if (payload.length !== 22) throw new Refusal(9, offset, 'a sender report that is not 22 bytes');
    const track = liveTrack(live, payload.readUInt16LE(0), offset);
    mention(time(Number(payload.readBigUInt64LE(14)), offset), offset, [track.person]);
  };

  let states = 0;
  for (let at = MAGIC.length; at < end; ) {
    const length = at + 4 <= end ? bytes.readUInt32LE(at) : 0;
    if (length === 0 || at + 4 + length > end) throw new Refusal(5, at, 'a record that does not end before the trailer');
    const type = bytes[at + 4]!;
    const payload = bytes.subarray(at + 5, at + 4 + length);
    if (type < STATE || type > REPORT) throw new Refusal(6, at, `unknown record type ${type}`);
    if ((type === STATE) !== (states === 0)) throw new Refusal(7, at, 'exactly one state record, and it comes first');
    if (type === STATE) {
      states++;
      const got = readState(payload);
      if ('why' in got) throw new Refusal(8, at, got.why);
      state(got.record, at);
      log.texts.push({ offset: at, text: JSON.stringify(got.record) });
    } else if (type === EVENT) {
      const got = readEvent(payload);
      if ('why' in got) throw new Refusal(8, at, got.why);
      event(got.record, at);
      log.texts.push({ offset: at, text: JSON.stringify(got.record) });
    } else if (type === FRAME) {
      frame(payload, at);
    } else {
      report(payload, at);
    }
    at += 4 + length;
  }
  if (states === 0) throw new Refusal(7, MAGIC.length, 'no state record');
  return log;
}
