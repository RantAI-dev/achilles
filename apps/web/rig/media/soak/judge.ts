/** Pure judge for the soak rows. A row that could not be measured is never `holds`. */
import { browserMemoryOf } from './browserMemory.ts';
import { calmSound, hasRigFault, judgeCalmAllTime, judgeCalmOverload } from './calmJudge.ts';
import { LATE_PAGE_MS } from './plan.ts';
import { drainReading, judgeFilesAndThreads, judgeMemory, restSamples, toRestReading } from './restJudge.ts';
import { ENDED_BY_SERVER_ROW, endsCostOf, judgeEndedByServer, MISSING_ENDS_ROW, type EndedLogRead } from './endedByServer.ts';
import { CONNECTIONS_ROW, isOwnServer, judgeServerEnds, type ServerEndsRead } from './serverEnds.ts';
import { judgeSession, SESSION_ROW } from './sessionJudge.ts';
import type { SessionLine } from './sessions.ts';
import { sanitizeAct, sanitizeCalmMinute, sanitizeSample } from './validate.ts';
import type {
  Act,
  CalmMinute,
  JudgeRow,
  LkExit,
  NdjsonIssue,
  Sample,
  SampleGap,
  SoakConfig,
  SoakNeeds,
  SoakReport,
} from './types.ts';

const MB = 1024 * 1024;
const HOUR = 3_600_000;
const GAP_LIMIT_MS = 60_000;
const ROOM_GONE_LEAVE_MS = 60_000;
const ROOM_GONE_DROP_MS = 90_000;
const PEOPLE_SETTLE_MS = 40_000;
const PEOPLE_DROP_SETTLE_MS = 90_000;
const OFFICE_RETURN_MS = 30_000;
const OFFICE_GONE_MS = 90_000;
const MAX_SKIPPED_FAULT_SHARE = 0.05;

const apiBounds = (s: Sample) => ({ from: s.apiFrom ?? s.t, to: s.apiTo ?? s.t });
const fmtTime = (t: number, t0: number): string => `+${Math.round((t - t0) / 1000)} s`;

export function findGaps(samples: readonly { t: number }[], t0?: number, endAt?: number): SampleGap[] {
  const gaps: SampleGap[] = [];
  if (t0 !== undefined && samples.length > 0 && samples[0]!.t - t0 > GAP_LIMIT_MS) {
    gaps.push({ from: t0, to: samples[0]!.t, ms: samples[0]!.t - t0 });
  }
  for (let i = 1; i < samples.length; i++) {
    const ms = samples[i]!.t - samples[i - 1]!.t;
    if (ms > GAP_LIMIT_MS) gaps.push({ from: samples[i - 1]!.t, to: samples[i]!.t, ms });
  }
  if (endAt !== undefined && samples.length > 0 && endAt - samples.at(-1)!.t > GAP_LIMIT_MS) {
    gaps.push({ from: samples.at(-1)!.t, to: endAt, ms: endAt - samples.at(-1)!.t });
  }
  return gaps;
}

const gapTouches = (gaps: readonly SampleGap[], start: number, end: number): SampleGap | undefined =>
  gaps.find((g) => g.from < end && g.to > start);

