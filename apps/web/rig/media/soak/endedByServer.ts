/** Reader, container spec, cost summary, and pure judge for signalling connection ends. */
import { existsSync, readFileSync } from 'node:fs';
import { CHROME_IMAGE } from '../stack/browser.ts';
import type { ContainerSpec } from '../stack/docker.ts';
import { buildAskWindows, isAskedFor, officeRoomsOf } from './serverEnds.ts';
import type { Act, EndedRoomCounts, EndedRoomKind, EndedSummary, EndsCost, JudgeRow, Sample, SoakConfig } from './types.ts';

export const ENDED_BY_SERVER_ROW = 'Ended by the server';
export const ENDS_LOG = 'ends.log';
/** The rig asks the API on the same port. Those connections belong to no room. */
export const RIG_ITSELF = 'rig';
const MB = 1024 * 1024;
const SILENCE_LIMIT_MS = 15_000;
const ROOM_KINDS: readonly EndedRoomKind[] = ['calm', 'office', 'overload', 'churn'];

export interface EndedLine {
  kind: 'end';
  t: number;
  ip: string;
  port: number;
  openedAt: number;
  websocket: boolean;
  by: 'client' | 'server';
  how: 'close' | 'fin' | 'reset';
  code: number | null;
  saidItLeaves: boolean | null;
  clientSilentMs: number;
  bytesFromClient: number;
}
export interface MissedLine { kind: 'missed'; from: number; t: number; packets: number }
export interface SeenLine {
  kind: 'start-not-seen' | 'end-not-seen' | 'open';
  t: number;
  ip: string;
  port: number;
  openedAt: number | null;
  /** Of an `open` line. Older files lack it. */
  websocket?: boolean;
}

export interface EndedLogRead {
  ends: EndedLine[];
  missed: MissedLine[];
  notSeen: SeenLine[];
  open: SeenLine[];
  sawListening: boolean;
  endedWithOver: boolean;
  badLines: number;
  unreadable?: boolean;
}

const ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  listening: new Set(['kind', 't', 'run']),
  over: new Set(['kind', 't']),
  missed: new Set(['kind', 'from', 't', 'packets']),
  'start-not-seen': new Set(['kind', 't', 'ip', 'port', 'openedAt']),
  'end-not-seen': new Set(['kind', 't', 'ip', 'port', 'openedAt']),
  open: new Set(['kind', 't', 'ip', 'port', 'openedAt', 'websocket']),
  end: new Set(['kind', 't', 'ip', 'port', 'openedAt', 'websocket', 'by', 'how', 'code', 'saidItLeaves', 'clientSilentMs', 'bytesFromClient']),
};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isOptNum = (v: unknown): v is number | null => v === null || isNum(v);
const isOptBool = (v: unknown): v is boolean | null => v === null || typeof v === 'boolean';
const onlyAllowed = (rec: Record<string, unknown>, allowed: ReadonlySet<string>) =>
  Object.keys(rec).every((k) => allowed.has(k));

export function endsContainerSpec(scriptPath: string, port: number, cores?: string, run?: string): ContainerSpec {
  return {
    part: 'ends',
    image: CHROME_IMAGE,
    entrypoint: 'perl',
    command: ['/ends.pl', String(port), ...(run ? [run] : [])],
    net: { shareWith: 'server' },
    user: '0:0',
    memory: '64m',
    cpus: 0.3,
    pids: 32,
    cores,
    netRaw: true,
    mounts: [{ from: scriptPath, to: '/ends.pl' }],
  };
}

export async function waitForEndsListening(
  readLog: () => Promise<string>,
  pause: (ms: number) => Promise<void>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const text = await readLog().catch(() => '');
    if (text.includes('"kind":"listening"')) return;
    if (Date.now() >= deadline) throw new Error(`connection recorder did not start within ${timeoutMs / 1000} s`);
    await pause(250);
  }
}

export function parseEndedLog(text: string): EndedLogRead {
  const out: EndedLogRead = { ends: [], missed: [], notSeen: [], open: [], sawListening: false, endedWithOver: false, badLines: 0 };
  let lastKind: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const brace = line.indexOf('{');
    if (brace === -1) continue;
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(line.slice(brace)) as Record<string, unknown>; } catch { out.badLines++; continue; }
    const kind = rec.kind;
    const allowed = typeof kind === 'string' ? ALLOWED_KEYS[kind] : undefined;
    if (!allowed || !onlyAllowed(rec, allowed) || !isNum(rec.t)) { out.badLines++; continue; }
    lastKind = kind as string;
    if (kind === 'listening') { out.sawListening = true; continue; }
    if (kind === 'over') continue;
    if (kind === 'missed') {
      if (!isNum(rec.from) || !isNum(rec.packets)) { out.badLines++; continue; }
      out.missed.push({ kind, from: rec.from, t: rec.t, packets: rec.packets });
      continue;
    }
    if (typeof rec.ip !== 'string' || !isNum(rec.port) || !isOptNum(rec.openedAt)) { out.badLines++; continue; }
    if (kind === 'open') {
      if (rec.websocket !== undefined && typeof rec.websocket !== 'boolean') { out.badLines++; continue; }
      const websocket = rec.websocket === undefined ? {} : { websocket: rec.websocket };
      out.open.push({ kind, t: rec.t, ip: rec.ip, port: rec.port, openedAt: rec.openedAt, ...websocket });
      continue;
    }
    if (kind === 'start-not-seen' || kind === 'end-not-seen') {
      out.notSeen.push({ kind, t: rec.t, ip: rec.ip, port: rec.port, openedAt: rec.openedAt });
      continue;
    }
    const validEnd = isNum(rec.openedAt) && typeof rec.websocket === 'boolean' &&
      (rec.by === 'client' || rec.by === 'server') && (rec.how === 'close' || rec.how === 'fin' || rec.how === 'reset') &&
      isOptNum(rec.code) && isOptBool(rec.saidItLeaves) && isNum(rec.clientSilentMs) && isNum(rec.bytesFromClient);
    if (!validEnd) { out.badLines++; continue; }
    out.ends.push(rec as unknown as EndedLine);
  }
  out.endedWithOver = lastKind === 'over';
  return out;
}

