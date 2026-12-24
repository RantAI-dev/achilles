/**
 * Runs two servers side by side and writes `report.md` and `values.json`. From `apps/web`:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 60 15m bun rig/media/compare/pairs.ts \
 *     --reference recipes/livekit.json --candidate <recipe> --browser chrome --steps "rate400" --quick
 *
 * See README.md in this folder.
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { freemem, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readRecipe } from '../stack/recipe.ts';
import { compareServers } from './compare.ts';
import { rigRuns } from './connect.ts';
import { identityOf } from './identity.ts';
import { parseOptions } from './options.ts';
import { minutesOf } from './timeline.ts';

const RIG = resolve(import.meta.dir, '..');

/** A recipe is named from where you are, or from the folder of the rig. */
const recipeAt = (path: string) => readRecipe(existsSync(path) ? resolve(path) : join(RIG, path));

const options = parseOptions(process.argv.slice(2));
const recipes = { reference: recipeAt(options.reference), candidate: recipeAt(options.candidate) };
const out = resolve(options.out ?? mkdtempSync(join(tmpdir(), 'mrig-pairs-')));

// The stacks take themselves down on a signal and end the process. Registered first, this runs before
// that: no further pair starts, and the report says that it was cut.
let stopped = false;
let writeNow = () => {};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    stopped = true;
    writeNow();
  });
}

const total = options.pairs + options.noisePairs;
console.log(`pairs to run: ${total}, about ${Math.ceil(minutesOf(options.steps, total))} minutes, report in ${out}`);
if (options.dropped.length) console.log(`dropped for time: ${options.dropped.join(' ')}`);

const pairs = await compareServers({
  options,
  recipes,
  identities: { reference: identityOf(recipes.reference), candidate: identityOf(recipes.candidate) },
  out,
  run: rigRuns((line) => console.log(line)),
  machine: {
    load: () => ({ load: loadavg()[0] ?? 0, freeMemoryMb: Math.round(freemem() / 2 ** 20) }),
    stopped: () => stopped,
  },
  onStop: (write) => (writeNow = write),
});
console.log(`${join(out, 'report.md')}`);
// A session in which no pair counts has measured nothing.
process.exitCode = stopped ? 130 : pairs.some((pair) => pair.voidBecause.length === 0) ? 0 : 1;
