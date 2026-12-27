/** What one side of a pair gave, read from its events and from what was done when. */
import { melodyStartOf } from '../metrics/clock.ts';
import { median } from '../metrics/median.ts';
import { heardSpans, toneGrid } from '../metrics/melodyTrack.ts';
import { backToTop, pictureMetrics } from '../metrics/pictures.ts';
import { filledIn, soundGone } from '../metrics/sound.ts';
import { validity } from '../metrics/validity.ts';
import { personOf, picturesOf, tonesOf, type Watched } from '../metrics/watch.ts';
import { SIZES } from '../page/sizes.ts';
import { numberOf } from '../signal/people.ts';
import { unwrapStamp } from '../signal/strip.ts';
import { upFaults, type UpMark } from '../stack/shape.ts';
import { WATCH_MS } from '../starts/driveShare.ts';
import { firstSoundAt } from '../starts/joinNumbers.ts';
import { isSharp } from '../starts/shareNumbers.ts';
import { numberFor, SHARER as BEN, THIRD as CLEO, VIEWER as ANA } from '../starts/stage.ts';
import type { RigEvent, Source } from '../types.ts';

export type CaseId = 'a' | 'b' | 'c' | 'd';
/** A number, null for "never", or why there is no number. */
export type Value = number | null | { missing: string };

export interface CaseRun {
  id: CaseId;
  attempt: number;
  load: number;
  /** ana's tracks of this case are published from here on. */
  published: number;
  /** Ben and cleo are judged from `start` for WATCHED_MS, and the case is void when `end` comes earlier. */
  start: number;
  end: number;
  slow: UpMark | null;
  /** b: when the share was asked for. c: when each unmute was. */
  commands: number[];
  /** c: when the mute before each unmute was asked. Older runs do not say it. */
  mutes?: number[];
  throttled: Record<string, number>;
  /** Commands to ana's page that did not work. */
  failed: string[];
  void: string[];
}

export interface CaseValues {
  own: Record<string, Value>;
  others: Record<'frozen' | 'gone', Value>;
  /** Who was disconnected or had to reconnect. */
  lost: string[];
}

/** How long the tracks are on after an unmute in c. */
export const ON_MS = 20_000;
// Each server is read for the same lengths, however long its own run took.
/** How long the line is slow. What is measured while it is slow is read for this long. */
export const SLOW_MS: Record<CaseId, number> = { a: 60_000, b: 60_000, c: 6 * ON_MS, d: 40_000 };
/** How long each unmute of c is watched: short enough to fit the slow time after mutes that took a while. */
export const UNMUTED_MS = 17_000;
/** What the line lets through while it is slow. */
export const SLOW_KBIT: Record<CaseId, number> = { a: 100, b: 400, c: 400, d: 200 };
/** How long ben and cleo are judged, from the start of the case. */
export const WATCHED_MS: Record<CaseId, number> = { a: 60_000, b: 60_000, c: 120_000, d: 105_000 };
/** How long the way back is watched in d, from when the line was free again. */
export const RECOVERY_MS = 45_000;
// Up to this much may be missing at the end of d: the events kept after it hold the rest, so nothing is cut.
const RECOVERY_SHORT_MS = 1000;
/** After a mute, what was already on the way may still arrive for this long. */
const MUTE_SETTLES_MS = 2000;
const AFTER_SOUND_MS = 10_000;
const FULL_FOR_MS = 3000;
/** What was heard comes in pieces of one second. */
export const TAIL_MS = 1500;
const LOST = ['disconnected', 'reconnecting', 'signalReconnecting'];
const VIEWERS = [BEN, CLEO];
const BETWEEN = [{ viewer: CLEO, from: BEN }, { viewer: BEN, from: CLEO }];

const step = (start: number, end: number) => ({ step: 'clean' as const, start, end });
const of = (viewer: string, from: string, source: Source): Watched => ({ viewer, from, source });

/** The events of one case: what ana sent before it would answer for this one. */
export function caseEvents(events: readonly RigEvent[], { published, end }: CaseRun): RigEvent[] {
  return events.filter(
    (e) => e.k === 'clock' || (e.k === 'melody-start' && e.who !== ANA) || (e.t >= published && e.t <= end + TAIL_MS),
  );
}

/** The worse of two viewers: "never" before a missing number, and that before the larger one. */
export function worst(values: readonly Value[]): Value {
  if (values.includes(null)) return null;
  return values.find((v) => typeof v === 'object') ?? Math.max(...(values as number[]));
}

export function middle(values: readonly Value[]): Value {
  const missing = values.find((v) => v !== null && typeof v === 'object');
  const told = values.filter((v): v is number | null => v === null || typeof v === 'number');
  // Of three unmutes one may be lost to the instrument.
  if (missing && told.length < 2) return missing;
  // `??` would take the median "never", which is null, for no value.
  const found = median(told);
  return found === undefined ? { missing: 'no unmute was reached' } : found;
}

