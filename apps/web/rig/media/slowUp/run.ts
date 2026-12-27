/**
 * A sender whose way up is slow, on a reference and a candidate in turn. From apps/web:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 30 20m bun rig/media/slowUp/run.ts \
 *     --reference recipes/livekit.json --candidate <recipe> --browser chrome --pairs 1 [--cases d] --out <folder>
 *   bun rig/media/slowUp/run.ts --report <folder>
 *
 * Exit code: 0 every row is inside. 1 a row is outside. 2 no row is outside, but one is not measured or
 * `both`, or there is no row, or a side failed. A side that failed ends the session.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { identityOf } from '../compare/identity.ts';
import { browserFrom } from '../run/arguments.ts';
import { readRecipe } from '../stack/recipe.ts';
import type { ServerRecipe } from '../types.ts';
import { driveSide } from './drive.ts';
import { orderOf, type Role } from './judge.ts';
import { sideFolder, writeReport, type Meta } from './report.ts';
import type { CaseId } from './values.ts';

const RIG = resolve(import.meta.dir, '..');
const recipeAt = (path: string) => readRecipe(existsSync(path) ? resolve(path) : join(RIG, path));
/** Seconds of each case with the gap before it, and of starting and stopping one server. */
const SECONDS: Record<CaseId, number> = { a: 72, b: 72, c: 132, d: 112 };
const SERVER_SECONDS = 40;

export function casesFrom(text: string): CaseId[] {
  const names = text.split(',').filter(Boolean);
  // Own keys only: `in` would take `constructor` and `toString` too.
  if (!names.length || names.some((name) => !Object.hasOwn(SECONDS, name))) throw new Error('--cases is some of a,b,c,d');
  return (Object.keys(SECONDS) as CaseId[]).filter((id) => names.includes(id));
}

// Read only when this file is run: a test that imports it has arguments of its own.
const argumentsGiven = () => parseArgs({
  options: {
    reference: { type: 'string' },
    candidate: { type: 'string' },
    browser: { type: 'string', default: 'chrome' },
    pairs: { type: 'string', default: '1' },
    cases: { type: 'string', default: 'a,b,c,d' },
    out: { type: 'string' },
    report: { type: 'string' },
  },
}).values;

function finish(out: string) {
  const code = writeReport(out);
  console.log(`${readFileSync(join(out, 'report.md'), 'utf8')}\n${join(out, 'report.md')}`);
  process.exitCode = code;
}

/** One server after the other. A side that failed ends the session before the next server is started. */
export async function driveSides(
  out: string, meta: Meta, recipes: Record<Role, ServerRecipe>, drive: typeof driveSide, say: (line: string) => void,
): Promise<void> {
  for (let pair = 1; pair <= meta.pairs; pair++) {
    for (const role of orderOf(pair)) {
      const folder = sideFolder(out, pair, role);
      mkdirSync(folder, { recursive: true });
      say(`pair ${pair}, ${role}: ${recipes[role].name}`);
      const failed = await drive(recipes[role], meta.browser, meta.cases, folder, say);
      writeReport(out);
      if (failed !== null) return say(`no further server is started, because pair ${pair} ${role} failed: ${failed}`);
    }
  }
}

async function session(given: ReturnType<typeof argumentsGiven>) {
  if (!given.reference || !given.candidate) throw new Error('--reference <recipe> and --candidate <recipe> are both needed');
  const pairs = Number(given.pairs);
  if (!Number.isInteger(pairs) || pairs < 1) throw new Error('--pairs is a whole number from 1 on');
  const recipes = { reference: recipeAt(given.reference), candidate: recipeAt(given.candidate) };
  const meta: Meta = {
    browser: browserFrom(given.browser),
    pairs,
    cases: casesFrom(given.cases),
    servers: { reference: identityOf(recipes.reference), candidate: identityOf(recipes.candidate) },
  };
  const out = resolve(given.out ?? mkdtempSync(join(tmpdir(), 'mrig-slowup-')));
  if (existsSync(join(out, 'session.json'))) throw new Error(`${out} already holds a session`);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'session.json'), `${JSON.stringify(meta, null, 2)}\n`);
  const seconds = pairs * 2 * meta.cases.reduce((sum, id) => sum + SECONDS[id], SERVER_SECONDS);
  console.log(`about ${Math.ceil(seconds / 60)} min without a case run twice, out ${out}`);
  const began = Date.now();
  const say = (line: string) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s  load ${loadavg()[0]!.toFixed(1)}  ${line}`);
  await driveSides(out, meta, recipes, driveSide, say);
  finish(out);
}

if (import.meta.main) {
  const given = argumentsGiven();
  if (given.report !== undefined) finish(resolve(given.report));
  else await session(given);
}