function judgeServer(samples: readonly Sample[], t0: number, lastT: number, gaps: readonly SampleGap[]): JudgeRow {
  const name = 'Server';
  const pids = samples.map((s) => s.server.pid).filter((v): v is number => v !== null);
  const firstPid = pids[0];
  for (const s of samples) {
    if (s.server.running === false) {
      return { name, outcome: 'fails', firstFailureAt: s.t, detail: `server stopped at ${fmtTime(s.t, t0)}` };
    }
    if (firstPid !== undefined && s.server.pid !== null && s.server.pid !== firstPid) {
      return { name, outcome: 'fails', firstFailureAt: s.t, detail: `pid changed ${firstPid} -> ${s.server.pid} at ${fmtTime(s.t, t0)}` };
    }
    if (s.server.restarts !== null && s.server.restarts > 0) {
      return { name, outcome: 'fails', firstFailureAt: s.t, detail: `restarts=${s.server.restarts} at ${fmtTime(s.t, t0)}` };
    }
    if (s.server.panicLines !== null && s.server.panicLines > 0) {
      const at = s.server.firstPanicAt ?? s.t;
      return { name, outcome: 'fails', firstFailureAt: at, detail: `panic line at ${fmtTime(at, t0)}: ${s.server.firstPanicText ?? 'panic'}` };
    }
  }
  const complete = samples.filter(
    (s) => s.server.pid !== null && s.server.running !== null && s.server.restarts !== null && s.server.panicLines !== null,
  );
  if (samples.length === 0 || complete.length === 0) {
    return { name, outcome: 'can-not-tell', detail: 'no complete server state samples recorded' };
  }
  const serverGaps = findGaps(complete, t0, lastT);
  if (serverGaps.length > 0) {
    const g = serverGaps[0]!;
    return { name, outcome: 'can-not-tell', detail: `server unmeasured from ${fmtTime(g.from, t0)} for ${Math.round(g.ms / 1000)} s` };
  }
  if (gaps.length > 0) return { name, outcome: 'can-not-tell', detail: `sample gap of ${Math.round(gaps[0]!.ms / 1000)} s` };
  // A later read covers what a failed one missed, so only the last sample tells how far the log was read.
  const last = samples.at(-1)!;
  if (last.server.panicsReadTo !== undefined && last.server.panicsReadTo < last.t) {
    return { name, outcome: 'can-not-tell', detail: `the server's log was not read after ${fmtTime(last.server.panicsReadTo, t0)}` };
  }
  return { name, outcome: 'holds', detail: `same pid ${firstPid}, 0 restarts, 0 panic lines` };
}

function judgeRooms(acts: readonly Act[], samples: readonly Sample[], t0: number, apiGaps: readonly SampleGap[]): JudgeRow {
  const name = 'Rooms';
  const apiSamples = samples.filter((s) => s.apiRooms !== null);
  if (apiSamples.length === 0) return { name, outcome: 'can-not-tell', detail: 'no room list samples from the server API' };
  const known = new Set<string>(['calm', 'overload']);
  for (const a of acts) if (a.room) known.add(a.room);
  for (const s of apiSamples) {
    for (const r of s.apiRooms!) {
      if (!known.has(r.name)) return { name, outcome: 'fails', firstFailureAt: s.t, detail: `unexpected room "${r.name}" at ${fmtTime(s.t, t0)}` };
    }
  }
  const windows: { room: string; at: number; limitMs: number; closedUntil: number }[] = [];
  const openEmpty = new Map<string, { at: number; limitMs: number }>();
  for (const a of acts) {
    if (!a.room) continue;
    if (a.kind === 'calm-leave' || a.kind === 'churn-leave' || a.kind === 'office-end' || a.kind === 'overload-stop') {
      openEmpty.set(a.room, { at: a.t, limitMs: ROOM_GONE_LEAVE_MS });
    } else if (a.kind === 'churn-kill' || a.kind === 'churn-cut' || a.kind === 'churn-failed' || a.kind === 'office-cut' || a.kind === 'office-failed') {
      openEmpty.set(a.room, { at: a.t, limitMs: ROOM_GONE_DROP_MS });
    } else if (a.kind === 'churn-start' || a.kind === 'churn-return' || a.kind === 'office-start' || a.kind === 'office-return' || a.kind === 'overload-start') {
      const prev = openEmpty.get(a.room);
      if (prev) windows.push({ room: a.room, ...prev, closedUntil: a.t });
      openEmpty.delete(a.room);
    }
  }
  const endAll = Math.max(t0, apiSamples.at(-1)?.t ?? t0);
  for (const [room, prev] of openEmpty) windows.push({ room, ...prev, closedUntil: endAll + 1 });
  let checkedWindows = 0;
  let skippedWindows = 0;
  for (const { room, at, limitMs, closedUntil } of windows) {
    const startCheck = at + limitMs;
    if (closedUntil <= startCheck) continue;
    const windowEnd = Math.min(closedUntil, startCheck + 15_000);
    if (hasRigFault(acts, room, at, windowEnd)) {
      skippedWindows++;
      continue;
    }
    checkedWindows++;
    const late = apiSamples.find((s) => {
      const b = apiBounds(s);
      return b.from >= startCheck && b.to < closedUntil && s.apiRooms!.some((r) => r.name === room);
    });
    if (late) return { name, outcome: 'fails', firstFailureAt: late.t, detail: `room "${room}" still listed ${Math.round((late.t - at) / 1000)} s after emptying` };
    const hit = gapTouches(apiGaps, at, windowEnd);
    if (hit) return { name, outcome: 'can-not-tell', detail: `API silent ${Math.round(hit.ms / 1000)} s during room "${room}" close window` };
  }
  const totalWindows = checkedWindows + skippedWindows;
  if (totalWindows > 0 && skippedWindows / totalWindows > MAX_SKIPPED_FAULT_SHARE) {
    return { name, outcome: 'can-not-tell', detail: `skipped=${skippedWindows}/${totalWindows} closed room window(s) due to rig faults (> 5%)` };
  }
  if (apiGaps.length > 0) return { name, outcome: 'can-not-tell', detail: `API silent for ${Math.round(apiGaps[0]!.ms / 1000)} s (skipped=${skippedWindows})` };
  return { name, outcome: 'holds', detail: `no stray rooms; ${checkedWindows} closed room(s) cleared on time (skipped=${skippedWindows})` };
}