function sound(events: readonly RigEvent[], watch: Watched, start: number, end: number): Record<'gone' | 'stretched' | 'filled', Value> {
  const heard = soundGone(events, watch, step(start, end));
  const why = !heard ? 'no melody to compare with' : heard.unsteady ? 'the sound device paused too often' : null;
  const filled = filledIn(events, watch, step(start, end));
  return {
    gone: why ? { missing: why } : heard!.goneMs,
    stretched: why ? { missing: why } : heard!.stretchedMs,
    filled: filled.percent ?? { missing: `filled share: ${'reason' in filled ? filled.reason : ''}` },
  };
}

/** New pictures of ana painted after `asked`, so that none of before counts. */
function after(events: readonly RigEvent[], watch: Watched, asked: number, until: number) {
  const number = numberOf(numberFor(ANA), watch.source);
  return picturesOf(events, watch).filter(
    (p) => p.saw === number && p.stamp !== null && unwrapStamp(p.stamp, p.t) >= asked && p.t >= asked && p.t <= until,
  );
}

const since = (t: number | undefined, asked: number): Value => (t === undefined ? null : t - asked);

function seenBy(viewer: string, events: readonly RigEvent[], run: CaseRun, slow: UpMark): Record<string, Value>[] {
  const mic = of(viewer, ANA, 'microphone');
  const camera = of(viewer, ANA, 'camera');
  const slowUntil = slow.start + SLOW_MS[run.id];
  const whileSlow = sound(events, mic, slow.start, slowUntil);
  if (run.id === 'a') return [whileSlow];
  if (run.id === 'b') {
    const share = of(viewer, ANA, 'screen_share');
    const asked = run.commands[0]!;
    const pictures = after(events, share, asked, slowUntil);
    const first = pictures[0]?.t;
    return [{
      gone: whileSlow.gone,
      filled: whileSlow.filled,
      firstPicture: since(first, asked),
      sharp: since(pictures.find(isSharp)?.t, asked),
      // As long as `starts/` watches a share, which is what its limit was set on.
      frozen: first === undefined ? null : pictureMetrics(events, share, step(first, Math.min(first + WATCH_MS, slowUntil))).frozenMs,
    }];
  }
  if (run.id === 'c') {
    return run.commands.map((asked) => {
      const until = Math.min(asked + UNMUTED_MS, slowUntil);
      const found = firstSoundAt(tonesOf(events, mic), asked);
      const first = found !== null && found < until ? found : null;
      const pictures = after(events, camera, asked, until);
      return {
        firstSound: since(first ?? undefined, asked),
        firstPicture: since(pictures[0]?.t, asked),
        fullHeight: since(pictures.find(({ height }) => height >= SIZES.small.height)?.t, asked),
        gone: first === null ? null : sound(events, mic, first, Math.min(first + AFTER_SOUND_MS, until)).gone,
      };
    });
  }
  const full = backToTop(events, camera, step(slow.end, slow.end + RECOVERY_MS), SIZES.small.height, FULL_FOR_MS);
  return [{
    gone: whileSlow.gone,
    filled: whileSlow.filled,
    frozen: pictureMetrics(events, camera, step(slow.start, slowUntil)).frozenMs,
    fullHeight: full.never ? null : full.ms,
  }];
}

/** `events` are those of the case. */
export function valuesOf(events: readonly RigEvent[], run: CaseRun): CaseValues {
  const lost = events.flatMap((e) => (e.k === 'state' && LOST.includes(e.name) ? [`${e.who} ${e.name}`] : []));
  const watchedUntil = run.start + WATCHED_MS[run.id];
  const between = BETWEEN.map(({ viewer, from }) => ({
    frozen: pictureMetrics(events, of(viewer, from, 'camera'), step(run.start, watchedUntil)).frozenMs,
    gone: sound(events, of(viewer, from, 'microphone'), run.start, watchedUntil).gone,
  }));
  const others = { frozen: worst(between.map((b) => b.frozen)), gone: worst(between.map((b) => b.gone)) };
  const own: CaseValues['own'] = {};
  if (run.slow) {
    // One list per viewer, one entry per unmute in c and one in the other cases.
    const seen = VIEWERS.map((viewer) => seenBy(viewer, events, run, run.slow!));
    for (const metric of Object.keys(seen[0]![0] ?? {})) {
      own[metric] = middle(seen[0]!.map((_, i) => worst(seen.map((viewer) => viewer[i]![metric]!))));
    }
  }
  return { own, others, lost: [...new Set(lost)] };
}

