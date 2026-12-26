/** Reader and pure judge for server-logged signalling connection ends. */
import { existsSync, readFileSync } from 'node:fs';
import { participantPeople } from './reloadExcuses.ts';
import { runClockOf } from './runClock.ts';
import { expectedConnections, isWithin, shortfall } from './runEvidence.ts';
import type { SessionLine } from './sessions.ts';
import type { Act, JudgeRow, Sample, SoakConfig } from './types.ts';

export const CONNECTIONS_ROW = 'Connections';
export const isOwnServer = (recipeName: string): boolean => recipeName.startsWith('achilles-media');

const END_MSGS = new Set([
  'signalling connection closed',
  'signalling connection lost',
  'signalling connection closed by the client',
]);

export interface ServerEnd {
  t: number;
  room: string | null;
  participant: string;
  msg: string;
  code: number | null;
  reason: string | null;
}

export interface ServerEndsRead {
  ends: ServerEnd[];
  joinedRooms: string[];
  /** The `joined` lines that name a room and a time. */
  joins?: { t: number; room: string; participant: string }[];
  badLines: number;
  missing?: boolean;
  unreadable?: boolean;
}

const unquote = (room: string): string =>
  room.length >= 2 && room.startsWith('"') && room.endsWith('"') ? room.slice(1, -1) : room;

/** Parses a server log where each JSON line may carry a plain-text prefix before `{`. */
export function parseServerEnds(text: string): ServerEndsRead {
  const roomByParticipant = new Map<string, string>();
  const joinedRooms = new Set<string>();
  const joins: NonNullable<ServerEndsRead['joins']> = [];
  const rawEnds: Omit<ServerEnd, 'room'>[] = [];
  let badLines = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const brace = line.indexOf('{');
    if (brace === -1) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line.slice(brace)) as Record<string, unknown>;
    } catch {
      badLines++;
      continue;
    }
    const msg = rec.msg;
    if (msg === 'joined') {
      if (typeof rec.participant !== 'string' || rec.participant.length === 0) {
        badLines++;
        continue;
      }
      if (typeof rec.room === 'string' && rec.room.length > 0) {
        const room = unquote(rec.room);
        roomByParticipant.set(rec.participant, room);
        joinedRooms.add(room);
        const t = typeof rec.ts === 'string' ? Date.parse(rec.ts) : Number.NaN;
        if (Number.isFinite(t)) joins.push({ t, room, participant: rec.participant });
      }
    } else if (typeof msg === 'string' && END_MSGS.has(msg)) {
      const t = typeof rec.ts === 'string' ? Date.parse(rec.ts) : Number.NaN;
      if (typeof rec.participant !== 'string' || rec.participant.length === 0 || !Number.isFinite(t)) {
        badLines++;
        continue;
      }
      rawEnds.push({
        t,
        participant: rec.participant,
        msg,
        code: typeof rec.code === 'number' ? rec.code : null,
        reason: typeof rec.reason === 'string' ? rec.reason : null,
      });
    }
  }

  const ends: ServerEnd[] = rawEnds.map((e) => ({ ...e, room: roomByParticipant.get(e.participant) ?? null }));
  return { ends, joinedRooms: [...joinedRooms], joins, badLines };
}

export function readServerEndsFile(path: string): ServerEndsRead {
  if (!existsSync(path)) return { ends: [], joinedRooms: [], badLines: 0, missing: true };
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return { ends: [], joinedRooms: [], badLines: 0, unreadable: true };
  }
  return parseServerEnds(raw);
}

export interface AskWindow {
  room: string;
  from: number;
  to: number;
  /** Who reloads. Without it the window is for everybody in the room. */
  who?: string;
}

export function officeRoomsOf(acts: readonly Act[]): Set<string> {
  const rooms = new Set<string>();
  for (const a of acts) if (a.room && a.kind.startsWith('office-')) rooms.add(a.room);
  return rooms;
}

export function isAskedFor(windows: readonly AskWindow[], room: string, t: number): boolean {
  return windows.some((w) => w.room === room && t >= w.from && t <= w.to);
}

export function buildAskWindows(acts: readonly Act[]): AskWindow[] {
  const sorted = [...acts].sort((a, b) => a.t - b.t);
  const windows: AskWindow[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    if (a.kind === 'office-cut' && a.room) {
      const ret = sorted.slice(i + 1).find((x) => x.kind === 'office-return' && x.room === a.room);
      windows.push({ room: a.room, from: a.t - 1000, to: ret ? ret.t + 15_000 : Number.POSITIVE_INFINITY });
    } else if (a.kind === 'office-end' && a.room) {
      const next = sorted.slice(i + 1).find((x) => x.kind === 'office-start' && x.room === a.room);
      windows.push({ room: a.room, from: a.t - 1000, to: next ? next.t : Number.POSITIVE_INFINITY });
    } else if (a.kind === 'calm-reload-start') {
      const fin = sorted
        .slice(i + 1)
        .find((x) => (x.kind === 'calm-reload-end' || x.kind === 'calm-reload-failed') && (!a.who || !x.who || x.who === a.who));
      const to = fin ? fin.t + 5000 : Number.POSITIVE_INFINITY;
      windows.push({ room: 'calm', from: a.t - 1000, to, ...(a.who ? { who: a.who } : {}) });
    } else if (a.kind === 'calm-leave' || a.kind === 'drain-start') {
      windows.push({ room: 'calm', from: a.t - 1000, to: Number.POSITIVE_INFINITY });
    }
  }
  return windows;
}