function judgePeople(acts: readonly Act[], samples: readonly Sample[], t0: number, apiGaps: readonly SampleGap[]): JudgeRow {
  const name = 'People';
  const apiSamples = samples.filter((s) => s.apiRooms !== null);
  if (apiSamples.length === 0) return { name, outcome: 'can-not-tell', detail: 'no room list samples from the server API' };
  const lastAct = new Map<string, { t: number; settleMs: number }>();
  const relevant = acts
    .filter((a) => a.room && a.room !== 'overload' && a.kind !== 'rest-start' && a.kind !== 'rest-end')
    .sort((a, b) => a.t - b.t);
  let idx = 0;
  let checked = 0;
  let skippedFault = 0;
  for (const s of apiSamples) {
    const b = apiBounds(s);
    while (idx < relevant.length && relevant[idx]!.t <= b.to) {
      const a = relevant[idx]!;
      const drop = a.kind === 'churn-kill' || a.kind === 'churn-cut' || a.kind === 'churn-failed' || a.kind === 'office-cut' || a.kind === 'office-failed';
      lastAct.set(a.room!, { t: a.t, settleMs: drop ? PEOPLE_DROP_SETTLE_MS : PEOPLE_SETTLE_MS });
      idx++;
    }
    const listed = new Map(s.apiRooms!.map((r) => [r.name, r.people]));
    const rooms = new Set([...Object.keys(s.expectedPeopleByRoom), ...listed.keys()]);
    for (const room of rooms) {
      // The overloaded room drops people on purpose, so it is excluded from People.
      if (room === 'overload') continue;
      const expected = s.expectedPeopleByRoom[room] ?? 0;
      const actual = listed.get(room) ?? 0;
      // Hundreds of rooms that ended would make every share of skipped checks look small.
      if (expected === 0 && actual === 0) continue;
      if (hasRigFault(acts, room, b.from - 95_000, b.to)) {
        skippedFault++;
        continue;
      }
      const last = lastAct.get(room) ?? { t: t0, settleMs: PEOPLE_SETTLE_MS };
      if (b.to - last.t < last.settleMs) continue;
      checked++;
      if (actual !== expected) {
        return { name, outcome: 'fails', firstFailureAt: s.t, detail: `room "${room}" at ${fmtTime(s.t, t0)}: expected ${expected}, listed ${actual}` };
      }
    }
  }
  const total = checked + skippedFault;
  if (total > 0 && skippedFault / total > MAX_SKIPPED_FAULT_SHARE) {
    return { name, outcome: 'can-not-tell', detail: `skipped=${skippedFault}/${total} room check(s) due to rig faults (> 5%)` };
  }
  if (checked === 0) return { name, outcome: 'can-not-tell', detail: `no settled samples to compare participant counts (skipped=${skippedFault})` };
  if (apiGaps.length > 0) return { name, outcome: 'can-not-tell', detail: `API silent for ${Math.round(apiGaps[0]!.ms / 1000)} s (skipped=${skippedFault})` };
  return { name, outcome: 'holds', detail: `${checked} settled room count checks matched (overload excluded, skipped=${skippedFault})` };
}

