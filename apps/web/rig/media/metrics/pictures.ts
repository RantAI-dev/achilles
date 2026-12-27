/** What a viewer saw of one video track. */
import type { PictureEvent, RigEvent, StepMark } from '../types';
import { gapsWithin, longest, sum } from './gaps';
import { picturesOf, type Recovery, type Watched } from './watch';

/** A small layer may come at 4 pictures a second on purpose. That is not a freeze. */
const FREEZE_MS = 500;
const TOP_FOR_MS = 2000;

export interface PictureMetrics {
  frozenMs: number;
  longestGapMs: number;
  picturesPerSecond: number;
  /** Share of the shown pictures whose strip could not be read; null when none was shown. */
  unreadableShare: number | null;
}

/** Readable pictures that carry a time not seen before, over the whole run, in order. */
export function newPictures(events: readonly RigEvent[], watch: Watched): PictureEvent[] {
  const seen = new Set<number>();
  return picturesOf(events, watch).filter((picture) => {
    if (picture.stamp === null || seen.has(picture.stamp)) return false;
    seen.add(picture.stamp);
    return true;
  });
}

const during = (t: number, step: StepMark): boolean => t >= step.start && t < step.end;

export function pictureMetrics(events: readonly RigEvent[], watch: Watched, step: StepMark): PictureMetrics {
  const fresh = newPictures(events, watch);
  const spans = fresh.map((p) => ({ from: p.t, to: p.t }));
  const shown = picturesOf(events, watch).filter((p) => during(p.t, step));
  return {
    frozenMs: sum(gapsWithin(spans, step.start, step.end, (ms) => ms > FREEZE_MS)),
    longestGapMs: longest(gapsWithin(spans, step.start, step.end, () => true)),
    picturesPerSecond: (fresh.filter((p) => during(p.t, step)).length * 1000) / (step.end - step.start),
    unreadableShare: shown.length ? shown.filter((p) => p.stamp === null).length / shown.length : null,
  };
}

/** `after` is the clean step that follows the fault: its start is when the network is clean. */
export function backToPicture(events: readonly RigEvent[], watch: Watched, after: StepMark): Recovery {
  const first = newPictures(events, watch).find((p) => during(p.t, after));
  return first
    ? { ms: first.t - after.start, never: false }
    : { ms: after.end - after.start, never: true };
}

/** The first of 2 s (`forMs`) in a row with new pictures at the top height and no freeze among them. */
export function backToTop(
  events: readonly RigEvent[],
  watch: Watched,
  after: StepMark,
  topHeight: number,
  forMs = TOP_FOR_MS,
): Recovery {
  const fresh = newPictures(events, watch).filter((p) => during(p.t, after));
  let from: number | null = null;
  let last = 0;
  for (const picture of fresh) {
    if (from !== null && picture.t - last > FREEZE_MS) from = null;
    // Reached that long without a break: a lower picture after that does not undo it.
    if (from !== null && picture.t - from >= forMs) return { ms: from - after.start, never: false };
    if (picture.height < topHeight) from = null;
    else from ??= picture.t;
    last = picture.t;
  }
  // The window may end right after that, before a further picture proves it.
  if (from !== null && after.end - from >= forMs && after.end - last <= FREEZE_MS) {
    return { ms: from - after.start, never: false };
  }
  return { ms: after.end - after.start, never: true };
}