export function readEndedLogFile(path: string): EndedLogRead | undefined {
  if (!existsSync(path)) return undefined;
  try { return parseEndedLog(readFileSync(path, 'utf8')); } catch {
    return { ends: [], missed: [], notSeen: [], open: [], sawListening: false, endedWithOver: false, badLines: 0, unreadable: true };
  }
}

const emptyCounts = (): EndedRoomCounts => ({
  byClient: 0, afterLeave: 0, stayed: 0, stayedByCode: {}, afterSilence: 0, unknown: 0, notSeen: 0, open: 0,
});
const emptySummary = (missed: readonly MissedLine[] = []): EndedSummary => ({
  byKind: { calm: emptyCounts(), office: emptyCounts(), overload: emptyCounts(), churn: emptyCounts() },
  missedCount: missed.length,
  missedPackets: missed.reduce((sum, m) => sum + m.packets, 0),
});
const touchesMissed = (missed: readonly MissedLine[], from: number, to: number) =>
  missed.some((m) => from <= m.t && to >= m.from);

function roomResolver(acts: readonly Act[]) {
  const staticIps = new Map<string, string>();
  const dynamic: { ip: string; room: string; t: number }[] = [];
  for (const a of acts) {
    if (a.kind === 'start' && a.detail?.ips && typeof a.detail.ips === 'object') {
      const ips = a.detail.ips as Record<string, unknown>;
      for (const [room, ip] of Object.entries(ips)) if (typeof ip === 'string') staticIps.set(ip, room);
    } else if ((a.kind === 'office-start' || a.kind === 'churn-start') && a.room && typeof a.detail?.ip === 'string') {
      dynamic.push({ ip: a.detail.ip, room: a.room, t: a.t });
    }
  }
  dynamic.sort((a, b) => a.t - b.t);
  return (ip: string, at: number): string | null => {
    const fixed = staticIps.get(ip);
    if (fixed) return fixed;
    for (let i = dynamic.length - 1; i >= 0; i--) {
      if (dynamic[i]!.ip === ip && dynamic[i]!.t <= at) return dynamic[i]!.room;
    }
    return null;
  };
}

