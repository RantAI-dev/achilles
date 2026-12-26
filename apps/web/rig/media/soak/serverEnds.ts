/** Reader and pure judge for server-logged signalling connection ends. */
import { existsSync, readFileSync } from 'node:fs';
import type { Act, JudgeRow, SoakConfig } from './types.ts';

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
  return { ends, joinedRooms: [...joinedRooms], badLines };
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
      windows.push({ room: 'calm', from: a.t - 1000, to: fin ? fin.t + 5000 : Number.POSITIVE_INFINITY });
    } else if (a.kind === 'calm-leave' || a.kind === 'drain-start') {
      windows.push({ room: 'calm', from: a.t - 1000, to: Number.POSITIVE_INFINITY });
    }
  }
  return windows;
}

/** Judges signalling ends in calm and office rooms against the rig's asked-for windows. */
export function judgeServerEnds(_config: SoakConfig, acts: readonly Act[], read: ServerEndsRead | undefined): JudgeRow {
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
  const unexpected = judged.filter((e) => !isAskedFor(windows, e.room!, e.t));
  if (unexpected.length > 0) {
    const first = unexpected[0]!;
    return {
      name,
      outcome: 'fails',
      firstFailureAt: first.t,
      detail: `${unexpected.length} of ${judged.length} end(s) nobody asked for (first at ${new Date(first.t).toISOString()}, room "${first.room}", code ${first.code ?? 'none'}); ${otherCount} in churn/overload`,
    };
  }
  return {
    name,
    outcome: 'holds',
    detail: `${judged.length} end(s) in calm/office rooms, 0 nobody asked for; ${otherCount} in churn/overload`,
  };
}
