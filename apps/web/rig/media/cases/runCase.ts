import { loadavg } from 'node:os';
import type { Stack } from '../stack/stack.ts';
import { openLog } from './log.ts';
import { openStage, type Clock } from './stage.ts';
import { NotTested, type Case, type CaseResult, type Failure } from './types.ts';

/** What came of a case that was broken on purpose: only the named check may have failed. */
export function brokenResult(fails: string, wasBroken: boolean, failure: Failure | undefined): { ok: boolean; reason?: string } {
  if (!wasBroken) return { ok: false, reason: 'the way to break it never happened, so this proves nothing' };
  if (!failure) return { ok: false, reason: `nothing failed, and "${fails}" had to` };
  if (failure.check !== fails) return { ok: false, reason: `"${failure.check}" failed, and "${fails}" had to` };
  return { ok: true };
}

/** A case for which no stack could be made. */
export const neverRun = (name: string, reason: string): CaseResult =>
  ({ name, result: 'not-tested', reason, seconds: 0, load: loadavg()[0]!, steps: [], notes: [] });

/** One case in a room of its own, from the first join to the last leave. Rejects only when the stack is gone. */
export async function runCase(
  which: Case,
  given: { stack: Stack; clock: Clock; lines: () => string[]; breakIt: boolean },
): Promise<CaseResult> {
  const { stack, clock, breakIt } = given;
  const broken = breakIt ? which.broken : undefined;
  const began = clock.now();
  const log = openLog(given.lines, began, broken?.event);
  const { stage, steps, notes, inside, free, wasBroken, failureOf } = openStage({ room: which.name, stack, log, clock, broken });

  let failure: Failure | undefined;
  let notTested: string | undefined;
  try {
    await which.run(stage);
  } catch (error) {
    if (error instanceof NotTested) notTested = error.message;
    else failure = failureOf(error as Error);
  }
  // Rejects when the stack is gone, and then there is nothing to tidy up.
  await stack.pause(0);
  await free();
  await stage.wired.everyoneLeaves();
  const failed = failure !== undefined || notTested !== undefined;
  await Promise.all([...inside].map(async (who) => {
    // A page that goes on well just leaves. After a failure nobody knows what it still holds.
    const left = !failed && (await stack.tell(who, 'leave', {}).then(() => true, () => false));
    if (left) return;
    await stack.tell(who, 'reload', {});
    await stack.pageOf(who);
  }));

  const about = { name: which.name, seconds: (clock.now() - began) / 1000, load: loadavg()[0]!, steps, notes };
  if (notTested !== undefined) return { ...about, broken: broken?.what, result: 'not-tested', reason: notTested };
  if (!broken) return { ...about, result: failure ? 'fail' : 'pass', failure };
  const { ok, reason } = brokenResult(broken.fails, wasBroken(), failure);
  return { ...about, broken: broken.what, result: ok ? 'pass' : 'fail', reason, failure };
}
