/** Delay of the picture minus delay of the sound. Plus means the picture is late. */
import { unwrapStamp } from '../signal/strip';
import type { RigEvent, StepMark } from '../types';
import { audioClock, melodyStartOf, settling } from './clock';
import { median } from './median';
import { alignPart, toneGrid } from './melodyTrack';
import { newPictures } from './pictures';
import { personOf, type Recovery, soundOf, tonesOf, type Watched } from './watch';

const MAX_JUMP_SHARE = 0.1;
/** Share of the seconds of a window that need a value. A few lucky seconds do not speak for the rest. */
const MIN_MEASURED = 0.5;

/**
 * The first step of a run begins seconds after the join. The buffers of the browsers are still
 * finding their length then, and lip sync moves with them.
 */
export const JOIN_SETTLE_MS = 10_000;

/**
 * How long lip sync is read once the picture is back. The buffers of a viewer on a slow link need
 * longer than this to settle, so the value is compared between two servers and never with zero.
 */
export const LIP_BACK_WINDOW_MS = 20_000;

export type LipSync =
  | {
      result: 'ok';
      /** One value per second that had both a picture and a sound delay. */
      seconds: { t: number; ms: number }[];
      medianMs: number;
      /** Ranked by distance from zero, with the sign kept; so is `worstMs`. */
      p95Ms: number;
      worstMs: number;
      jumpShare: number;
    }
  /**
   * `clock` is the instrument's failure and `short` that the step is shorter than the window.
   * `late` means that the window no longer fits, because the top layer came back so late.
   * `no-data` means picture or sound arrived in too few seconds, `never` that the top layer never came back.
   */
  | { result: 'clock' | 'no-data' | 'short' | 'late' | 'never'; jumpShare: number | null };

/** `video` names the camera or screen; its sound is taken from the same sender. */
export function lipSync(events: readonly RigEvent[], video: Watched, step: StepMark): LipSync {
  const count = Math.ceil((step.end - step.start) / 1000);
  const clocks = [audioClock(events, video.from), audioClock(events, video.viewer)];
  if (clocks.some((c) => c.offsetAt(step.start) === null)) return { result: 'clock', jumpShare: null };
  const jumped = new Set<number>();
  for (const { t } of clocks.flatMap((c) => c.jumps)) {
    if (t >= step.start && t < step.end) jumped.add(Math.floor((t - step.start) / 1000));
  }
  const jumpShare = jumped.size / count;
  if (jumpShare > MAX_JUMP_SHARE) return { result: 'clock', jumpShare };

  const person = personOf(events, soundOf(video));
  const grid = toneGrid(tonesOf(events, soundOf(video)));
  const drawn = personOf(events, video);
  if (person === undefined || !grid) return { result: 'no-data', jumpShare };
  const startOf = melodyStartOf(events);
  const delays: number[][] = Array.from({ length: count }, () => []);
  for (const picture of newPictures(events, video)) {
    if (picture.saw !== drawn || picture.t < step.start || picture.t >= step.end) continue;
    delays[Math.floor((picture.t - step.start) / 1000)]!.push(
      picture.t - unwrapStamp(picture.stamp!, picture.t),
    );
  }
  const seconds: { t: number; ms: number }[] = [];
  const tooEarly = settling(events, video.from);
  let withoutClock = 0;
  for (let i = 0; i < count; i++) {
    const pictures = delays[i]!;
    const t = step.start + i * 1000;
    if (jumped.has(i) || tooEarly(t)) {
      withoutClock++;
      continue;
    }
    if (pictures.length === 0) continue;
    const sound = alignPart(grid, t, Math.min(t + 1000, step.end), startOf, (p) => p === person);
    if (!sound) continue;
    const picture = pictures.reduce((a, b) => a + b, 0) / pictures.length;
    seconds.push({ t, ms: picture - sound.delay });
  }
  if (seconds.length < count * MIN_MEASURED) {
    // The seconds without a clock are nobody's fault, so the server is asked for half of the others.
    const rest = count - withoutClock;
    return { result: rest > 0 && seconds.length < rest * MIN_MEASURED ? 'no-data' : 'clock', jumpShare };
  }
  const values = seconds.map((s) => s.ms);
  const far = [...values].sort((a, b) => Math.abs(a) - Math.abs(b));
  return {
    result: 'ok',
    seconds,
    medianMs: median(values)!,
    p95Ms: far[Math.ceil(0.95 * far.length) - 1]!,
    worstMs: far[far.length - 1]!,
    jumpShare,
  };
}

/** The lip sync of the first step of a run, without the time the join takes to settle. */
export function lipSyncAfterJoin(events: readonly RigEvent[], video: Watched, step: StepMark): LipSync {
  const start = step.start + JOIN_SETTLE_MS;
  return start < step.end ? lipSync(events, video, { ...step, start }) : { result: 'short', jumpShare: null };
}

/** `after` is the clean step after a slow one, `toTop` when the picture was on its top layer again. */
export function lipSyncBack(events: readonly RigEvent[], video: Watched, after: StepMark, toTop: Recovery): LipSync {
  if (toTop.never) return { result: 'never', jumpShare: null };
  if (after.end - after.start < LIP_BACK_WINDOW_MS) return { result: 'short', jumpShare: null };
  const start = after.start + toTop.ms;
  const end = start + LIP_BACK_WINDOW_MS;
  return end <= after.end ? lipSync(events, video, { ...after, start, end }) : { result: 'late', jumpShare: null };
}
