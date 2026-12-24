/** The viewer leaves and joins again, again and again, while her link has the shape. */
import { loadavg } from 'node:os';
import { dockerFor } from '../stack/docker.ts';
import { parseCounters } from '../stack/shape.ts';
import type { Stack } from '../stack/stack.ts';
import type { RigEvent, StepName, ToneEvent } from '../types.ts';
import { firstSoundAt } from './joinNumbers.ts';
import type { Start } from './records.ts';
import { follower, joinViewer, numberFor, SHARER, THIRD, throttledDuring, VIEWER } from './stage.ts';

/** How long she stays after the later of the two first sounds. */
export const STAY_MS = 20_000;
/** Somebody not heard for this long after the command is not waited for. */
const FIRST_SOUND_MS = 20_000;
const AWAY_MS = 5000;
/** What was heard comes in pieces of one second, and leaves the page in batches. */
const LAST_EVENTS_MS = 1500;

/** Collects the first sound of both others and answers with the later one, once both are there. */
function bothHeard(asked: number, heard: Map<string, number>) {
  const tones = new Map<string, ToneEvent[]>([SHARER, THIRD].map((who) => [who, []]));
  return (events: RigEvent[]) => {
    for (const e of events) {
      if (e.k === 'tone' && e.viewer === VIEWER && e.source === 'microphone' && e.t >= asked) tones.get(e.from)?.push(e);
    }
    for (const [who, own] of tones) {
      const first = heard.has(who) ? null : firstSoundAt(own, asked);
      if (first !== null) heard.set(who, first);
    }
    return heard.size === tones.size ? Math.max(...heard.values()) : null;
  };
}

/** Reads the counters of the shaped queue on both sides without ending the step. */
async function droppedSoFar(stack: Stack): Promise<{ up: number; down: number }> {
  const docker = dockerFor(stack.run);
  const read = async (part: string) =>
    parseCounters(await docker.exec(`tc-${part}`, ['tc', '-s', '-j', 'qdisc', 'show', 'dev', 'eth0'])).droppedPackets;
  const [up, down] = await Promise.all([read(VIEWER), read('server')]);
  return { up: up!, down: down! };
}

export async function driveJoin(stack: Stack, shape: StepName, wanted: number, done: Start[], say: (line: string) => void): Promise<void> {
  const seen = follower(stack);
  const counted = () => (shape === 'clean' ? null : droppedSoFar(stack));
  for (let no = 1; no <= wanted; no++) {
    // The first time she is still in from the meeting at the start.
    await stack.tell(VIEWER, 'leave', {}).catch((error: Error) => say(`leave ${no}: ${error.message}`));
    await stack.pause(AWAY_MS);
    const before = await counted();
    const start = await throttledDuring(stack, async () => {
      const load = loadavg()[0]!;
      const asked = Date.now();
      const sending = joinViewer(stack)
        .then(async () => {
          await stack.tell(VIEWER, 'publish', { source: 'camera', person: numberFor(VIEWER), size: 'small' });
          await stack.tell(VIEWER, 'publish', { source: 'microphone', person: numberFor(VIEWER) });
        })
        .then(
          () => undefined,
          (error: Error) => error.message,
        );
      const heard = new Map<string, number>();
      const later = await seen(asked + FIRST_SOUND_MS, bothHeard(asked, heard));
      const end = (later ?? Math.max(asked, ...heard.values())) + STAY_MS;
      await stack.pause(end + LAST_EVENTS_MS - Date.now());
      const failed = await sending;
      say(`join ${no}: ${later === null ? 'not both heard in time' : `both heard after ${Math.round(later - asked)} ms`}${failed ? `, ${failed}` : ''}`);
      return { no, asked, end, load, ...(failed ? { failed } : {}) };
    });
    const after = await counted();
    done.push({ ...start, ...(before && after ? { dropped: { up: after.up - before.up, down: after.down - before.down } } : {}) });
  }
}
