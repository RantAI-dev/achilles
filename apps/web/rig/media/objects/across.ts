/** Rules that need more than one record set: 13 to 15 across objects, and 16 against allowed times. */
import type { Log } from './mlog';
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

/** Rules 13, 14 and 15. */
export function checkAcross(objects: Opened[]): Finding[] {
  const found: Finding[] = [];
  const tracks = new Map<string, { person: string; source: string; untracked: boolean; pictured: boolean }>();
  for (const { object, name, row, counted, log } of [...objects].sort(inOrder)) {
    if (row && (row.firstUs !== log.firstUs || row.lastUs !== log.lastUs)) {
      found.push({ object, offset: 0, rule: 15, why: 'first_us or last_us of the row differ from the records' });
    }
    if (!counted) continue;
    const fence = `${name.recording}/${name.fence}`;
    for (const step of log.tracks) {
      const track = tracks.get(`${fence}/${step.n}`);
      if (step.what === 'untrack') {
        if (track) track.untracked = true;
      } else if (!track) {
        tracks.set(`${fence}/${step.n}`, { person: step.person, source: step.source, untracked: false, pictured: false });
      } else if (track.untracked || track.person !== step.person || track.source !== step.source) {
        found.push({ object, offset: step.offset, rule: 13, why: `track number ${step.n} is used again` });
      }
    }
    for (const frame of log.frames) {
      const track = tracks.get(`${fence}/${frame.track}`)!;
      if (frame.kind !== 'video' || track.pictured) continue;
      track.pictured = true;
      if (!frame.keyframe) found.push({ object, offset: frame.offset, rule: 14, why: `first picture of track ${frame.track} is no keyframe` });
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
}

/** Rule 16. Two clocks are compared, so each border has the margin the object states. */
export function checkAllowed({ object, log }: Opened, intervals: Interval[]): Finding[] {
  const found: Finding[] = [];
  for (const { us, offset, who, closing } of log.mentions) {
    const outside = who.some(({ id, conn }) =>
      !intervals.some((i) => {
        if (i.identity !== id || i.connectionId !== conn || us < i.fromUs - log.errUs) return false;
        const to = i.toUs === null ? Infinity : i.toUs + log.errUs;
        return closing ? us <= to : us < to;
      }));
    if (outside) found.push({ object, offset, rule: 16, why: 'a record of a person outside their allowed time' });
  }
  return found;
}
