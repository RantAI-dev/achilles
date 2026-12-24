/** What the viewer heard and saw of the two others after one join. */
import { melodyStartOf } from '../metrics/clock.ts';
import { heardSpans, toneGrid } from '../metrics/melodyTrack.ts';
import { filledIn, soundGone } from '../metrics/sound.ts';
import { personOf, picturesOf, tonesOf, type Watched } from '../metrics/watch.ts';
import { numberOf } from '../signal/people.ts';
import type { RigEvent, StatsEvent } from '../types.ts';
import type { Start } from './records.ts';
import { numberFor, SHARER, THIRD, VIEWER } from './stage.ts';

/** Stretches after the first sound of a sender, in ms. */
export const WINDOWS = [[0, 5000], [5000, 10_000], [10_000, 20_000]] as const;
/** The end of a stay is set from the first sound as it came in live, which may differ by a little. */
const SLACK_MS = 500;

export interface HeardWindow {
  /** Share of filled-in sound, null when the browser or the stay gave no value. */
  filledPercent: number | null;
  longestGapMs: number | null;
}

export interface Heard {
  from: string;
  /** From the command to the first sound that is the sender's melody, null when none came. */
  soundMs: number | null;
  pictureMs: number | null;
  windows: HeardWindow[];
}

export interface JoinNumbers {
  /** From the command until the client said it was connected, null when it never did. */
  connectedMs: number | null;
  heard: Heard[];
}

/** Everything of this stay, and the melodies with their clocks, which began long before it. */
function during(events: readonly RigEvent[], { asked, end }: Start): RigEvent[] {
  return events.filter((e) => e.k === 'clock' || e.k === 'melody-start' || (e.t >= asked && e.t <= end + SLACK_MS * 4));
}

function heardOf(events: readonly RigEvent[], from: string, { asked, end }: Start): Heard {
  const sound: Watched = { viewer: VIEWER, from, source: 'microphone' };
  // A new receiver counts from zero. Without this row the time before its first one would be lost.
  const zero: StatsEvent = {
    k: 'stats', t: asked, who: VIEWER, from, source: 'microphone', dir: 'in',
    concealedSamples: 0, silentConcealedSamples: 0, totalSamplesReceived: 0,
  };
  const own = [zero, ...events];
  const person = personOf(own, sound);
  const grid = toneGrid(tonesOf(own, sound));
  const first = person === undefined || !grid ? undefined : heardSpans(grid, person, melodyStartOf(own))[0];
  const picture = picturesOf(own, { viewer: VIEWER, from, source: 'camera' }).find(
    ({ saw }) => saw === numberOf(numberFor(from), 'camera'),
  );
  const windows = WINDOWS.map(([a, b]) => {
    if (!first || first.from + b > end + SLACK_MS) return { filledPercent: null, longestGapMs: null };
    const step = { step: 'clean', start: first.from + a, end: first.from + b } as const;
    return {
      filledPercent: filledIn(own, sound, step).percent,
      longestGapMs: soundGone(own, sound, step)?.longestGapMs ?? null,
    };
  });
  return { from, soundMs: first ? first.from - asked : null, pictureMs: picture ? picture.t - asked : null, windows };
}

export function joinNumbers(all: readonly RigEvent[], start: Start): JoinNumbers {
  const events = during(all, start);
  const connected = events.find((e) => e.k === 'state' && e.who === VIEWER && e.name === 'connected' && e.t >= start.asked);
  return {
    connectedMs: connected ? connected.t - start.asked : null,
    heard: [SHARER, THIRD].map((from) => heardOf(events, from, start)),
  };
}
