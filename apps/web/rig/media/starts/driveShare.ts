/** The sharer starts and stops a share with sound, again and again, in one call. */
import { loadavg } from 'node:os';
import type { Stack } from '../stack/stack.ts';
import type { RigEvent } from '../types.ts';
import type { Start } from './records.ts';
import { follower, numberFor, SHARER, throttledDuring, VIEWER } from './stage.ts';

/** How long a share is watched after its first picture. */
export const WATCH_MS = 20_000;
/** A share without a picture for this long after the command is given up. */
const FIRST_PICTURE_MS = 20_000;
const PAUSE_MS = 5000;
/** Events leave a page in batches of 100 ms. */
const LAST_EVENTS_MS = 500;
const SOURCES = ['screen_share', 'screen_share_audio'] as const;

const firstPictureAfter = (asked: number) => (events: RigEvent[]) =>
  events.find((e) => e.k === 'picture' && e.viewer === VIEWER && e.from === SHARER && e.source === 'screen_share' && e.t >= asked)
    ?.t ?? null;

export async function driveShare(stack: Stack, wanted: number, done: Start[], say: (line: string) => void): Promise<void> {
  const seen = follower(stack);
  const person = numberFor(SHARER);
  for (let no = 1; no <= wanted; no++) {
    const start = await throttledDuring(stack, async () => {
      const load = loadavg()[0]!;
      const asked = Date.now();
      // Both at once, as the client does it for a share with sound.
      const publishing = Promise.all(
        SOURCES.map((source) => stack.tell(SHARER, 'publish', { source, person, ...(source === 'screen_share' ? { size: 'screen' } : {}) })),
      ).then(
        () => undefined,
        (error: Error) => error.message,
      );
      const first = await seen(asked + FIRST_PICTURE_MS, firstPictureAfter(asked));
      const end = (first ?? asked) + WATCH_MS;
      await stack.pause(end + LAST_EVENTS_MS - Date.now());
      const failed = await publishing;
      say(`share ${no}: first picture ${first === null ? 'never' : `after ${Math.round(first - asked)} ms`}${failed ? `, ${failed}` : ''}`);
      return { no, asked, end, load, ...(failed ? { failed } : {}) };
    });
    done.push(start);
    for (const source of SOURCES) {
      // A publish that failed left nothing to take away.
      await stack.tell(SHARER, 'unpublish', { source }).catch(() => {});
    }
    await stack.pause(PAUSE_MS);
  }
}
