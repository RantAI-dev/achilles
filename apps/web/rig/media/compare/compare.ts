/** One whole session: runs the pairs and keeps the report on disk up to date. */
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerRecipe } from '../types.ts';
import { exitCode } from './exitCode.ts';
import type { Identity } from './identity.ts';
import type { RunOne } from './oneRun.ts';
import type { Options } from './options.ts';
import { type Meta, reportOf } from './report.ts';
import { schedule } from './schedule.ts';
import { type Machine, type PairRecord, runSession } from './session.ts';
import { timelineOf } from './timeline.ts';

export interface Setup {
  options: Options;
  recipes: { reference: ServerRecipe; candidate: ServerRecipe };
  identities: { reference: Identity; candidate: Identity };
  out: string;
  run: RunOne;
  machine: Machine;
  /** Gets a way to write the report at once, for when a signal ends the process. */
  onStop?: (writeNow: () => void) => void;
}

/** A reader, or a kill, never sees half a file. */
function write(path: string, text: string) {
  writeFileSync(`${path}.part`, text);
  renameSync(`${path}.part`, path);
}

/** Answers with the exit code of the session. */
export async function compareServers({ options, recipes, identities, out, run, machine, onStop }: Setup): Promise<number> {
  if (existsSync(join(out, 'report.md'))) throw new Error(`${out} already holds a report`);
  mkdirSync(out, { recursive: true });
  const timeline = timelineOf(options.steps);
  const slots = schedule(options.pairs, options.noisePairs);
  const meta: Meta = {
    quick: options.quick,
    browser: options.browser,
    state: 'running',
    timeline,
    dropped: options.dropped,
    planned: slots.length,
    servers: identities,
    serverCores: options.serverCores,
  };
  let finished: readonly PairRecord[] = [];
  const save = (state: Meta['state']) => {
    const { markdown, values } = reportOf({ ...meta, state }, finished);
    write(join(out, 'values.json'), values);
    write(join(out, 'report.md'), markdown);
  };
  save('running');
  onStop?.(() => save('interrupted'));
  const pairs = await runSession(
    { ...recipes, browser: options.browser, timeline, slots, serverCores: options.serverCores, out },
    run,
    machine,
    (done) => {
      finished = done;
      save('running');
    },
  );
  finished = pairs;
  save(machine.stopped() ? 'interrupted' : 'finished');
  return exitCode(meta, pairs, machine.stopped());
}