function judgeOffice(acts: readonly Act[], samples: readonly Sample[], t0: number, apiGaps: readonly SampleGap[]): JudgeRow {
  const name = 'The office';
  const apiSamples = samples.filter((s) => s.apiRooms !== null);
  const cuts = acts.filter((a) => a.kind === 'office-cut' && a.room);
  const failedStarts = acts.filter((a) => a.kind === 'office-failed' && a.room);
  if ((cuts.length === 0 && failedStarts.length === 0) || apiSamples.length === 0) {
    return { name, outcome: 'can-not-tell', detail: apiSamples.length === 0 ? 'no server API samples' : 'no office cut occurred' };
  }
  const skipped: string[] = failedStarts.map((f) => f.room!);
  let checkedReturned = 0;
  let checkedGone = 0;
  for (const cut of cuts) {
    const room = cut.room!;
    const size = cut.people ?? 15;
    const ret = acts.find((a) => a.kind === 'office-return' && a.room === room && a.t >= cut.t);
    const endAct = acts.find((a) => a.kind === 'office-end' && a.room === room && a.t >= cut.t);
    if (hasRigFault(acts, room, cut.t, endAct?.t ?? cut.t + OFFICE_GONE_MS)) {
      if (!skipped.includes(room)) skipped.push(room);
      continue;
    }
    if (ret) {
      const deadline = ret.t + OFFICE_RETURN_MS;
      const seen = apiSamples.some(
        (s) => s.t >= ret.t && s.t <= deadline + 10_000 && (s.apiRooms!.find((r) => r.name === room)?.people ?? 0) >= size,
      );
      if (!seen) {
        const hit = gapTouches(apiGaps, ret.t, deadline);
        if (hit) return { name, outcome: 'can-not-tell', detail: `API silent ${Math.round(hit.ms / 1000)} s during office "${room}" return` };
        return { name, outcome: 'fails', firstFailureAt: deadline, detail: `office "${room}" did not reach ${size} within 30 s of return (${fmtTime(ret.t, t0)})` };
      }
      if (endAct) {
        const beforeEnd = [...apiSamples].reverse().find((s) => apiBounds(s).from >= ret.t && apiBounds(s).to <= endAct.t);
        const count = beforeEnd?.apiRooms!.find((r) => r.name === room)?.people ?? 0;
        if (!beforeEnd || count < size) {
          return { name, outcome: 'fails', firstFailureAt: beforeEnd?.t ?? endAct.t, detail: `office "${room}" had ${count}/${size} at last sample before end` };
        }
      }
      checkedReturned++;
    } else {
      const deadline = cut.t + OFFICE_GONE_MS;
      const still = apiSamples.find((s) => s.t >= deadline && (s.apiRooms!.find((r) => r.name === room)?.people ?? 0) > 0);
      if (still) {
        const count = still.apiRooms!.find((r) => r.name === room)?.people ?? 0;
        return { name, outcome: 'fails', firstFailureAt: still.t, detail: `office "${room}" still had ${count} people 90 s after cut` };
      }
      const hit = gapTouches(apiGaps, cut.t, deadline);
      if (hit) return { name, outcome: 'can-not-tell', detail: `API silent ${Math.round(hit.ms / 1000)} s during office "${room}" drain` };
      checkedGone++;
    }
  }
  const skippedNote = skipped.length > 0 ? `skipped=${skipped.length} (${skipped.join(', ')})` : 'skipped=0';
  const summary = `returned=${checkedReturned}, stayedAway=${checkedGone}, ${skippedNote}`;
  if (skipped.length > 1) return { name, outcome: 'can-not-tell', detail: `too many skipped offices: ${summary}` };
  if (checkedReturned === 0 || checkedGone === 0) return { name, outcome: 'can-not-tell', detail: `need at least one office of each kind: ${summary}` };
  if (apiGaps.length > 0) return { name, outcome: 'can-not-tell', detail: `API silent for ${Math.round(apiGaps[0]!.ms / 1000)} s (${summary})` };
  return { name, outcome: 'holds', detail: summary };
}