type Asked = 'asked' | 'unasked' | 'unplaced';

/**
 * Whether somebody asked for this end at `t`. With `people`, a reload of the calm room asks only for the ends of
 * who reloads.
 */
function askedOf(windows: readonly AskWindow[], end: ServerEnd, t: number, people: Map<string, string> | null): Asked {
  const open = windows.filter((w) => w.room === end.room && t >= w.from && t <= w.to);
  if (open.length === 0) return 'unasked';
  if (!people || end.room !== 'calm' || open.some((w) => w.who === undefined)) return 'asked';
  const person = people.get(end.participant);
  if (person === undefined) return 'unplaced';
  return open.some((w) => w.who === person) ? 'asked' : 'unasked';
}

/** Judges signalling ends in calm and office rooms against the rig's asked-for windows. */
export function judgeServerEnds(
  config: SoakConfig,
  acts: readonly Act[],
  read: ServerEndsRead | undefined,
  recorded: { samples?: readonly Sample[]; sessions?: readonly SessionLine[] } = {},
): JudgeRow {
  const name = CONNECTIONS_ROW;
  if (!read || read.missing) return { name, outcome: 'can-not-tell', detail: 'server.log missing' };
  if (read.unreadable) return { name, outcome: 'can-not-tell', detail: 'server.log could not be read' };
  // Log timestamps use the wall clock while acts use the rig's monotonic clock.
  const bigStep = acts.find(
    (a) => a.kind === 'clock-step' && typeof a.detail?.deltaMs === 'number' && Math.abs(a.detail.deltaMs) > 1000,
  );
  if (bigStep) {
    const delta = Math.round(bigStep.detail!.deltaMs as number);
    return { name, outcome: 'can-not-tell', detail: `clock stepped by ${delta} ms (> 1000 ms)` };
  }
  if (read.badLines > 0) {
    return { name, outcome: 'can-not-tell', detail: `${read.badLines} unreadable JSON-like line(s) in server.log` };
  }
  if (!read.joinedRooms.includes('calm')) {
    return { name, outcome: 'can-not-tell', detail: 'no joined line for room "calm" in server.log' };
  }
  const orphans = read.ends.filter((e) => e.room === null);
  if (orphans.length > 0) {
    return { name, outcome: 'can-not-tell', detail: `${orphans.length} end(s) of participant(s) that never joined` };
  }

  const officeRooms = officeRoomsOf(acts);
  const windows = buildAskWindows(acts);
  const judged: ServerEnd[] = [];
  let otherCount = 0;
  for (const e of read.ends) {
    if (e.room === 'calm' || officeRooms.has(e.room!)) judged.push(e);
    else otherCount++;
  }
  judged.sort((a, b) => a.t - b.t);
  const samples = recorded.samples ?? [];
  const onRunClock = runClockOf(acts, samples);
  const joins = read.joins ?? [];
  const readings = ([0, 1] as const).map((k) => {
    const calmJoins = joins.filter((j) => j.room === 'calm').map((j) => ({ participant: j.participant, t: onRunClock(j.t)[k] }));
    const people = config.runId ? participantPeople(recorded.sessions ?? [], windows, calmJoins) : null;
    return judged.map((e) => askedOf(windows, e, onRunClock(e.t)[k], people));
  });
  const [first, second] = [readings[0]!, readings[1]!];
  const unexpected = judged.filter((_, i) => first[i] === 'unasked' && second[i] === 'unasked');
  const unsure = judged.flatMap((e, i) => {
    if (first[i] !== second[i]) return [`the two clock readings disagree about an end in "${e.room}"`];
    return first[i] === 'unplaced' ? [`an end in "${e.room}" during a reload is of a participant nobody can name`] : [];
  });
  if (unexpected.length > 0) {
    const first = unexpected[0]!;
    return {
      name,
      outcome: 'fails',
      firstFailureAt: first.t,
      detail: `${unexpected.length} of ${judged.length} end(s) nobody asked for (first at ${new Date(first.t).toISOString()}, room "${first.room}", code ${first.code ?? 'none'}); ${otherCount} in churn/overload`,
    };
  }
  const short = config.runId
    ? shortfall(expectedConnections(config, acts, samples), (room) =>
        new Set(joins.filter((j) => j.room === room.room && isWithin(onRunClock(j.t), room)).map((j) => j.participant)).size)
    : null;
  if (short) return { name, outcome: 'can-not-tell', detail: `too few joined lines of the plan: ${short}` };
  if (unsure.length > 0) return { name, outcome: 'can-not-tell', detail: `${unsure.length} unclear end(s): ${unsure[0]}` };
  return {
    name,
    outcome: 'holds',
    detail: `${judged.length} end(s) in calm/office rooms, 0 nobody asked for; ${otherCount} in churn/overload`,
  };
}
