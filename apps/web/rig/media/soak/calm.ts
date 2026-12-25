/** Incremental calm-room reader: tracks disconnects/reconnects and builds per-way minute stats. */
import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pictureMetrics } from '../metrics/pictures.ts';
import { soundGone } from '../metrics/sound.ts';
import { validity } from '../metrics/validity.ts';
import { soundOf, type Watched } from '../metrics/watch.ts';
import { settledStep } from '../metrics/clock.ts';
import type { RigEvent, StepMark } from '../types.ts';
import { absences, reloadSpans } from './reloads.ts';
import { appendSession, saidAbout, SESSIONS } from './sessions.ts';
import type { Act, CalmMinute, CalmWayMetric, OverloadWindowState } from './types.ts';

const MINUTE_MS = 60_000;
const KEEP_MS = 180_000;
const MAX_THROTTLED = 0.05;
/** The clocks of a page and of the runner differ a little. */
const CLOCK_SLACK_MS = 1000;

const judgedMs = (events: readonly RigEvent[], from: string, mark: StepMark): number | undefined => {
  const part = settledStep(events, from, mark);
  return part ? part.end - part.start : undefined;
};

export interface MinuteContext {
  overloadState: OverloadWindowState;
  resting: boolean;
  reloading: boolean;
}

export interface CalmWatcher {
  /** Starts judging calm minutes once all three people have joined and published. */
  markReady(at: number): void;
  /** Stops counting disconnects/reconnects once the calm room begins leaving. */
  markLeft(at: number): void;
  /** Takes note of the reload acts, to know whose words about a lost connection are excused. */
  noteAct(act: Act): void;
  /** Whether the client of this person has said `name` at `since` or later. */
  told(who: string, name: string, since: number): boolean;
  /** Polls new lines from `events.ndjson` and returns disconnect/reconnect counts since the last call. */
  drainCounters(): { disconnects: number; reconnects: number; strayDisconnects: number; strayReconnects: number };
  /** Computes and appends completed calm minutes to `calm-minutes.ndjson`. */
  flushMinutes(
    now: number,
    context: (start: number, end: number) => MinuteContext,
    browserThrottledShare?: number | null,
  ): CalmMinute[];
}

