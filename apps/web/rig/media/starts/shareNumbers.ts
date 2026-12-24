/** What the viewer saw of one share. */
import { pictureMetrics } from '../metrics/pictures.ts';
import { picturesOf, type Watched } from '../metrics/watch.ts';
import { SIZES } from '../page/sizes.ts';
import type { PictureEvent, RigEvent } from '../types.ts';
import { WATCH_MS } from './driveShare.ts';
import type { Start } from './records.ts';
import { SHARER, VIEWER } from './stage.ts';

/**
 * Median contrast of the patch in the full width pictures of the control run (`--shape clean`, Chrome
 * watching, two starts): 1.000, the lowest of 395 pictures 0.995. The 960 wide layer gives 0.
 */
export const CONTROL_CONTRAST = 1;
/** Sharp is full width and at least this much of the stripes left. */
export const SHARP_CONTRAST = 0.8 * CONTROL_CONTRAST;

export const SHARE: Watched = { viewer: VIEWER, from: SHARER, source: 'screen_share' };
const FULL_WIDTH = SIZES.screen.width;

export const isSharp = ({ width, contrast }: PictureEvent): boolean => width >= FULL_WIDTH && (contrast ?? 0) >= SHARP_CONTRAST;

export interface ShareNumbers {
  /** From the command. Null when no picture came. */
  firstPictureMs: number | null;
  /** From the command to the first sharp picture, null when none was sharp while watched. */
  sharpMs: number | null;
  /** Of the 20 s from the first picture on: time the picture shown was not sharp, and time it stood still. */
  notSharpMs: number | null;
  frozenMs: number | null;
  /** Median contrast of the full width pictures of this start. */
  contrast: number | null;
}

export function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  if (sorted.length === 0) return null;
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

export function shareNumbers(events: readonly RigEvent[], { asked, end }: Start): ShareNumbers {
  const pictures = picturesOf(events, SHARE).filter(({ t }) => t >= asked && t <= end);
  const first = pictures[0];
  if (!first) return { firstPictureMs: null, sharpMs: null, notSharpMs: null, frozenMs: null, contrast: null };
  const until = Math.min(first.t + WATCH_MS, end);
  const watched = pictures.filter(({ t }) => t < until);
  // A picture is on the screen until the next one.
  const notSharpMs = watched.reduce((sum, picture, i) => sum + (isSharp(picture) ? 0 : (watched[i + 1]?.t ?? until) - picture.t), 0);
  const sharp = watched.find(isSharp);
  return {
    firstPictureMs: first.t - asked,
    sharpMs: sharp ? sharp.t - asked : null,
    notSharpMs,
    frozenMs: pictureMetrics(events, SHARE, { step: 'clean', start: first.t, end: until }).frozenMs,
    contrast: median(watched.filter(({ width }) => width >= FULL_WIDTH).map(({ contrast }) => contrast ?? 0)),
  };
}
