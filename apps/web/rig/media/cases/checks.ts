/** What a case can ask of the events. Each answers with what is wrong, in words. */
import { melodyStartOf } from '../metrics/clock.ts';
import { heardSpans, toneGrid } from '../metrics/melodyTrack.ts';
import { sum } from '../metrics/gaps.ts';
import { picturesOf, tonesOf, type Watched } from '../metrics/watch.ts';
import { wrongMelody, wrongPictures } from '../metrics/wrongPerson.ts';
import type { AgreedSection } from '../page/sdp.ts';
import { unwrapStamp } from '../signal/strip.ts';
import { isPicture } from '../signal/people.ts';
import type { RigEvent, StateEvent } from '../types.ts';
import type { Expected } from './cast.ts';
import type { Look, Seen } from './types.ts';

/** One bad reading of a strip in 256 passes its check sum, so one picture proves nothing. */
const PICTURES = 3;
const HEARD_MS = 300;
/** Sound that was sent before a mute is still played for a while: it waits in the buffer of the listener. */
const STILL_PLAYING_MS = 500;
const LEAKED_MS = 60;

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const named = ({ viewer, from, source }: Watched) => `${from}'s ${source} at ${viewer}`;

export const states = (events: readonly RigEvent[], who: string, name?: string): StateEvent[] =>
  events.filter((e): e is StateEvent => e.k === 'state' && e.who === who && (name === undefined || e.name === name));

const holds = (event: StateEvent, detail: Record<string, unknown>) =>
  Object.entries(detail).every(([key, value]) => event.detail?.[key] === value);

/** The first such report since the last step began. */
export const report = ({ events, start }: Seen, who: string, name: string, detail: Record<string, unknown> = {}): StateEvent | undefined =>
  states(events, who, name).find((e) => e.t >= start && holds(e, detail));

export const told = (who: string, name: string, detail: Record<string, unknown> = {}): Look => (seen) =>
  report(seen, who, name, detail) ? [] : [`${who} got no "${name}" ${JSON.stringify(detail)}`];

export const notTold = (who: string, names: readonly string[], about: Record<string, unknown> = {}): Look => ({ events, start }) =>
  names.flatMap((name) =>
    states(events, who, name).filter((e) => e.t >= start && holds(e, about))
      .map((e) => `${who} got "${name}" ${JSON.stringify(e.detail ?? {})}`));

/** How long the right melody was heard in this track, from `since` on. */
function heardMs(events: readonly RigEvent[], track: Expected, since: number): number {
  const grid = toneGrid(tonesOf(events, track).filter((e) => e.t + e.symbols.length * e.hop > since - 1000));
  if (!grid) return 0;
  return sum(heardSpans(grid, track.number, melodyStartOf(events)).map(({ from, to }) => Math.max(0, to - Math.max(from, since))));
}

/** When the readable pictures of a track were painted. The strip holds only a part of the time. */
const painted = ({ events }: Seen, track: Expected): { at: number; saw: number | null }[] =>
  picturesOf(events, track).flatMap(({ t, stamp, saw }) => (stamp === null ? [] : [{ at: unwrapStamp(stamp, t), saw }]));

/** Pictures and sound that were sent after the last step was done, each with the right number in it. */
export const arrives = (tracks: readonly Expected[]): Look => (seen) =>
  tracks.flatMap((track) => {
    const { events, end } = seen;
    if (!isPicture(track.source)) {
      const ms = heardMs(events, track, end);
      return ms >= HEARD_MS ? [] : [`${named(track)}: ${ms} ms of melody ${track.number}`];
    }
    const fresh = painted(seen, track).filter(({ at }) => at >= end);
    const right = fresh.filter(({ saw }) => saw === track.number).length;
    return right >= PICTURES ? [] : [`${named(track)}: ${right} of ${fresh.length} new pictures carry ${track.number}`];
  });

/** Pictures and sound of these tracks that were sent after the last step was done. */
export const leaks = (tracks: readonly Expected[]): Look => (seen) =>
  tracks.flatMap((track) => {
    const { events, end } = seen;
    if (!isPicture(track.source)) {
      const ms = heardMs(events, track, end + STILL_PLAYING_MS);
      return ms > LEAKED_MS ? [`${named(track)}: ${ms} ms of the melody still came`] : [];
    }
    const late = painted(seen, track).filter(({ at }) => at > end);
    return late.length > 0 ? [`${named(track)}: ${late.length} pictures still came, the last one painted ${seconds(late.at(-1)!.at - end)} after it`] : [];
  });

/** Whether anything readable ever came in this track. */
const came = (events: readonly RigEvent[], track: Expected): boolean =>
  isPicture(track.source)
    ? picturesOf(events, track).some(({ saw }) => saw !== null)
    : tonesOf(events, track).some(({ symbols }) => symbols.some((symbol) => symbol >= 0));

/** Tracks that carry another person than they say. One that carried nothing at all is no proof, and is told too. */
export const mixedUp = (tracks: readonly Expected[]): Look => ({ events }) =>
  tracks.flatMap((track) => {
    if (!came(events, track)) return [`${named(track)} carried nothing`];
    const found = isPicture(track.source) ? wrongPictures(events, track) : wrongMelody(events, track);
    if (!found) return [`${named(track)}: ${track.from} never began a melody, so nobody knows the right number`];
    return found.map(({ saw }) => `${named(track)} carried ${saw} instead of ${track.number}`);
  });

/** Every track has come exactly once since the last step began. */
export const onceEach = (tracks: readonly Expected[]): Look => ({ events, start }) =>
  tracks.flatMap((track) => {
    const count = states(events, track.viewer, 'trackSubscribed')
      .filter((e) => e.t >= start && holds(e, { from: track.from, source: track.source })).length;
    return count === 1 ? [] : [`${named(track)} came ${count} times`];
  });

/** The numbers of the codecs belong to whoever offers. An answer with others would name another codec. */
export const keepsNumbers = (who: string): Look => ({ events }) => {
  const sessions = states(events, who, 'session').flatMap((e) => (e.detail?.sections ?? []) as AgreedSection[]);
  if (!sessions.some(({ answered }) => answered.length > 0)) return [`${who} has agreed on nothing`];
  return sessions.flatMap(({ offered, answered, mid }) =>
    answered.filter((codec) => !offered.includes(codec)).map((codec) => `${who}, section ${mid}: ${codec} was not offered`));
};