export function openCalmWatcher(
  outDir: string,
  people: readonly string[],
  getWallOffset: () => number = () => 0,
): CalmWatcher {
  const eventsPath = join(outDir, 'events.ndjson');
  const minutesPath = join(outDir, 'calm-minutes.ndjson');
  const stays = people.at(-1)!;
  const watches: Watched[] = people.flatMap((viewer) =>
    people.filter((from) => from !== viewer).map((from) => ({ viewer, from, source: 'camera' as const })),
  );

  let offset = 0;
  let carry = '';
  let recent: RigEvent[] = [];
  let pendingDisc = 0;
  let pendingRec = 0;
  let minuteDisc = 0;
  let minuteRec = 0;
  let pendingStray = { disc: 0, rec: 0 };
  let minuteStray = { disc: 0, rec: 0 };
  const reloadActs: Act[] = [];
  const reloading = (who: string, t: number) =>
    reloadSpans(reloadActs, Infinity).some((s) => s.who === who && t >= s.start - CLOCK_SLACK_MS && t < s.end);
  let minuteUnreadable = 0;
  let readyAt: number | null = null;
  let leftAt: number | null = null;
  let nextMinuteStart: number | null = null;
  // Remember each sender's latest melody-start so soundGone keeps working after pruning older events.
  const melodyAnchors = new Map<string, RigEvent>();
  /** When each client last said each thing about its connection. */
  const lastSaid = new Map<string, number>();

  function readNew() {
    if (!existsSync(eventsPath)) return;
    const size = statSync(eventsPath).size;
    if (size <= offset) return;
    const len = size - offset;
    const buf = Buffer.alloc(len);
    const fd = openSync(eventsPath, 'r');
    try {
      readSync(fd, buf, 0, len, offset);
    } finally {
      closeSync(fd);
    }
    offset = size;
    const text = carry + buf.toString('utf8');
    const parts = text.split('\n');
    carry = parts.pop() ?? '';
    for (const line of parts) {
      if (!line.trim()) continue;
      let ev: RigEvent;
      try {
        ev = JSON.parse(line) as RigEvent;
        if (typeof ev !== 'object' || ev === null || typeof ev.t !== 'number' || !Number.isFinite(ev.t)) {
          minuteUnreadable++;
          continue;
        }
        // Align page-stamped Date.now() timestamps onto the runner's monotonic clock.
        ev = { ...ev, t: ev.t - getWallOffset() };
      } catch {
        minuteUnreadable++;
        continue;
      }
      if (ev.k === 'melody-start') melodyAnchors.set(`${ev.who}:${ev.source}`, ev);
      if (ev.k === 'state') lastSaid.set(`${ev.who} ${ev.name}`, ev.t);
      if (ev.k === 'state' && (leftAt === null || ev.t < leftAt) && (readyAt === null || ev.t >= readyAt)) {
        const line = saidAbout(ev, stays);
        if (line) appendSession(join(outDir, SESSIONS), line);
        const stray = reloading(ev.who, ev.t) ? 0 : 1;
        if (ev.name === 'disconnected') {
          pendingDisc++;
          minuteDisc++;
          pendingStray.disc += stray;
          minuteStray.disc += stray;
        } else if (ev.name === 'reconnecting' || ev.name === 'signalReconnecting' || ev.name === 'reconnected') {
          pendingRec++;
          minuteRec++;
          pendingStray.rec += stray;
          minuteStray.rec += stray;
        }
      }
      if (
        ev.k === 'picture' ||
        ev.k === 'tone' ||
        ev.k === 'clock' ||
        ev.k === 'melody-start' ||
        ev.k === 'stats' ||
        ev.k === 'painted' ||
        ev.k === 'stall'
      ) {
        recent.push(ev);
      }
    }
  }

  return {
    markReady(at) {
      readyAt = at;
      nextMinuteStart = at;
    },
    markLeft(at) {
      leftAt = at;
    },
    noteAct(act) {
      if (act.kind.startsWith('calm-reload-')) reloadActs.push(act);
    },
    told(who, name, since) {
      readNew();
      return (lastSaid.get(`${who} ${name}`) ?? -Infinity) >= since;
    },
    drainCounters() {
      readNew();
      const out = {
        disconnects: pendingDisc,
        reconnects: pendingRec,
        strayDisconnects: pendingStray.disc,
        strayReconnects: pendingStray.rec,
      };
      pendingDisc = 0;
      pendingRec = 0;
      pendingStray = { disc: 0, rec: 0 };
      return out;
    },

    flushMinutes(now, context, browserThrottledShare = null) {
      readNew();
      if (nextMinuteStart === null) return [];
      const limitEnd = leftAt !== null ? Math.min(now - 2000, leftAt) : now - 2000;
      const written: CalmMinute[] = [];
      while (nextMinuteStart !== null && nextMinuteStart + MINUTE_MS <= limitEnd) {
        const start: number = nextMinuteStart;
        const end = start + MINUTE_MS;
        const mark: StepMark = { step: 'clean', start, end };
        const events = [...melodyAnchors.values(), ...recent];
        const ways: CalmWayMetric[] = [];
        let frozenSum = 0;
        let frozenCount = 0;
        let soundSum = 0;
        let soundCount = 0;
        for (const watch of watches) {
          const pic = pictureMetrics(events, watch, mark);
          const hasPic = pic.picturesPerSecond > 0;
          const snd = soundGone(events, soundOf(watch), mark);
          const soundReason = snd === null ? 'no-melody' : snd.unsteady ? 'unsteady-clock' : null;
          ways.push({
            viewer: watch.viewer,
            from: watch.from,
            frozenMs: hasPic ? pic.frozenMs : null,
            picturesPerSecond: Number(pic.picturesPerSecond.toFixed(2)),
            soundGoneMs: snd && !snd.unsteady ? snd.goneMs : null,
            soundReason,
            ...(snd ? { soundJudgedMs: judgedMs(events, watch.from, mark) } : {}),
          });
          if (hasPic) {
            frozenSum += pic.frozenMs;
            frozenCount++;
          }
          if (snd && !snd.unsteady) {
            soundSum += snd.goneMs;
            soundCount++;
          }
        }
        const ctx = context(start, end);
        // A page that never came back paints nothing, which would void every minute after it.
        const gone = absences(reloadSpans(reloadActs, Infinity)).filter((a) => a.end === Infinity && a.start < start);
        const throttledMissing = browserThrottledShare === null;
        const share = browserThrottledShare ?? 0;
        const check = validity({
          events,
          steps: [mark],
          senders: people.filter((who) => !gone.some((a) => a.who === who)).map((who) => ({ who, source: 'camera', fps: 15 })),
          throttledShare: { browser: share },
        });
        const loadReasons = check.reasons.filter((r) => r.kind === 'load');
        const voided = !ctx.reloading && (throttledMissing || minuteUnreadable > 0 || share > MAX_THROTTLED || loadReasons.length > 0);
        const voidReason = throttledMissing
          ? 'browser throttling unreadable'
          : minuteUnreadable > 0
            ? `${minuteUnreadable} unreadable event line(s)`
            : loadReasons[0]?.text ?? `browser throttled ${(share * 100).toFixed(1)}%`;
        const minute: CalmMinute = {
          start,
          end,
          overloadOn: ctx.overloadState === 'on',
          overloadState: ctx.overloadState,
          resting: ctx.resting,
          reloading: ctx.reloading,
          browserThrottledShare,
          ...(voided ? { voided: true, voidReason } : {}),
          frozenMs: frozenCount > 0 ? Math.round(frozenSum / frozenCount) : null,
          soundGoneMs: soundCount > 0 ? Math.round(soundSum / soundCount) : null,
          ways,
          disconnects: minuteDisc,
          reconnects: minuteRec,
          strayDisconnects: minuteStray.disc,
          strayReconnects: minuteStray.rec,
        };
        minuteDisc = 0;
        minuteRec = 0;
        minuteStray = { disc: 0, rec: 0 };
        minuteUnreadable = 0;
        appendFileSync(minutesPath, `${JSON.stringify(minute)}\n`);
        written.push(minute);
        nextMinuteStart = end;
      }
      const cutoff = now - KEEP_MS;
      if (recent.length > 0 && recent[0]!.t < cutoff) {
        recent = recent.filter((e) => e.t >= cutoff);
      }
      return written;
    },
  };
}
