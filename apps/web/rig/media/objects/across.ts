/** Rules that need more than one record set: 13 to 15 across objects, and 16 against allowed times. */
import type { Frame, Log } from './mlog';
import type { LogName, Row } from './open';
import type { Finding } from './refusal';

export interface Opened {
  object: string;
  name: LogName;
  row: Row | null;
  /** Part of the reading order. An upload without a row may repeat what a counted object holds. */
  counted: boolean;
  log: Log;
}

export const inOrder = (a: Opened, b: Opened): number =>
  a.name.recording.localeCompare(b.name.recording) || a.name.fence - b.name.fence || a.name.seq - b.name.seq;

interface Used {
  person: string;
  source: string;
  untracked: boolean;
}

/** What is known in front of an object, by worker and track number. */
interface Before {
  tracks: Map<string, Used>;
  /** Tracks with a picture. */
  pictured: Set<string>;
}

/** The rules 13 and 14 for one object, whose own records are added to `before`. */
function follow({ object, name, log }: Opened, { tracks, pictured }: Before): Finding[] {
  const found: Finding[] = [];
  const keyOf = (n: number): string => `${name.recording}/${name.fence}/${n}`;
  for (const step of log.tracks) {
    const track = tracks.get(keyOf(step.n));
    if (step.what === 'untrack') {
      if (track) track.untracked = true;
    } else if (!track) {
      tracks.set(keyOf(step.n), { person: step.person, source: step.source, untracked: false });
    } else if (track.untracked || track.person !== step.person || track.source !== step.source) {
      found.push({ object, offset: step.offset, rule: 13, track: step.n, why: `track number ${step.n} is used again` });
    }
  }
  for (const frame of log.frames) {
    if (frame.kind !== 'video' || pictured.has(keyOf(frame.track))) continue;
    pictured.add(keyOf(frame.track));
    if (!frame.keyframe) found.push({ object, offset: frame.offset, rule: 14, why: `first picture of track ${frame.track} is no keyframe` });
  }
  return found;
}

/**
 * Rules 13, 14 and 15. A counted object is judged behind the counted ones in front of it, as a
 * composer reads them. An upload without a row counts for none of those. Its own pictures may also
 * build on another upload without a row, but what that one ended says nothing: this one may be the
 * same upload tried again.
 */
export function checkAcross(objects: Opened[]): Finding[] {
  const found: Finding[] = [];
  const counted: Before = { tracks: new Map(), pictured: new Set() };
  const anywhere = new Set<string>();
  const owners = new Map<string, string>();
  for (const opened of [...objects].sort(inOrder)) {
    const { object, row, log } = opened;
    if (row && (row.firstUs !== log.firstUs || row.lastUs !== log.lastUs)) {
      found.push({ object, offset: 0, rule: 15, why: 'first_us or last_us of the row differ from the records' });
    }
    if (opened.counted) {
      found.push(...follow(opened, counted));
      for (const key of counted.pictured) anywhere.add(key);
    } else {
      const tracks = new Map([...counted.tracks].map(([key, track]) => [key, { ...track }]));
      found.push(...follow(opened, { tracks, pictured: anywhere }));
    }
    // Pictures of all objects are decoded as one stream per number, so its owner is one for all too.
    for (const step of log.tracks) {
      if (step.what === 'untrack') continue;
      const key = `${opened.name.recording}/${opened.name.fence}/${step.n}`;
      const owner = JSON.stringify([step.person, step.source]);
      const known = owners.get(key) ?? owner;
      owners.set(key, known);
      if (known !== owner && !found.some((f) => f.rule === 13 && f.object === object && f.offset === step.offset && f.track === step.n)) {
        found.push({ object, offset: step.offset, rule: 13, track: step.n, why: `track number ${step.n} had another owner before` });
      }
    }
  }
  return found;
}

export interface Interval {
  identity: string;
  connectionId: string;
  fromUs: number;
  /** Null while open. */
  toUs: number | null;
  /** This person sends the marks of picture and sound, so they may be there inside this time. */
  marked?: boolean;
}

/** How far past a withdrawal the format lets an object without a row go. */
const UNCOUNTED_TAIL_US = 3_000_000;

/**
 * Whether a mark in this frame is one that may be there. No clock margin here: the writer keeps the
 * times of a counted object inside the interval.
 */
export function mayShowMark({ row }: Opened, { who, us }: Frame, intervals: Interval[], shiftUs: number): boolean {
  const tail = row ? 0 : UNCOUNTED_TAIL_US;
  return intervals.some(
    (i) =>
      i.marked === true &&
      i.identity === who.id &&
      i.connectionId === who.conn &&
      us >= i.fromUs - shiftUs &&
      us < (i.toUs ?? Infinity) + shiftUs + tail,
  );
}

/**
 * Rule 16. Two clocks are compared, so each border has the margin the object states, and more when a
 * test shifts the clock of the writer on purpose. Without a row the end lies 3 s later.
 */
export function checkAllowed({ object, row, log }: Opened, intervals: Interval[], shiftUs = 0): Finding[] {
  const margin = log.errUs + shiftUs;
  const tail = row ? 0 : UNCOUNTED_TAIL_US;
  const found: Finding[] = [];
  for (const { us, offset, who, closing } of log.mentions) {
    const outside = who.some(({ id, conn }) =>
      !intervals.some((i) => {
        if (i.identity !== id || i.connectionId !== conn || us < i.fromUs - margin) return false;
        const to = i.toUs === null ? Infinity : i.toUs + margin + tail;
        return closing ? us <= to : us < to;
      }));
    if (outside) found.push({ object, offset, rule: 16, why: 'a record of a person outside their allowed time' });
  }
  return found;
}