/** An unmute says nothing when ana was still heard or seen before it. Heard is what it is after the unmute. */
function mutedFaults(events: readonly RigEvent[], { commands, mutes }: CaseRun): string[] {
  const number = numberOf(numberFor(ANA), 'camera');
  return commands.flatMap((asked, i) => {
    const from = (mutes?.[i] ?? asked - ON_MS) + MUTE_SETTLES_MS;
    const quiet = (t: number) => t >= from && t < asked;
    // Where her sound began for each viewer, and whether its three hops were over before the unmute.
    const sounds = VIEWERS.flatMap((viewer) => {
      const tones = tonesOf(events, of(viewer, ANA, 'microphone'));
      const found = firstSoundAt(tones, from);
      return found !== null && found < asked ? [found + 3 * tones[0]!.hop <= asked] : [];
    });
    const seen = VIEWERS.some((viewer) =>
      picturesOf(events, of(viewer, ANA, 'camera')).some(
        (p) => p.saw === number && p.stamp !== null && quiet(unwrapStamp(p.stamp, p.t)),
      ));
    const still = (what: string) => `ana was still ${what} while muted (unmute ${i + 1})`;
    // A sound that reaches past the unmute has words of its own, so that such cases can be counted.
    const heard = sounds.includes(true) ? [still('heard')] : sounds.length ? [`ana was heard as she was unmuted (unmute ${i + 1})`] : [];
    return [...heard, ...(seen ? [still('seen')] : [])];
  });
}

/** A viewer who never had ana's melody says nothing by not having it while the line is slow. */
function unheardFaults(events: readonly RigEvent[], { published, slow }: CaseRun, side: string): string[] {
  if (!slow) return [];
  const startOf = melodyStartOf(events);
  return VIEWERS.flatMap((viewer) => {
    const mic = of(viewer, ANA, 'microphone');
    const person = personOf(events, mic);
    const grid = toneGrid(tonesOf(events, mic));
    if (person !== undefined && grid) {
      const [first, last] = [published, slow.start].map((t) => Math.max(0, Math.floor((t - grid.base) / grid.hop)));
      const before = { base: grid.base + first! * grid.hop, hop: grid.hop, symbols: grid.symbols.subarray(first, last) };
      if (heardSpans(before, person, startOf).length > 0) return [];
    }
    return [`${viewer} did not hear ana on ${side} before the line was slowed`];
  });
}

/** Whether the line was as set, and slow and watched for as long as on every server. */
function lineFaults({ id, end, slow, commands }: CaseRun): string[] {
  if (!slow) return ['the line was not slowed'];
  const reasons = upFaults(slow, SLOW_KBIT[id]);
  if (id === 'c' && commands.some((asked) => asked + UNMUTED_MS > slow.start + SLOW_MS.c)) {
    reasons.push('an unmute came too late for its whole window');
  }
  if (slow.end < slow.start + SLOW_MS[id]) reasons.push('the line was slow for less than planned');
  if (id === 'd' && end < slow.end + RECOVERY_MS - RECOVERY_SHORT_MS) reasons.push('the way back was watched for less than planned');
  return reasons;
}

/** Why a case does not count: the instrument's load, a clock, a command, or a line that was not as set. */
export function voidReasons(events: readonly RigEvent[], run: CaseRun, side = 'this side'): string[] {
  const { id, start, end, throttled: throttledShare, commands } = run;
  const cameras = id === 'c' || id === 'd' ? [BEN, CLEO, ANA] : [BEN, CLEO];
  const judged = (from: number, senders: { who: string; source: Source; fps: number }[]) =>
    validity({ events, steps: [step(from, end)], senders, throttledShare }).reasons.map(({ text }) => text);
  const reasons = judged(start, cameras.map((who) => ({ who, source: 'camera', fps: SIZES.small.fps })));
  if (id === 'b') {
    const painted = events.find((e) => e.k === 'painted' && e.source === 'screen_share' && e.t >= commands[0]!);
    reasons.push(...judged(painted?.t ?? commands[0]!, [{ who: ANA, source: 'screen_share', fps: SIZES.screen.fps }]));
  }
  for (const { viewer, from } of [...VIEWERS.map((viewer) => ({ viewer, from: ANA })), ...BETWEEN]) {
    const unsteady = soundGone(events, of(viewer, from, 'microphone'), step(start, end))?.unsteady;
    if (unsteady) reasons.push(`${viewer}: the sound device paused too often`);
  }
  // With a command that did not work, the case was not the planned one.
  reasons.push(...run.failed, ...unheardFaults(events, run, side));
  if (id === 'c') reasons.push(...mutedFaults(events, run));
  if (end < start + WATCHED_MS[id]) reasons.push('ben and cleo were watched for less than planned');
  return [...new Set([...reasons, ...lineFaults(run)])];
}
