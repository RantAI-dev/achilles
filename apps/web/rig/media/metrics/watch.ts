/** One watched track, the step it is measured in, and who sends it. */
import { numberOf, personBehind } from '../signal/people';
import type { PersonNo, PictureEvent, RigEvent, Source, StatsEvent, ToneEvent } from '../types';

export interface Watched {
  viewer: string;
  from: string;
  source: Source;
}

/** Time until something came back. When it never did, `ms` is the whole window. */
export interface Recovery {
  ms: number;
  never: boolean;
}

export function soundOf(video: Watched): Watched {
  const source = video.source === 'screen_share' ? 'screen_share_audio' : 'microphone';
  return { ...video, source };
}

/**
 * The number a sender puts into this kind of track, or undefined when it never started a melody. A
 * shared screen may be silent, so its number follows from any melody of the sender.
 */
export function personOf(events: readonly RigEvent[], { from, source }: Pick<Watched, 'from' | 'source'>): PersonNo | undefined {
  for (const e of events) if (e.k === 'melody-start' && e.who === from) return numberOf(personBehind(e.person), source);
  return undefined;
}

const same = (e: Watched, w: Watched): boolean =>
  e.viewer === w.viewer && e.from === w.from && e.source === w.source;

export function picturesOf(events: readonly RigEvent[], watch: Watched): PictureEvent[] {
  return events
    .filter((e): e is PictureEvent => e.k === 'picture' && same(e, watch))
    .sort((a, b) => a.t - b.t);
}

export function tonesOf(events: readonly RigEvent[], watch: Watched): ToneEvent[] {
  return events
    .filter((e): e is ToneEvent => e.k === 'tone' && same(e, watch))
    .sort((a, b) => a.t - b.t);
}

/** The viewer's inbound `getStats` rows of one track. */
export function inboundOf(events: readonly RigEvent[], watch: Watched): StatsEvent[] {
  return events
    .filter(
      (e): e is StatsEvent =>
        e.k === 'stats' &&
        e.dir === 'in' &&
        e.who === watch.viewer &&
        e.from === watch.from &&
        e.source === watch.source,
    )
    .sort((a, b) => a.t - b.t);
}
