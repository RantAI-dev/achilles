import { join } from 'node:path';
import { watchedCameras, type Person } from './cast.ts';
import { readEvents } from './events.ts';
import type { PictureSize } from '../driver/protocol.ts';
import { numberOf } from '../signal/people.ts';
import type { Stack } from '../stack/stack.ts';
import type { RigEvent } from '../types.ts';

const PAGE = join(import.meta.dir, '..', 'page');
export const SCRIPTS = { page: join(PAGE, 'page.ts'), audioThread: join(PAGE, 'audioThread.ts') };

const ARRIVE_MS = 15_000;
/** Time for the bandwidth estimate to open up, and for the audio clocks to settle. */
const SETTLE_MS = 5000;

/** Pairs of people of whom one has not seen or not heard the other yet. */
export function missing(events: readonly RigEvent[], people: readonly Person[]): string[] {
  return watchedCameras(people).flatMap(({ viewer, from }) => {
    const number = numberOf(people.find(({ name }) => name === from)!.number, 'camera');
    const seen = events.some((e) => e.k === 'picture' && e.viewer === viewer && e.from === from && e.saw === number);
    const heard = events.some((e) => e.k === 'tone' && e.viewer === viewer && e.from === from && e.symbols.some((s) => s >= 0));
    return [...(seen ? [] : [`${viewer} does not see ${from}`]), ...(heard ? [] : [`${viewer} does not hear ${from}`])];
  });
}

/** Everybody joins, sends and watches. Who does not see somebody after 15 s is told, not refused: it is a result. */
export async function meet(
  stack: Stack,
  people: readonly Person[],
  size: PictureSize,
  say: (line: string) => void,
): Promise<string | null> {
  const joined = await Promise.all(people.map(({ name }) => stack.join(name, { room: 'rig' })));
  say(`joined ${joined[0]?.server ?? 'a server without a version'}: ${people.map(({ name }, i) => `${name} ${Math.round(joined[i]!.ms)} ms`).join(', ')}`);
  await Promise.all(
    people.map(async ({ name, number: person }) => {
      await stack.tell(name, 'publish', { source: 'camera', person, size });
      await stack.tell(name, 'publish', { source: 'microphone', person });
    }),
  );
  const until = Date.now() + ARRIVE_MS;
  let absent = missing(readEvents(stack.out), people);
  while (absent.length > 0 && Date.now() < until) {
    await stack.pause(500);
    absent = missing(readEvents(stack.out), people);
  }
  say(absent.length === 0 ? 'everyone sees and hears everyone' : `after ${ARRIVE_MS / 1000} s ${absent.join(', ')}`);
  await stack.pause(SETTLE_MS);
  return joined[0]?.server ?? null;
}
