/** Incremental calm-room reader: tracks disconnects/reconnects and builds per-minute frozen/sound stats. */
import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pictureMetrics } from '../metrics/pictures.ts';
import { soundGone } from '../metrics/sound.ts';
import { validity } from '../metrics/validity.ts';
import { soundOf, type Watched } from '../metrics/watch.ts';
import type { RigEvent, StepMark } from '../types.ts';
import type { CalmMinute } from './types.ts';

const MINUTE_MS = 60_000;
const KEEP_MS = 180_000;
const MAX_THROTTLED = 0.05;

export interface CalmWatcher {
  /** Polls new lines from `events.ndjson` and returns disconnect/reconnect counts since the last call. */
  drainCounters(): { disconnects: number; reconnects: number };
  /** Computes and appends the latest completed calm minute to `calm-minutes.ndjson`. */
  flushMinutes(
    now: number,
    context: (t: number) => { overloadOn: boolean; reloading: boolean },
    browserThrottledShare?: number | null,
  ): CalmMinute[];
}

export function openCalmWatcher(outDir: string, people: readonly string[]): CalmWatcher {
  const eventsPath = join(outDir, 'events.ndjson');
  const minutesPath = join(outDir, 'calm-minutes.ndjson');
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
  let nextMinuteStart: number | null = null;
  // Remember each sender's latest melody-start so soundGone keeps working after pruning older events.
  const melodyAnchors = new Map<string, RigEvent>();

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
      } catch {
        continue;
      }
      if (nextMinuteStart === null) nextMinuteStart = ev.t;
      if (ev.k === 'melody-start') melodyAnchors.set(`${ev.who}:${ev.source}`, ev);
      if (ev.k === 'state') {
        if (ev.name === 'disconnected') {
          pendingDisc++;
          minuteDisc++;
        } else if (ev.name === 'reconnecting' || ev.name === 'signalReconnecting' || ev.name === 'reconnected') {
          pendingRec++;
          minuteRec++;
        }
      }
      // Keep only events needed for picture/sound metrics in the rolling window.
      if (ev.k === 'picture' || ev.k === 'tone' || ev.k === 'clock' || ev.k === 'melody-start' || ev.k === 'stats') {
        recent.push(ev);
      }
    }
  }

  return {
    drainCounters() {
      readNew();
      const out = { disconnects: pendingDisc, reconnects: pendingRec };
      pendingDisc = 0;
      pendingRec = 0;
      return out;
    },

    flushMinutes(now, context, browserThrottledShare = null) {
      readNew();
      if (nextMinuteStart === null) return [];
      const written: CalmMinute[] = [];
      while (nextMinuteStart !== null && nextMinuteStart + MINUTE_MS <= now - 2000) {
        const start: number = nextMinuteStart;
        const end = start + MINUTE_MS;
        const mark: StepMark = { step: 'clean', start, end };
        const events = [...melodyAnchors.values(), ...recent];
        let frozenSum = 0;
        let frozenCount = 0;
        let soundSum = 0;
        let soundCount = 0;
        for (const watch of watches) {
          const pic = pictureMetrics(events, watch, mark);
          if (pic.picturesPerSecond > 0 || pic.frozenMs > 0) {
            frozenSum += pic.frozenMs;
            frozenCount++;
          }
          const snd = soundGone(events, soundOf(watch), mark);
          if (snd && !snd.unsteady) {
            soundSum += snd.goneMs;
            soundCount++;
          }
        }
        const ctx = context(start + MINUTE_MS / 2);
        const share = browserThrottledShare ?? 0;
        const check = validity({
          events,
          steps: [mark],
          senders: people.map((who) => ({ who, source: 'camera', fps: 15 })),
          throttledShare: { browser: share },
        });
        const loadReasons = check.reasons.filter((r) => r.kind === 'load');
        const voided = !ctx.reloading && (share > MAX_THROTTLED || loadReasons.length > 0);
        const minute: CalmMinute = {
          start,
          end,
          overloadOn: ctx.overloadOn,
          reloading: ctx.reloading,
          browserThrottledShare,
          ...(voided ? { voided: true, voidReason: loadReasons[0]?.text ?? `browser throttled ${(share * 100).toFixed(1)}%` } : {}),
          frozenMs: frozenCount > 0 ? Math.round(frozenSum / frozenCount) : null,
          soundGoneMs: soundCount > 0 ? Math.round(soundSum / soundCount) : null,
          disconnects: minuteDisc,
          reconnects: minuteRec,
        };
        minuteDisc = 0;
        minuteRec = 0;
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
