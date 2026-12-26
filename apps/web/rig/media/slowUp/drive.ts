/** One server: ana, ben and cleo meet once, and the cases run one after the other. */
import { writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { basename, join } from 'node:path';
import { redact } from '../driver/redact.ts';
import { PEOPLE } from '../run/cast.ts';
import { readEvents } from '../run/events.ts';
import { meet, SCRIPTS } from '../run/room.ts';
import { withStack, type Stack } from '../stack/stack.ts';
import { browsersOf, numberFor, throttledDuring, VIEWER as ANA } from '../starts/stage.ts';
import type { BrowserKind, ServerRecipe, Source } from '../types.ts';
import { caseEvents, ON_MS, RECOVERY_MS, SLOW_KBIT, SLOW_MS, TAIL_MS, voidReasons, type CaseId, type CaseRun } from './values.ts';

/** Half of the time without shaping between two cases: before ana publishes anew, and after. */
const HALF_GAP_MS = 5000;

export interface SideRun {
  runs: CaseRun[];
  /** What ended the side early. */
  failed: string | null;
  /** True only once the stack is down again. Absent in a folder from before it was written. */
  finished?: boolean;
}

export async function driveCase(stack: Stack, id: CaseId, attempt: number): Promise<CaseRun> {
  const failed: string[] = [];
  const noted = (what: string) => (work: Promise<unknown>) =>
    work.then(() => {}, (error: Error) => void failed.push(`${what}: ${redact(error.message)}`));
  const publish = (source: Source) =>
    noted(`publish ${source}`)(stack.tell(ANA, 'publish', {
      source, person: numberFor(ANA), ...(source === 'camera' ? { size: 'small' } : source === 'screen_share' ? { size: 'screen' } : {}),
    }));
  const tracks: Source[] = id === 'c' || id === 'd' ? ['camera', 'microphone'] : ['microphone'];
  const mute = (muted: boolean) =>
    Promise.all(tracks.map((source) => noted(`mute ${source}`)(stack.tell(ANA, 'mute', { source, muted }))));

  // A track that was never there is nothing to take away.
  for (const source of ['camera', 'microphone', 'screen_share'] as const) await stack.tell(ANA, 'unpublish', { source }).catch(() => {});
  await stack.pause(HALF_GAP_MS);
  const load = loadavg()[0]!;
  const published = Date.now();
  for (const source of tracks) await publish(source);
  // Case d begins free, so there the settling is part of its first 20 s.
  if (id !== 'd') await stack.pause(HALF_GAP_MS);

  const commands: number[] = [];
  const mutes: number[] = [];
  const done = await throttledDuring(stack, async () => {
    const start = id === 'd' ? published : Date.now();
    const slowed = async (kbit: number, ms: number, during: () => Promise<void> = async () => {}) => {
      const end = await stack.slowUp(kbit);
      const from = Date.now();
      await during();
      await stack.pause(from + ms - Date.now());
      return end();
    };
    let slow;
    if (id === 'a') slow = await slowed(SLOW_KBIT.a, SLOW_MS.a);
    else if (id === 'b') {
      let sharing = Promise.resolve();
      slow = await slowed(SLOW_KBIT.b, SLOW_MS.b, async () => {
        commands.push(Date.now());
        sharing = publish('screen_share');
      });
      await sharing;
    } else if (id === 'c') {
      slow = await slowed(SLOW_KBIT.c, SLOW_MS.c, async () => {
        for (let no = 0; no < 3; no++) {
          mutes.push(Date.now());
          await mute(true);
          await stack.pause(ON_MS);
          const asked = Date.now();
          commands.push(asked);
          await mute(false);
          await stack.pause(asked + ON_MS - Date.now());
        }
      });
    } else {
      await stack.pause(published + 20_000 - Date.now());
      slow = await slowed(SLOW_KBIT.d, SLOW_MS.d);
      await stack.pause(RECOVERY_MS);
    }
    return { start, end: Date.now(), slow };
  });
  await stack.pause(TAIL_MS);
  const run: CaseRun = { id, attempt, load, published, commands, mutes, failed, void: [], ...done };
  run.void = voidReasons(caseEvents(readEvents(stack.out), run), run, basename(stack.out));
  return run;
}

/**
 * Writes `cases.json` after every case. A case that does not count is run once more. Returns what ended
 * the side early, a failed teardown included, or null.
 */
export async function driveSide(
  recipe: ServerRecipe, browser: BrowserKind, cases: readonly CaseId[], out: string, say: (line: string) => void,
): Promise<string | null> {
  const side: SideRun = { runs: [], failed: null, finished: false };
  const save = () => writeFileSync(join(out, 'cases.json'), `${JSON.stringify(side, null, 2)}\n`);
  // From here on a folder that is cut off says so.
  save();
  try {
    await withStack({ recipe, out, shaped: ANA, scripts: SCRIPTS, browsers: browsersOf(browser) }, async (stack) => {
      // Ben and cleo get the top layer whatever the size of their video, as a sharp share needs.
      const join = (who: string, grants: Parameters<Stack['join']>[1], needs?: Parameters<Stack['join']>[2]) =>
        stack.join(who, grants, who === ANA ? needs : { ...needs, adaptiveStream: false });
      await meet({ ...stack, join }, PEOPLE, 'small', say);
      for (const id of cases) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          say(`case ${id}, try ${attempt}, load ${loadavg()[0]!.toFixed(1)}`);
          const run = await driveCase(stack, id, attempt);
          side.runs.push(run);
          save();
          if (run.void.length === 0) break;
          say(`case ${id} does not count: ${run.void.join('; ')}`);
        }
      }
    });
  } catch (error) {
    side.failed = redact((error as Error).message);
    say(`the side ended early: ${side.failed}`);
  }
  side.finished = true;
  save();
  return side.failed;
}
