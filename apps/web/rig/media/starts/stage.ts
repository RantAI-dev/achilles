/** Who is in the room of a session of repeated starts, and how the host follows what they report. */
import { join } from 'node:path';
import { lineTail } from '../driver/tail.ts';
import { PEOPLE, SHAPED } from '../run/cast.ts';
import { meet } from '../run/room.ts';
import type { Stack } from '../stack/stack.ts';
import type { BrowserKind, RigEvent } from '../types.ts';

/** She is shaped, and she is the one who watches. */
export const VIEWER = SHAPED;
export const [SHARER, THIRD] = PEOPLE.filter(({ name }) => name !== VIEWER).map(({ name }) => name) as [string, string];
export const numberFor = (name: string): number => PEOPLE.find((person) => person.name === name)!.number;

/** Only the watching side changes with `--browser`: the senders are Chrome in every session. */
export const browsersOf = (viewer: BrowserKind): { kind: BrowserKind; people: string[] }[] =>
  PEOPLE.map(({ name }) => ({ kind: name === VIEWER ? viewer : 'chrome', people: [name] }));

/** Without it the size of the video element would choose the layer the viewer gets. */
const VIEWER_JOIN = { adaptiveStream: false };

export const joinViewer = (stack: Stack) => stack.join(VIEWER, { room: 'rig' }, VIEWER_JOIN);

/** Everybody joins, sends a camera and a microphone, and sees and hears the others. */
export const meetAll = (stack: Stack, say: (line: string) => void): Promise<string | null> =>
  meet(
    {
      ...stack,
      join: (who, grants, needs) => stack.join(who, grants, who === VIEWER ? { ...needs, ...VIEWER_JOIN } : needs),
    },
    PEOPLE,
    'small',
    say,
  );

const POLL_MS = 100;

/**
 * Waits until `found` answers with a value for what has arrived, or until `deadline`, and then with
 * null. It reads only what is new, so that waiting costs next to nothing on the measured machine.
 */
export function follower(stack: Stack) {
  const lines = lineTail(join(stack.out, 'events.ndjson'));
  return async <T>(deadline: number, found: (events: RigEvent[]) => T | null): Promise<T | null> => {
    for (;;) {
      const answer = found(lines().map((line) => JSON.parse(line) as RigEvent));
      if (answer !== null || Date.now() >= deadline) return answer;
      await stack.pause(POLL_MS);
    }
  };
}

/** Runs one start and reads what each browser was throttled by while it lasted. */
export async function throttledDuring<T>(stack: Stack, work: () => Promise<T>): Promise<T & { throttled: Record<string, number> }> {
  const before = await stack.cpu();
  const done = await work();
  const after = await stack.cpu();
  const throttled = Object.fromEntries(
    Object.entries(after).map(([who, use]) => {
      const periods = use.periods - (before[who]?.periods ?? 0);
      return [who, (use.throttled - (before[who]?.throttled ?? 0)) / Math.max(1, periods)];
    }),
  );
  return { ...done, throttled };
}