function judgeRun(
  config: SoakConfig,
  acts: readonly Act[],
  actualMs: number,
  stopReason: string | undefined,
  gaps: readonly SampleGap[],
): JudgeRow {
  const name = 'The run';
  const memory = acts.find((a) => a.kind === 'rig-fault' && a.detail?.browserMemory === true);
  if (memory) {
    const detail = `fault of the rig: ${String(memory.detail!.reason)} (ran ${Math.round(actualMs / 60_000)} min)`;
    return { name, outcome: 'can-not-tell', detail };
  }
  if (stopReason) return { name, outcome: 'fails', detail: `stopped early after ${Math.round(actualMs / 60_000)} min: ${stopReason}` };
  if (actualMs < config.durationMs - 15_000) return { name, outcome: 'fails', detail: `ran ${Math.round(actualMs / 1000)} s of ${Math.round(config.durationMs / 1000)} s asked` };
  if (gaps.length > 0) {
    const worst = Math.max(...gaps.map((g) => g.ms));
    return { name, outcome: 'can-not-tell', detail: `${gaps.length} sample gap(s) > 60 s (longest ${Math.round(worst / 1000)} s)` };
  }
  return { name, outcome: 'holds', detail: `ran full ${Math.round(actualMs / 60_000)} min with no sample gap > 60 s` };
}

function computeNeeds(samples: readonly Sample[], diskWrittenBytes: number | null): SoakNeeds {
  const mems = samples.map((s) => s.totalContainerMemoryMb).filter((v): v is number => v !== null);
  const peakContainerMemoryMb = mems.length > 0 ? Math.max(...mems) : null;
  let peakCpuCores: number | null = null;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (a.totalContainerCpuMs === null || b.totalContainerCpuMs === null) continue;
    const wall = b.t - a.t;
    if (wall <= 0) continue;
    const cores = Math.max(0, (b.totalContainerCpuMs - a.totalContainerCpuMs) / wall);
    if (peakCpuCores === null || cores > peakCpuCores) peakCpuCores = Number(cores.toFixed(2));
  }
  const actualMs = samples.length >= 2 ? samples[samples.length - 1]!.t - samples[0]!.t : 0;
  const diskWrittenPerHourMb =
    diskWrittenBytes !== null && actualMs > 0 ? Number(((diskWrittenBytes / MB) * (HOUR / actualMs)).toFixed(1)) : null;
  return { peakContainerMemoryMb, diskWrittenPerHourMb, peakCpuCores };
}

const withLimit = (read: ReturnType<typeof browserMemoryOf>, limit: string | undefined) =>
  read ? { ...read, limit: limit ?? 'unknown' } : null;

