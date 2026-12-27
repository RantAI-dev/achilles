/**
 * One run with one server, printed as a table:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 20 6m \
 *     bun rig/media/run/one.ts --recipe rig/media/recipes/livekit.json --browser chrome \
 *       --steps "clean:20 rate400:40 clean:45"
 *
 * Options: --out <folder>, --cores 0-3, --size small|product, and --loopback=<ms>, the lip sync offset
 * of this browser from an earlier run, which saves the 25 s of measuring it.
 */
import { mkdtempSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readRecipe } from '../stack/recipe.ts';
import { browserFrom } from './arguments.ts';
import { runOnce } from './run.ts';
import { parseSteps } from './steps.ts';
import { table } from './table.ts';

const { values: given } = parseArgs({
  options: {
    recipe: { type: 'string' },
    browser: { type: 'string', default: 'chrome' },
    steps: { type: 'string', default: 'clean:20 rate400:40 clean:45' },
    out: { type: 'string' },
    cores: { type: 'string' },
    size: { type: 'string', default: 'small' },
    loopback: { type: 'string' },
  },
});
if (!given.recipe) throw new Error('--recipe <file> is missing');
if (given.size !== 'small' && given.size !== 'product') throw new Error('--size is small or product');
if (given.loopback !== undefined && !Number.isFinite(Number(given.loopback))) throw new Error('--loopback is a number of ms');
const browser = browserFrom(given.browser);
const began = Date.now();
const result = await runOnce({
  recipe: readRecipe(given.recipe),
  browser,
  steps: parseSteps(given.steps),
  out: given.out ?? mkdtempSync(join(tmpdir(), 'mrig-run-')),
  cores: given.cores,
  size: given.size,
  loopback: given.loopback === undefined ? undefined : { browser, medianMs: Number(given.loopback), worstMs: null, load: loadavg()[0]! },
  say: (line) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s  ${line}`),
});
console.log(`\n${table(result)}`);
process.exit(result.validity.valid && result.failed === null ? 0 : 1);
