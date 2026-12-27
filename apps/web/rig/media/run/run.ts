import { existsSync, writeFileSync } from 'node:fs';
import { freemem, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { validity } from '../metrics/validity.ts';
import { SIZES } from '../page/sizes.ts';
import { splitCores } from '../stack/cores.ts';
import { ServerDidNotStart, withStack, type CpuUse, type Stack } from '../stack/stack.ts';
import type { RigEvent, StepMark } from '../types.ts';
import { browsersFor, PEOPLE, SHAPED, watchedCameras } from './cast.ts';
import { readEvents } from './events.ts';
import { measureLoopback } from './loopback.ts';
import { measure, strangersOn } from './measure.ts';
import type { Loopback, RunOptions, RunResult, TimedCpuUse } from './result.ts';
import { meet, SCRIPTS } from './room.ts';
import { table } from './table.ts';

interface Walked {
  mark: StepMark;
  load: number;
  freeMemoryMb: number;
  serverCpu: TimedCpuUse | null;
}

const usedBetween = (from: CpuUse, to: CpuUse): CpuUse => ({
  periods: to.periods - from.periods,
  throttled: to.throttled - from.throttled,
  usedMs: to.usedMs - from.usedMs,
});

interface ServerReading {
  use: CpuUse | null;
  at: number;
}

const serverBetween = (from: ServerReading, to: ServerReading): TimedCpuUse | null =>
  from.use && to.use && { ...usedBetween(from.use, to.use), ms: to.at - from.at };

const cpuBetween = (from: Record<string, CpuUse>, to: Record<string, CpuUse>): Record<string, CpuUse> =>
  Object.fromEntries(
    Object.entries(to).map(([who, use]) => [who, usedBetween(from[who] ?? { periods: 0, throttled: 0, usedMs: 0 }, use)]),
  );

/** Whose fault an early end is. A page or a container of the rig that dies voids the run, a server that dies does not. */
export function brokeTheRig(reason: string, began: boolean): boolean {
  if (/container server stopped/.test(reason)) return false;
  return !began || /container \S+ stopped|said nothing|was replaced|went away|interrupted/.test(reason);
}

export function pageFacts(events: readonly RigEvent[]): { browser: string | null; client: string | null } {
  for (const e of events) {
    if (e.k !== 'state' || e.name !== 'page') continue;
    const agent = /(?:Headless)?(?:Chrome|Firefox)\/[\d.]+/.exec(String(e.detail?.agent))?.[0] ?? null;
    return { browser: agent, client: String(e.detail?.client) };
  }
  return { browser: null, client: null };
}

/**
 * One whole run: a stack of its own with three people in it, all steps, and the numbers. It answers
 * with a result also when a join fails or the server dies, and rejects only when it was called wrongly.
 */
export async function runOnce(options: RunOptions): Promise<RunResult> {
  const { recipe, browser, steps, cores, serverCores, size = 'small', ready, say = () => {} } = options;
  const out = resolve(options.out);
  if (steps.length === 0) throw new Error('a run needs at least one step');
  if (existsSync(join(out, 'run.json'))) throw new Error(`${out} already holds a run`);
  const walked: Walked[] = [];
  let loopback: Loopback | null = options.loopback ?? null;
  let server: string | null = null;
  let cpu: Record<string, CpuUse> = {};
  // Kept apart from the browsers: a throttled server is a result and voids nothing.
  let serverCpu: TimedCpuUse | null = null;
  let began = false;
  let serverStarted = true;

  async function walk(stack: Stack) {
    began = true;
    if (!loopback) {
      say('measuring the lip sync of the browser alone');
      loopback = await measureLoopback(stack, browser, PEOPLE[0]!);
    }
    server = await meet(stack, PEOPLE, size, say);
    await ready?.();
    const before = await stack.cpu();
    const readServer = async () => ({ use: await stack.serverCpu(), at: Date.now() });
    const first = await readServer();
    let last = first;
    for (const { step, seconds } of steps) {
      const end = await stack.begin(step);
      say(`${step} for ${seconds} s`);
      await stack.pause(seconds * 1000);
      const mark = await end();
      const now = await readServer();
      walked.push({ mark, load: loadavg()[0]!, freeMemoryMb: Math.round(freemem() / 2 ** 20), serverCpu: serverBetween(last, now) });
      serverCpu = serverBetween(first, now) ?? serverCpu;
      last = now;
    }
    cpu = cpuBetween(before, await stack.cpu());
    // What was heard comes once a second, so the end of the last step is still on its way.
    await stack.pause(1500);
  }

  const failed = await withStack(
    { recipe, out, cores, serverCores, shaped: SHAPED, scripts: SCRIPTS, browsers: browsersFor(browser, PEOPLE) },
    walk,
  ).then(() => null, (error: Error) => {
    serverStarted = !(error instanceof ServerDidNotStart);
    return error.message;
  });

  const events = readEvents(out);
  const marks = walked.map(({ mark }) => mark);
  const strangers = watchedCameras(PEOPLE).flatMap((camera) => strangersOn(events, camera)).sort((a, b) => a.t - b.t);
  const cameras = watchedCameras(PEOPLE).map((camera) => measure(events, camera, marks, size));
  const judged = validity({
    events,
    steps: marks,
    senders: PEOPLE.map(({ name }) => ({ who: name, source: 'camera', fps: SIZES[size].fps })),
    throttledShare: Object.fromEntries(Object.entries(cpu).map(([who, use]) => [who, use.throttled / Math.max(1, use.periods)])),
  });
  const reasons = marks.length > 0 ? judged.reasons : [];
  if (failed !== null && brokeTheRig(failed, began)) reasons.unshift({ kind: 'rig', text: failed });

  const result: RunResult = {
    out,
    recipe: recipe.name,
    browser,
    size,
    people: PEOPLE.map(({ name }) => name),
    shaped: SHAPED,
    versions: { server, ...pageFacts(events) },
    failed,
    serverStarted,
    validity: { valid: reasons.length === 0, reasons },
    steps: walked.map((step, i) => ({ ...step, watched: cameras.map((of) => of[i]!) })),
    strangers,
    loopback,
    cpu,
    serverCpu,
    serverCpus: splitCores(cores, serverCores).serverCpus,
  };
  writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(out, 'table.txt'), `${table(result)}\n`);
  return result;
}