function collectLkExits(acts: readonly Act[]): LkExit[] {
  const exits: LkExit[] = [];
  for (const a of acts) {
    if (a.kind !== 'rig-fault') continue;
    const reason = typeof a.detail?.reason === 'string' ? a.detail.reason : '';
    const match = /^container (\S+) exited unexpectedly(?::\s*(.*))?$/.exec(reason);
    if (a.detail?.lkExit !== true && !match) continue;
    const part = typeof a.detail?.part === 'string' ? a.detail.part : (match?.[1] ?? 'unknown');
    const lastLog = typeof a.detail?.lastLog === 'string' ? a.detail.lastLog : (match?.[2] ?? '');
    exits.push({
      t: a.t,
      part,
      ...(a.room ? { room: a.room } : {}),
      line: lastLog || '(no log line)',
    });
  }
  return exits;
}

/** Evaluates the soak rows (eleven for our server, ten for others) from recorded files. */
export function judgeSoak(given: {
  config: SoakConfig;
  acts: readonly Act[];
  samples: readonly Sample[];
  calmMinutes: readonly CalmMinute[];
  sessions?: readonly SessionLine[];
  serverEnds?: ServerEndsRead;
  endedLog?: EndedLogRead;
  unreadableFiles?: readonly NdjsonIssue[];
  diskWrittenBytes?: number | null;
}): SoakReport {
  const { config, unreadableFiles = [], diskWrittenBytes = null } = given;
  const acts = given.acts.map(sanitizeAct);
  const samples = given.samples.map(sanitizeSample);
  const calmMinutes = given.calmMinutes.map(sanitizeCalmMinute);
  const t0 = config.startedAt;
  const lastT = Math.max(t0, samples.at(-1)?.t ?? t0, acts.at(-1)?.t ?? t0);
  const actualMs = lastT - t0;
  const stopReason = acts.find((a) => a.kind === 'stop-reason')?.detail?.reason as string | undefined;
  const gaps = findGaps(samples, t0, lastT);
  const apiGaps = findGaps(samples.filter((s) => s.apiRooms !== null), t0, lastT);
  const calmOverload = judgeCalmOverload(config, acts, samples, calmMinutes, lastT, gaps);
  const ended = given.endedLog ? judgeEndedByServer(config, acts, given.endedLog, samples) : undefined;
  const endedRow = ended?.row ?? (config.runId ? MISSING_ENDS_ROW : undefined);
  const connections = isOwnServer(config.recipeName)
    ? [judgeServerEnds(config, acts, given.serverEnds, { samples, sessions: given.sessions })]
    : [];

  const rawRows: JudgeRow[] = [
    judgeServer(samples, t0, lastT, gaps),
    judgeMemory(config, acts, samples, gaps),
    judgeFilesAndThreads(config, acts, samples, gaps),
    judgeRooms(acts, samples, t0, apiGaps),
    judgePeople(acts, samples, t0, apiGaps),
    judgeCalmAllTime(config, acts, samples, calmMinutes, t0, lastT, gaps),
    judgeSession(config, acts, given.sessions ?? [], lastT),
    calmOverload.row,
    judgeOffice(acts, samples, t0, apiGaps),
    ...connections,
    ...(endedRow ? [endedRow] : []),
    judgeRun(config, acts, actualMs, stopReason, gaps),
  ];

  const actsCorrupt = unreadableFiles.find((u) => u.file === 'acts.ndjson' && !u.onlyLast);
  const samplesCorrupt = unreadableFiles.find((u) => u.file === 'samples.ndjson' && !u.onlyLast);
  // The last sample of a run that came to its end is the one that read the server's log last.
  const lastSampleLost = acts.some((a) => a.kind === 'end') && unreadableFiles.some((u) => u.file === 'samples.ndjson' && u.onlyLast);
  const calmCorrupt = unreadableFiles.find((u) => u.file === 'calm-minutes.ndjson' && !u.onlyLast);
  const actsAffected = new Set(['Rooms', 'People', 'The office', 'Calm room, all the time', 'Calm room beside the overloaded one', SESSION_ROW, CONNECTIONS_ROW, ENDED_BY_SERVER_ROW]);
  const samplesAffected = new Set(['Server', 'Memory', 'Open files, threads', 'Rooms', 'People', 'The office', 'Calm room, all the time', 'The run']);
  const calmAffected = new Set(['Calm room, all the time', 'Calm room beside the overloaded one']);
  const sessionsCorrupt = unreadableFiles.find((u) => u.file === 'sessions.ndjson' && !u.onlyLast);
  const rows = rawRows.map((row): JudgeRow => {
    if (actsCorrupt && actsAffected.has(row.name)) {
      return { name: row.name, outcome: 'can-not-tell', detail: `acts.ndjson had ${actsCorrupt.unreadable} unreadable line(s) beyond the last` };
    }
    if (samplesCorrupt && row.outcome === 'holds' && samplesAffected.has(row.name)) {
      return { name: row.name, outcome: 'can-not-tell', detail: `samples.ndjson had ${samplesCorrupt.unreadable} unreadable line(s) (${row.detail})` };
    }
    if (lastSampleLost && row.outcome === 'holds' && row.name === 'Server') {
      return { name: row.name, outcome: 'can-not-tell', detail: `the last sample is unreadable (${row.detail})` };
    }
    if (calmCorrupt && row.outcome === 'holds' && calmAffected.has(row.name)) {
      return { name: row.name, outcome: 'can-not-tell', detail: `calm-minutes.ndjson had ${calmCorrupt.unreadable} unreadable line(s) (${row.detail})` };
    }
    if (sessionsCorrupt && row.outcome === 'holds' && row.name === SESSION_ROW) {
      return { name: row.name, outcome: 'can-not-tell', detail: `not shown: sessions.ndjson had ${sessionsCorrupt.unreadable} unreadable line(s)` };
    }
    return row;
  });

  const anyFail = rows.some((r) => r.outcome === 'fails');
  const allHold = rows.every((r) => r.outcome === 'holds');
  const pass = config.rehearsal ? !anyFail : allHold;
  const headline = config.rehearsal
    ? anyFail ? 'REHEARSAL, FAIL' : 'REHEARSAL, all rows that can be told hold'
    : allHold ? 'PASS' : 'FAIL';
  const exitCode = stopReason === 'interrupted' ? 130 : pass ? 0 : 1;

  const rests = restSamples(acts, samples).map(toRestReading);
  const lkExits = collectLkExits(acts);
  const firstRest = rests.find((r) => r.memoryBytes !== null);
  const lastRest = [...rests].reverse().find((r) => r.memoryBytes !== null);
  const joinsDiff = firstRest && lastRest ? lastRest.joinsSinceStart - firstRest.joinsSinceStart : 0;
  const memoryPerJoinBytes = firstRest && lastRest && joinsDiff > 0 ? (lastRest.memoryBytes! - firstRest.memoryBytes!) / joinsDiff : null;

  return {
    pass,
    headline,
    exitCode,
    recipeName: config.recipeName,
    rehearsal: config.rehearsal,
    seed: config.seed,
    durationMs: config.durationMs,
    actualMs,
    stopReason,
    rows,
    rests,
    memoryPerJoinBytes,
    drain: drainReading(acts, samples),
    gaps,
    apiGaps,
    ...(unreadableFiles.length > 0 ? { unreadableFiles: [...unreadableFiles] } : {}),
    ...(lkExits.length > 0 ? { lkExits } : {}),
    needs: { ...computeNeeds(samples, diskWrittenBytes), browserMemory: withLimit(browserMemoryOf(samples), config.browserMemory), endsCost: endsCostOf(samples) },
    calmSummary: calmOverload.summary,
    soundByWay: calmSound(acts, calmMinutes, lastT),
    ...(ended ? { endedSummary: ended.summary } : {}),
    latePageTried: acts.some((a) => a.kind === 'calm-reload-start' && a.detail?.comesBack !== true && a.t - config.startedAt >= LATE_PAGE_MS),
  };
}
