/** What one side of a pair gave, read from its events and from what was done when. */
import { median } from '../metrics/median.ts';
import { backToTop, pictureMetrics } from '../metrics/pictures.ts';
import { filledIn, soundGone } from '../metrics/sound.ts';
import { validity } from '../metrics/validity.ts';
import { picturesOf, tonesOf, type Watched } from '../metrics/watch.ts';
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
  /** Ben and cleo are judged between these. */
  start: number;
  end: number;
  slow: UpMark | null;
  /** b: when the share was asked for. c: when each unmute was. */
  commands: number[];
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
  const whileSlow = sound(events, mic, slow.start, slow.end);
  if (run.id === 'a') return [whileSlow];
  if (run.id === 'b') {
    const share = of(viewer, ANA, 'screen_share');
    const asked = run.commands[0]!;
    const pictures = after(events, share, asked, slow.end);
    const first = pictures[0]?.t;
    return [{
      gone: whileSlow.gone,
      filled: whileSlow.filled,
      firstPicture: since(first, asked),
      sharp: since(pictures.find(isSharp)?.t, asked),
      // As long as `starts/` watches a share, which is what its limit was set on.
      frozen: first === undefined ? null : pictureMetrics(events, share, step(first, Math.min(first + WATCH_MS, slow.end))).frozenMs,
    }];
  }
  if (run.id === 'c') {
    return run.commands.map((asked) => {
      const until = asked + ON_MS;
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
  const full = backToTop(events, camera, step(slow.end, run.end), SIZES.small.height, FULL_FOR_MS);
  return [{
    gone: whileSlow.gone,
    filled: whileSlow.filled,
    frozen: pictureMetrics(events, camera, step(slow.start, slow.end)).frozenMs,
    fullHeight: full.never ? null : full.ms,
  }];
}

/** `events` are those of the case. */
export function valuesOf(events: readonly RigEvent[], run: CaseRun): CaseValues {
  const lost = events.flatMap((e) => (e.k === 'state' && LOST.includes(e.name) ? [`${e.who} ${e.name}`] : []));
  const between = BETWEEN.map(({ viewer, from }) => ({
    frozen: pictureMetrics(events, of(viewer, from, 'camera'), step(run.start, run.end)).frozenMs,
    gone: sound(events, of(viewer, from, 'microphone'), run.start, run.end).gone,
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

/** Why a case does not count: the instrument's load, a clock, or a line that was not as set. */
export function voidReasons(events: readonly RigEvent[], run: CaseRun): string[] {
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
  return [...new Set([...reasons, ...(run.slow ? upFaults(run.slow) : ['the line was not slowed'])])];
}