export function judgeEndedByServer(
  _config: SoakConfig,
  acts: readonly Act[],
  read: EndedLogRead,
): { row: JudgeRow; summary: EndedSummary } {
  const name = ENDED_BY_SERVER_ROW;
  const summary = emptySummary(read.missed);
  const cantTell = (detail: string) => ({ row: { name, outcome: 'can-not-tell' as const, detail }, summary });
  if (read.unreadable) return cantTell('ends.log could not be read');
  const died = acts.find(
    (a) => a.kind === 'rig-fault' && (a.detail?.endsDied === true || String(a.detail?.reason ?? '').includes('container ends exited unexpectedly')),
  );
  if (died) return cantTell('connection recorder died during the run');
  if (!read.sawListening) return cantTell('ends.log has no listening line');
  if (!read.endedWithOver) return cantTell('ends.log has no closing over line (recorder stopped unexpectedly)');
  const bigStep = acts.find((a) => a.kind === 'clock-step' && typeof a.detail?.deltaMs === 'number' && Math.abs(a.detail.deltaMs) > 1000);
  if (bigStep) return cantTell(`clock stepped by ${Math.round(bigStep.detail!.deltaMs as number)} ms (> 1000 ms)`);
  if (read.badLines > 0) return cantTell(`${read.badLines} unreadable or disallowed line(s) in ends.log`);

  const resolveRoom = roomResolver(acts);
  const officeRooms = officeRoomsOf(acts);
  const windows = buildAskWindows(acts);
  const kindOf = (room: string): EndedRoomKind =>
    room === 'calm' ? 'calm' : officeRooms.has(room) ? 'office' : room === 'overload' ? 'overload' : 'churn';

  const failures: { t: number; room: string; code: number | null }[] = [];
  const reasons: string[] = [];
  let unknownIp: string | null = null;
  const takeRoom = (ip: string, at: number): string | null => {
    const room = resolveRoom(ip, at);
    if (!room) unknownIp ??= ip;
    return room === RIG_ITSELF ? null : room;
  };

  for (const s of read.notSeen) {
    const room = takeRoom(s.ip, s.openedAt ?? s.t);
    if (!room) continue;
    const kind = kindOf(room);
    summary.byKind[kind].notSeen++;
    if (kind === 'calm' || kind === 'office') reasons.push(`${s.kind} in ${room}`);
  }
  for (const o of read.open) {
    const room = takeRoom(o.ip, o.openedAt ?? o.t);
    if (!room) continue;
    const kind = kindOf(room);
    summary.byKind[kind].open++;
    if ((kind === 'calm' || kind === 'office') && touchesMissed(read.missed, o.openedAt ?? o.t, o.t)) {
      reasons.push(`missed packets during open connection in ${room}`);
    }
  }
  for (const e of [...read.ends].sort((a, b) => a.t - b.t)) {
    if (!e.websocket) continue;
    const room = takeRoom(e.ip, e.t);
    if (!room) continue;
    const kind = kindOf(room);
    const counts = summary.byKind[kind];
    const askedFor = isAskedFor(windows, room, e.t);
    const missed = touchesMissed(read.missed, e.openedAt, e.t);
    if (missed) {
      counts.unknown++;
      if (kind === 'calm' || kind === 'office') reasons.push(`missed packets during connection in ${room}`);
    } else if (e.by === 'client') {
      counts.byClient++;
    } else if (e.saidItLeaves === null) {
      counts.unknown++;
      if ((kind === 'calm' || kind === 'office') && !askedFor) reasons.push(`missing packet before server end in ${room}`);
    } else if (e.saidItLeaves || askedFor) {
      counts.afterLeave++;
    } else if (e.clientSilentMs > SILENCE_LIMIT_MS) {
      counts.afterSilence++;
      if (kind === 'calm' || kind === 'office') failures.push({ t: e.t, room, code: e.code });
    } else {
      counts.stayed++;
      const key = String(e.code ?? 'none');
      counts.stayedByCode[key] = (counts.stayedByCode[key] ?? 0) + 1;
      if (kind === 'calm' || kind === 'office') failures.push({ t: e.t, room, code: e.code });
    }
  }

  if (unknownIp) return cantTell(`unknown client address ${unknownIp} in ends.log`);
  const summaryNote = `calm stayed=${summary.byKind.calm.stayed}, office stayed=${summary.byKind.office.stayed}, overload stayed=${summary.byKind.overload.stayed}, churn stayed=${summary.byKind.churn.stayed}`;
  if (failures.length > 0) {
    const first = failures[0]!;
    return {
      row: {
        name, outcome: 'fails', firstFailureAt: first.t,
        detail: `${failures.length} server end(s) while client wanted to stay (first at ${new Date(first.t).toISOString()}, room "${first.room}", code ${first.code ?? 'none'}); ${summaryNote}`,
      },
      summary,
    };
  }
  if (reasons.length > 0) return cantTell(`${reasons.length} unclear event(s) in calm/office (${reasons[0]}); ${summaryNote}`);
  return { row: { name, outcome: 'holds', detail: `0 server ends while client wanted to stay in calm/office; ${summaryNote}` }, summary };
}

export function endsCostOf(samples: readonly Sample[]): EndsCost | null {
  const mems = samples.map((s) => s.endsMemoryBytes).filter((v): v is number => typeof v === 'number');
  const cpus = samples.filter((s) => typeof s.endsCpuMs === 'number');
  if (mems.length === 0 && cpus.length === 0) return null;
  const highestMb = mems.length > 0 ? Number((Math.max(...mems) / MB).toFixed(1)) : 0;
  let meanCpuCores: number | null = null;
  if (cpus.length >= 2) {
    const first = cpus[0]!;
    const last = cpus[cpus.length - 1]!;
    const wall = last.t - first.t;
    if (wall > 0) meanCpuCores = Number((Math.max(0, last.endsCpuMs! - first.endsCpuMs!) / wall).toFixed(3));
  }
  return { highestMb, meanCpuCores };
}

const fmtStayed = (c: EndedRoomCounts): string => {
  const codes = Object.entries(c.stayedByCode).sort(([a], [b]) => a.localeCompare(b));
  return codes.length === 0 ? String(c.stayed) : `${c.stayed} (${codes.map(([k, v]) => `${k}:${v}`).join(', ')})`;
};

export function formatEndedSection(summary: EndedSummary): string[] {
  const lines = [
    '',
    '## Ended connections',
    '| Room kind | By client | After leave | Wanted to stay | After >15 s silence | Unknown | Not seen | Open |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const kind of ROOM_KINDS) {
    const c = summary.byKind[kind];
    lines.push(`| ${kind} | ${c.byClient} | ${c.afterLeave} | ${fmtStayed(c)} | ${c.afterSilence} | ${c.unknown} | ${c.notSeen} | ${c.open} |`);
  }
  if (summary.missedCount > 0) lines.push(`- Missed intervals: ${summary.missedCount} (${summary.missedPackets} packets)`);
  return lines;
}
