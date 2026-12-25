/** What a run keeps about the one person who stays: looks at its ids, and what was said about its connection. */
import { appendFileSync, closeSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { PersonView } from '../driver/protocol.ts';
import type { DriverLink } from '../stack/driverLink.ts';
import type { RigEvent } from '../types.ts';
import type { SamplerState } from './sampler.ts';
import type { Act } from './types.ts';

export const SESSIONS = 'sessions.ndjson';
/** The first look waits until everybody has been told of everybody. */
export const LOOK_FIRST_MS = 10_000;
export const LOOK_EVERY_MS = 60_000;
const LOOK_LIMIT_MS = 5000;
const PIECE = 1 << 20;
/** In an old folder the leaving can seem to start before its act: an older program wrote the act afterwards. */
const LEAVING_MS = 5000;

/** The ids of a test room, never a token or an address. */
export interface SessionView {
  sid: string;
  tracks: { source: string; sid: string }[];
}

export type SessionLine =
  /** `cleo` looks at itself. Without `me` the look failed. */
  | { t: number; k: 'self'; who: string; me?: SessionView }
  /** Another looks at `cleo`: null when not there. Without `seen` the look failed. */
  | { t: number; k: 'seen'; who: string; seen?: SessionView | null }
  /** `who` said `name`, about itself when it is `cleo` and about `cleo` otherwise. */
  | { t: number; k: 'said'; who: string; name: string };

const ABOUT_ITSELF = ['signalReconnecting', 'reconnecting', 'reconnected', 'disconnected', 'session'];
const ABOUT_ANOTHER = ['participantConnected', 'participantDisconnected', 'trackUnsubscribed'];

/** The line to keep for this event, or null when it says nothing about the person who stays. */
export function saidAbout(event: RigEvent, stays: string): SessionLine | null {
  if (event.k !== 'state') return null;
  const about = event.who === stays
    ? ABOUT_ITSELF.includes(event.name)
    : ABOUT_ANOTHER.includes(event.name) && (event.detail?.person ?? event.detail?.from) === stays;
  return about ? { t: event.t, k: 'said', who: event.who, name: event.name } : null;
}

const viewOf = ({ sid, tracks }: PersonView): SessionView => ({ sid, tracks: tracks.map((t) => ({ source: t.source, sid: t.sid })) });

/**
 * One round of looks. The one who stays and one other, who is not loading its page, are asked at once.
 * A round that is still waiting is not doubled.
 */
export function createSessionLooks(given: {
  link: Pick<DriverLink, 'tell'>;
  stays: string;
  others: readonly string[];
  state: SamplerState;
  now: () => number;
  isOver: () => boolean;
  write: (line: SessionLine) => void;
}): () => Promise<void> {
  let round = 0;
  let busy = false;
  const ask = (who: string) => given.link.tell(who, 'look', {}, LOOK_LIMIT_MS).catch(() => null);
  const write = (line: SessionLine) => {
    if (!given.isOver()) given.write(line);
  };

  return async () => {
    if (busy || given.isOver()) return;
    busy = true;
    const free = given.others.filter((who) => who !== given.state.calmReloading && !given.state.calmGone?.includes(who));
    const other = free.length > 0 ? free[round++ % free.length]! : null;
    const self = ask(given.stays).then((gives) =>
      write({ t: given.now(), k: 'self', who: given.stays, ...(gives?.me ? { me: viewOf(gives.me) } : {}) }));
    const seen = other === null ? null : ask(other).then((gives) => {
      const found = gives?.others?.find((person) => person.identity === given.stays);
      write({ t: given.now(), k: 'seen', who: other, ...(gives?.others ? { seen: found ? viewOf(found) : null } : {}) });
    });
    await Promise.all([self, seen]).finally(() => (busy = false));
  };
}

/** Reads a file piece by piece, because the events of a long run do not fit into one string. */
export function forEachLine(path: string, each: (line: string) => void, piece = PIECE): void {
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(piece);
  const file = openSync(path, 'r');
  let rest = '';
  try {
    for (let read = readSync(file, buffer, 0, piece, null); read > 0; read = readSync(file, buffer, 0, piece, null)) {
      const lines = (rest + decoder.write(buffer.subarray(0, read))).split('\n');
      rest = lines.pop()!;
      for (const line of lines) if (line.trim()) each(line);
    }
  } finally {
    closeSync(file);
  }
  rest += decoder.end();
  if (rest.trim()) each(rest);
}

/** For a folder from before the run kept these lines: reads them out of the raw events. */
export function saidInEvents(path: string, stays: string, acts: readonly Act[]): SessionLine[] {
  // A page stamps its own wall time. Every step of that clock is in the acts.
  const steps = acts.filter((a) => a.kind === 'clock-step').sort((a, b) => a.t - b.t);
  const onRunClock = (t: number) =>
    steps.reduce((at, step) => (at >= step.t ? at - (Number(step.detail?.deltaMs) || 0) : at), t);
  const leaveAt = acts.find((a) => a.kind === 'calm-leave')?.t ?? Infinity;
  const lines: SessionLine[] = [];
  forEachLine(path, (text) => {
    if (!text.includes('"k":"state"')) return;
    let event: RigEvent;
    try {
      event = JSON.parse(text) as RigEvent;
    } catch {
      return;
    }
    if (typeof event?.t !== 'number') return;
    const line = saidAbout(event, stays);
    if (!line) return;
    const t = onRunClock(line.t);
    if (t < leaveAt - LEAVING_MS) lines.push({ ...line, t });
  });
  return lines;
}

export const appendSession = (path: string, line: SessionLine): void => appendFileSync(path, `${JSON.stringify(line)}\n`);
