/**
 * Repeated starts on one link, measured and not judged, from apps/web:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 30 10m \
 *     bun rig/media/starts/starts.ts --recipe rig/media/recipes/livekit.json --browser chrome \
 *       --what share --shape jitter40 --starts 10 --out <folder>
 *
 * `--what join` is the other part. See README.md.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { browserFrom } from '../run/arguments.ts';
import { readEvents } from '../run/events.ts';
import { SCRIPTS } from '../run/room.ts';
import { parseSteps } from '../run/steps.ts';
import { readRecipe } from '../stack/recipe.ts';
import { withStack, ServerDidNotStart, type Stack } from '../stack/stack.ts';
import type { BrowserKind, RigEvent, ServerRecipe, StepMark, StepName } from '../types.ts';
import { driveJoin } from './driveJoin.ts';
import { driveShare } from './driveShare.ts';
import { judged } from './judged.ts';
import type { Start, What } from './records.ts';
import { browsersOf, meetAll, numberFor, SHARER, VIEWER } from './stage.ts';
import { table, type Session } from './table.ts';

/** The shape is on the link for this long before the first start. */
const SHAPE_LEAD_MS = 10_000;
/**
 * A server may write to its log only when its view of a link changes. This link is far too small for
 * everything on it, so a log that stays silent here too says nothing about the starts before.
 */
const CONTROL = { shape: 'rate400', ms: 25_000 } as const;

export interface RunStartsOptions {
  recipe: ServerRecipe;
  browser: BrowserKind;
  what: What;
  shape: StepName;
  wanted: number;
  out: string;
  say?: (line: string) => void;
}

/** Runs one stack of repeated starts, writes `result.json` and `table.txt`, and reports whether the server started. */
export async function runStarts(options: RunStartsOptions): Promise<{ session: Session; serverStarted: boolean }> {
  const { recipe, browser, what, shape, wanted, out } = options;
  const began = Date.now();
  const say = options.say ?? ((line: string) =>
    console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s  load ${loadavg()[0]!.toFixed(1)}  ${line}`));
  const starts: Start[] = [];
  let mark: StepMark | null = null;
  let server: string | null = null;

  async function session(stack: Stack) {
    server = await meetAll(stack, say);
    const end = await stack.begin(shape);
    say(`${shape} on ${VIEWER}'s link`);
    try {
      await stack.pause(SHAPE_LEAD_MS);
      if (what === 'share') await driveShare(stack, wanted, starts, say);
      else await driveJoin(stack, shape, wanted, starts, say);
    } finally {
      // Also after a failure: the starts that were finished are judged with these counters.
      mark = await end().catch(() => null);
    }
    if (what === 'share') await squeeze(stack);
  }

  async function squeeze(stack: Stack) {
    await stack.tell(SHARER, 'publish', { source: 'screen_share', person: numberFor(SHARER), size: 'screen' });
    const end = await stack.begin(CONTROL.shape);
    try {
      say(`${CONTROL.shape} on ${VIEWER}'s link, to see whether the log speaks`);
      await stack.pause(CONTROL.ms);
    } finally {
      await end();
    }
  }

  let serverStarted = true;
  const failed = await withStack(
    { recipe, out, shaped: VIEWER, scripts: SCRIPTS, browsers: browsersOf(browser) },
    session,
  ).then(
    () => null,
    (error: Error) => {
      if (error instanceof ServerDidNotStart) serverStarted = false;
      return error.message;
    },
  );

  const events = readEvents(out);
  const page = (who: string): Record<string, unknown> =>
    events.find((e): e is Extract<RigEvent, { k: 'state' }> => e.k === 'state' && e.name === 'page' && e.who === who)?.detail ?? {};
  const agent = (who: string) => /(?:Headless)?(?:Chrome|Firefox)\/[\d.]+/.exec(String(page(who).agent))?.[0] ?? null;
  const log = join(out, 'logs', 'server.log');

  const result: Session = {
    ...judged({ what, shape, wanted, mark, starts }, events, existsSync(log) ? readFileSync(log, 'utf8') : ''),
    out,
    recipe: recipe.name,
    browser,
    versions: { server, viewer: agent(VIEWER), senders: agent(SHARER), client: (page(VIEWER).client as string | undefined) ?? null },
    failed,
  };
  writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(out, 'table.txt'), `${table(result)}\n`);
  return { session: result, serverStarted };
}

if (import.meta.main) {
  const { values: given } = parseArgs({
    options: {
      recipe: { type: 'string' },
      browser: { type: 'string', default: 'chrome' },
      what: { type: 'string' },
      shape: { type: 'string' },
      starts: { type: 'string', default: '10' },
      out: { type: 'string' },
    },
  });
  const { what } = given;
  if (!given.recipe) throw new Error('--recipe <file> is missing');
  if (what !== 'share' && what !== 'join') throw new Error('--what is share or join');
  if (!given.shape) throw new Error('--shape <step> is missing');
  const shape = parseSteps(`${given.shape}:1`)[0]!.step;
  const wanted = Number(given.starts);
  if (!Number.isInteger(wanted) || wanted < 1) throw new Error('--starts is a whole number from 1 on');
  const browser = browserFrom(given.browser);
  const recipe = readRecipe(given.recipe);
  const out = resolve(given.out ?? mkdtempSync(join(tmpdir(), 'mrig-starts-')));
  const { session: result } = await runStarts({ recipe, browser, what, shape, wanted, out });
  console.log(`\n${table(result)}`);
  process.exit(result.failed === null && result.starts.length === wanted ? 0 : 1);
}
