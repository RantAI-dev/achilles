/**
 * A sender whose way up is slow, on a reference and a candidate in turn. From apps/web:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 30 20m bun rig/media/slowUp/run.ts \
 *     --reference recipes/livekit.json --candidate <recipe> --browser chrome --pairs 1 [--cases d] --out <folder>
 *   bun rig/media/slowUp/run.ts --report <folder>
 *
 * Exit code: 0 all rows inside, 1 something outside, 2 something not measured.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { identityOf } from '../compare/identity.ts';
import { browserFrom } from '../run/arguments.ts';
import { readRecipe } from '../stack/recipe.ts';
import { driveSide } from './drive.ts';
import { orderOf, type Role } from './judge.ts';
import { sideFolder, writeReport, type Meta } from './report.ts';
import type { CaseId } from './values.ts';

const RIG = resolve(import.meta.dir, '..');
const recipeAt = (path: string) => readRecipe(existsSync(path) ? resolve(path) : join(RIG, path));
/** Seconds of each case with the gap before it, and of starting and stopping one server. */
const SECONDS: Record<CaseId, number> = { a: 72, b: 72, c: 132, d: 112 };
const SERVER_SECONDS = 40;

function casesFrom(text: string): CaseId[] {
  const names = text.split(',').filter(Boolean);
  if (!names.length || names.some((name) => !(name in SECONDS))) throw new Error('--cases is some of a,b,c,d');
  return (Object.keys(SECONDS) as CaseId[]).filter((id) => names.includes(id));
}

const { values: given } = parseArgs({
  options: {
    reference: { type: 'string' },
    candidate: { type: 'string' },
    browser: { type: 'string', default: 'chrome' },
    pairs: { type: 'string', default: '1' },
    cases: { type: 'string', default: 'a,b,c,d' },
    out: { type: 'string' },
    report: { type: 'string' },
  },
});

function finish(out: string) {
  const code = writeReport(out);
  console.log(`${readFileSync(join(out, 'report.md'), 'utf8')}\n${join(out, 'report.md')}`);
  process.exitCode = code;
}

async function session() {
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
  for (let pair = 1; pair <= pairs; pair++) {
    for (const role of orderOf(pair) as Role[]) {
      const folder = sideFolder(out, pair, role);
      mkdirSync(folder, { recursive: true });
      say(`pair ${pair}, ${role}: ${recipes[role].name}`);
      await driveSide(recipes[role], meta.browser, meta.cases, folder, say);
      writeReport(out);
    }
  }
  finish(out);
}

if (import.meta.main) {
  if (given.report !== undefined) finish(resolve(given.report));
  else await session();
}
