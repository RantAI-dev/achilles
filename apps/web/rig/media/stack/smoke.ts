/**
 * Starts a stack with two people, drops 10% of the packets of one of them for 10 s, prints the
 * counters and takes everything down. It answers whether the stack works on this machine:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 20 4m \
 *     bun rig/media/stack/smoke.ts --recipe rig/media/recipes/livekit.json --browser chrome
 *
 * Options: --cores 0-3, --step loss10, --out <folder>.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { BrowserKind, RigEvent, StepName, TcCounters } from '../types.ts';
import { SCRIPTS } from '../run/room.ts';
import { readRecipe } from './recipe.ts';
import { EXPECTED_LOSS, lossShare } from './shape.ts';
import { withStack } from './stack.ts';

const { values: given } = parseArgs({
  options: {
    recipe: { type: 'string' },
    browser: { type: 'string', default: 'chrome' },
    step: { type: 'string', default: 'loss10' },
    cores: { type: 'string' },
    out: { type: 'string' },
  },
});
if (!given.recipe) throw new Error('--recipe <file> is missing');
if (given.browser !== 'chrome' && given.browser !== 'firefox') throw new Error('--browser is chrome or firefox');
const kind: BrowserKind = given.browser;
const step = given.step as StepName;
const recipe = readRecipe(given.recipe);
const out = given.out ?? mkdtempSync(join(tmpdir(), 'mrig-out-'));
const began = Date.now();
const say = (text: string) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(5)} s  ${text}`);
const percent = (share: number | null | undefined) => (share == null ? 'no traffic' : `${(share * 100).toFixed(1)}%`);

function received(who: string, source: string): { packets: number; frames: number } {
  const lines = readFileSync(join(out, 'events.ndjson'), 'utf8').split('\n').filter(Boolean);
  const rows = lines.map((line) => JSON.parse(line) as RigEvent);
  const last = rows.filter((row) => row.k === 'stats').filter((row) => row.who === who && row.source === source && row.dir === 'in').at(-1);
  return { packets: last?.packets ?? 0, frames: last?.framesDecoded ?? 0 };
}

const people = ['ana', 'ben'];
const error = await withStack(
  {
    recipe, out, cores: given.cores, shaped: 'ana',
    scripts: SCRIPTS,
    browsers: people.map((name) => ({ kind, people: [name] })),
  },
  async (stack) => {
    say(`${stack.run} is up: ${recipe.name}, two times ${kind}, results in ${out}`);
    for (const [person, who] of people.entries()) {
      const { ms, server } = await stack.join(who, { room: 'smoke' });
      say(`${who} joined ${server} in ${Math.round(ms)} ms`);
      await stack.tell(who, 'publish', { source: 'camera', person });
      await stack.tell(who, 'publish', { source: 'microphone', person });
    }
    await stack.pause(5000);
    const end = await stack.begin(step);
    say(`${step} on ana, load ${loadavg()[0]?.toFixed(1)}`);
    await stack.pause(10_000);
    const mark = await end();
    say(`the step took ${((mark.end - mark.start) / 1000).toFixed(1)} s`);
    const show = (name: string, counters?: TcCounters) =>
      counters && say(`${name}: ${JSON.stringify(counters)}, lost ${percent(lossShare(counters))}, set ${percent(EXPECTED_LOSS[step])}`);
    show('ana to server', mark.shaped?.up);
    show('server to ana', mark.shaped?.down);
    await stack.pause(3000);
    for (const who of people) {
      const [sound, picture] = [received(who, 'microphone'), received(who, 'camera')];
      say(`${who} received ${sound.packets} sound packets and ${picture.frames} pictures`);
      if (sound.packets === 0 || picture.frames === 0) throw new Error(`${who} received nothing`);
    }
    say(`cpu ${JSON.stringify(await stack.cpu())}, load ${loadavg()[0]?.toFixed(1)}`);
  },
).then(
  () => null,
  (reason: Error) => reason,
);
if (error) {
  say(`smoke: FAIL, ${error.message}. Everything is down, the logs are in ${out}`);
  process.exit(1);
}
say('smoke: PASS, everything is down');
