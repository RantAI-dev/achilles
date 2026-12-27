/** Which way media goes, in which size a picture comes, and how long something took. */
import { picturesOf } from '../metrics/watch.ts';
import type { Expected } from './cast.ts';
import { states } from './checks.ts';
import type { Look, Seen } from './types.ts';

/** Pictures in a row, so that one that was still on its way does not count. */
const IN_A_ROW = 3;

/** The last pictures that were shown since the step have this many lines. */
export const showsAt = (track: Expected, height: number): Look => ({ events, end }) => {
  const last = picturesOf(events, track).filter(({ t }) => t >= end).slice(-IN_A_ROW).map((picture) => picture.height);
  return last.length === IN_A_ROW && last.every((each) => each === height)
    ? []
    : [`the last pictures of ${track.from} have ${last.join(', ') || 'no'} lines, not ${height}`];
};

/** No picture of these tracks has a strip that can not be read, from the beginning of the case on. */
export const unbroken = (tracks: readonly Expected[]): Look => ({ events }) =>
  tracks.flatMap((track) => {
    const pictures = picturesOf(events, track);
    if (pictures.length === 0) return [`no picture of ${track.from} came to ${track.viewer}`];
    const broken = pictures.filter(({ saw }) => saw === null);
    return broken.length === 0 ? [] : [`${broken.length} pictures of ${track.from} at ${track.viewer} have a broken strip, the first one with ${broken[0]!.height} lines`];
  });

interface Way {
  local: string;
  remote: string;
}

/** The candidate pair in use, by the last word of the browser. */
const wayOf = ({ events }: Seen, who: string): Way | null =>
  (states(events, who, 'session').filter((e) => e.detail?.connection === 'publisher').at(-1)?.detail?.pair ?? null) as Way | null;

/** Media of this person goes over TCP or UDP, on both ends. */
export const goesOver = (who: string, protocol: 'tcp' | 'udp'): Look => (seen) => {
  const way = wayOf(seen, who);
  const right = way !== null && [way.local, way.remote].every((end) => end.split(' ').includes(protocol));
  return right ? [] : [`${who} goes over ${way ? `${way.local} to ${way.remote}` : 'nothing'}`];
};

/** Notes how long after the step a check held. */
export const timed = (note: (text: string) => void, what: string, look: Look): Look => (seen) => {
  const wrong = look(seen);
  if (wrong.length === 0) note(`${what} after ${((seen.by - seen.end) / 1000).toFixed(1)} s`);
  return wrong;
};
