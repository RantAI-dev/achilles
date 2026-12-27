/**
 * The lip sync of a browser and the instrument alone: one page sends to itself for 20 s, no server.
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 20 3m \
 *     bun rig/media/run/loopback.ts --browser chrome
 */
import { mkdtempSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { lipSync } from '../metrics/lipsync.ts';
import { readRecipe } from '../stack/recipe.ts';
import { withStack, type Stack } from '../stack/stack.ts';
import type { BrowserKind } from '../types.ts';
import { browserFrom } from './arguments.ts';
import { browsersFor, PEOPLE, type Person } from './cast.ts';
import { readEvents } from './events.ts';
import type { Loopback } from './result.ts';
import { SCRIPTS } from './room.ts';

const LENGTH_MS = 20_000;
/** The connection, the jitter buffer and the audio clock settle first. */
const SKIP_MS = 4000;

export async function measureLoopback(stack: Stack, browser: BrowserKind, { name, number }: Person): Promise<Loopback> {
  const start = Date.now() + SKIP_MS;
  const ms = LENGTH_MS + SKIP_MS;
  await stack.tell(name, 'loopback', { person: number, ms }, ms + 15_000);
  const end = start + LENGTH_MS - 1000;
  // The last batch of events may still be on its way.
  await stack.pause(300);
  const sync = lipSync(readEvents(stack.out), { viewer: name, from: name, source: 'camera' }, { step: 'clean', start, end });
  const ok = sync.result === 'ok';
  return { browser, medianMs: ok ? sync.medianMs : null, worstMs: ok ? sync.worstMs : null, load: loadavg()[0]! };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { browser: { type: 'string', default: 'chrome' }, out: { type: 'string' }, cores: { type: 'string' } },
  });
  const browser = browserFrom(values.browser);
  const out = values.out ?? mkdtempSync(join(tmpdir(), 'mrig-loopback-'));
  const recipe = readRecipe(join(import.meta.dir, '..', 'recipes', 'livekit.json'));
  const person = PEOPLE[0]!;
  // The stack wants a server. This run never talks to it.
  const loopback = await withStack(
    { recipe, out, cores: values.cores, scripts: SCRIPTS, browsers: browsersFor(browser, [person]) },
    (stack) => measureLoopback(stack, browser, person),
  );
  console.log(JSON.stringify({ ...loopback, out }));
}
