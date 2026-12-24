/** Whether something came all the time, and not only again in the end. */
import { melodyStartOf } from '../metrics/clock.ts';
import { longGaps, type Span } from '../metrics/gaps.ts';
import { heardSpans, toneGrid } from '../metrics/melodyTrack.ts';
import { newPictures } from '../metrics/pictures.ts';
import { tonesOf } from '../metrics/watch.ts';
import { isPicture } from '../signal/people.ts';
import type { RigEvent } from '../types.ts';
import type { Expected } from './cast.ts';
import type { Look } from './types.ts';

/** A busy machine may paint or play late. Whoever waits for something that is held back waits longer. */
export const GAP_MS = 2000;
/** What came last may not have been told yet. */
const DELIVERY_MS = 1500;
/** Something from before the step has to be there, or the step would begin with a gap. */
const BEFORE_MS = 2 * GAP_MS;

function spansOf(events: readonly RigEvent[], track: Expected, since: number): Span[] {
  if (isPicture(track.source)) {
    return newPictures(events, track).filter(({ saw, t }) => saw === track.number && t >= since).map(({ t }) => ({ from: t, to: t }));
  }
  const grid = toneGrid(tonesOf(events, track).filter(({ t }) => t >= since));
  return grid ? heardSpans(grid, track.number, melodyStartOf(events)) : [];
}

/** Since the last step began, no gap in these tracks was longer than a busy machine can make. */
export const goesOn = (tracks: readonly Expected[]): Look => ({ events, start, by }) =>
  tracks.flatMap((track) =>
    longGaps(spansOf(events, track, start - BEFORE_MS), start, by - DELIVERY_MS, (ms) => ms > GAP_MS).map(({ from, to }) =>
      `${track.from}'s ${track.source} at ${track.viewer}: nothing for ${((to - from) / 1000).toFixed(1)} s, from ${((from - start) / 1000).toFixed(1)} s after the step began`));
