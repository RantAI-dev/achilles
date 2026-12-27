/** What the viewer heard and saw of the two others after one join. */
import { toneGrid } from '../metrics/melodyTrack.ts';
import { filledIn, soundGone } from '../metrics/sound.ts';
import { picturesOf, tonesOf, type Watched } from '../metrics/watch.ts';
import { numberOf } from '../signal/people.ts';
import type { RigEvent, StatsEvent, ToneEvent } from '../types.ts';
import type { Start } from './records.ts';
import { numberFor, SHARER, THIRD, VIEWER } from './stage.ts';

/** Stretches after the first sound of a sender, in ms. */
export const WINDOWS = [[0, 5000], [5000, 10_000], [10_000, 20_000]] as const;
/** The stay ends 20 s after the later first sound, so a window may miss its end by rounding. */
const SLACK_MS = 500;
/** A single hop can be taken for a tone by chance, so this many in a row make a sound. */
const SOUND_HOPS = 3;

/**
 * When a tone was first heard after `asked`, null when none was. It need not be recognisable as the
 * melody yet: while a new receiver stretches the sound it is heard, and counts as a gap in the melody.
 */
export function firstSoundAt(tones: readonly ToneEvent[], asked: number): number | null {
  const grid = toneGrid([...tones].sort((a, b) => a.t - b.t));
  if (!grid) return null;
  let run = 0;
  for (let i = Math.max(0, Math.ceil((asked - grid.base) / grid.hop)); i < grid.symbols.length; i++) {
    run = grid.symbols[i]! >= 0 ? run + 1 : 0;
    if (run === SOUND_HOPS) return grid.base + (i + 1 - SOUND_HOPS) * grid.hop;
  }
  return null;
}

export interface HeardWindow {
  /** Share of filled-in sound, null when the browser or the stay gave no value. */
  filledPercent: number | null;
  longestGapMs: number | null;
}

export interface Heard {
  from: string;
  /** From the command to the first tone on the sender's track, null when none came. */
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
  // The events go on past the stay, for sound that comes in pieces. What begins there is not of this stay.
  const found = firstSoundAt(tonesOf(own, sound), asked);
  const first = found !== null && found <= end ? found : null;
  const picture = picturesOf(own, { viewer: VIEWER, from, source: 'camera' }).find(
    ({ t, saw }) => t <= end && saw === numberOf(numberFor(from), 'camera'),
  );
  const windows = WINDOWS.map(([a, b]) => {
    if (first === null || first + b > end + SLACK_MS) return { filledPercent: null, longestGapMs: null };
    const step = { step: 'clean', start: first + a, end: first + b } as const;
    return {
      filledPercent: filledIn(own, sound, step).percent,
      longestGapMs: soundGone(own, sound, step)?.longestGapMs ?? null,
    };
  });
  return { from, soundMs: first === null ? null : first - asked, pictureMs: picture ? picture.t - asked : null, windows };
}

export function joinNumbers(all: readonly RigEvent[], start: Start): JoinNumbers {
  const events = during(all, start);
  const connected = events.find(
    (e) => e.k === 'state' && e.who === VIEWER && e.name === 'connected' && e.t >= start.asked && e.t <= start.end,
  );
  return {
    connectedMs: connected ? connected.t - start.asked : null,
    heard: [SHARER, THIRD].map((from) => heardOf(events, from, start)),
  };
}
