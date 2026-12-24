/**
 * Runs cases against one server, several in one stack, each in a room of its own:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 20 12m \
 *     bun rig/media/cases/run.ts --recipe rig/media/recipes/livekit.json --browser chrome --group 1
 *
 * Options: --case <name>[,<name>], --group <n>, --break (each case is broken on purpose and has to fail),
 * --list, --out <folder>, --cores 0-3, --from <file> (cases of a file outside this folder, see `kit.ts`). Without a case or a group every group runs, each in a stack of
 * its own. It ends with `suite: PASS` or `suite: FAIL`, and with 0 or 1.
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { redact } from '../driver/redact.ts';
import { lineTail } from '../driver/tail.ts';
import { browserFrom } from '../run/arguments.ts';
import { readEvents } from '../run/events.ts';
import { SCRIPTS } from '../run/room.ts';
import { pageFacts } from '../run/run.ts';
import { readRecipe, variantPath } from '../stack/recipe.ts';
import { withStack } from '../stack/stack.ts';
import { browsersFor, SHAPED } from './cast.ts';
import { choose, groupsOf } from './groups.ts';
import { KIT, type Elsewhere } from './kit.ts';
import { CASES } from './list.ts';
import { caseLine, failureText, suiteLine, type About } from './report.ts';
import { neverRun, runCase } from './runCase.ts';
import type { Case, CaseResult } from './types.ts';

const { values: given } = parseArgs({
  options: {
    recipe: { type: 'string' },
    browser: { type: 'string', default: 'chrome' },
    case: { type: 'string' },
    group: { type: 'string' },
    break: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
    out: { type: 'string' },
    cores: { type: 'string' },
    from: { type: 'string' },
  },
});

const known = given.from === undefined ? CASES : ((await import(resolve(given.from))) as { default: Elsewhere }).default(KIT);
if (given.list) {
  groupsOf(known).forEach((group, i) => {
    const { setup } = group[0]!;
    console.log(`group ${i + 1}, about ${group.reduce((all, { seconds }) => all + seconds, 0)} s${setup ? `, a stack of its own: ${setup.why}` : ''}`);
    for (const { name, says, broken } of group) console.log(`  ${name.padEnd(22)} ${says}\n${' '.repeat(25)}broken: ${broken.what}`);
  });
  process.exit(0);
}
if (!given.recipe) throw new Error('--recipe <file> is missing');
const recipePath = given.recipe;
readRecipe(recipePath);
const kind = browserFrom(given.browser);
const parent = resolve(given.out ?? mkdtempSync(join(tmpdir(), 'mrig-cases-')));

async function runGroup(cases: readonly Case[], out: string) {
  const people = new Set(cases.flatMap((each) => [...each.people]));
  const results: CaseResult[] = [];
  const { recipe: variant, browsers } = cases[0]!.setup ?? {};
  const path = variant ? variantPath(recipePath, variant) : recipePath;
  if (!existsSync(path)) {
    for (const { name } of cases) results.push(neverRun(name, `there is no recipe ${path}`));
    for (const result of results) console.log(caseLine(result));
    return { results };
  }
  const recipe = readRecipe(path);
  let server: string | null = null;
  const gone = await withStack(
    { recipe, out, cores: given.cores, scripts: SCRIPTS, browsers: browsersFor(kind, people, browsers), shaped: people.has(SHAPED) ? SHAPED : undefined },
    async (stack) => {
      const watched = {
        ...stack,
        join: async (...args: Parameters<typeof stack.join>) => {
          const joined = await stack.join(...args);
          server ??= joined.server ?? null;
          return joined;
        },
        wire: {
          ...stack.wire,
          join: async (...args: Parameters<typeof stack.wire.join>) => {
            const joined = await stack.wire.join(...args);
            server ??= (joined.serverInfo as { version?: string } | undefined)?.version ?? null;
            return joined;
          },
        },
      };
      const clock = { now: () => Date.now(), pause: stack.pause };
      const lines = lineTail(join(out, 'events.ndjson'));
      for (const each of cases) {
        const result = await runCase(each, { stack: watched, clock, lines, breakIt: given.break });
        results.push(result);
        console.log(caseLine(result));
      }
    },
  ).then(() => undefined, (error: Error) => error.message);
  const { browser, client } = pageFacts(readEvents(out));
  const about: About = { recipe: recipe.name, server, browser: browser ?? kind, client, recipePath, from: given.from, kind, out };
  writeFileSync(join(out, 'cases.json'), `${redact(JSON.stringify({ about, gone, results }, null, 2))}\n`);
  for (const result of results) if (result.result !== 'pass') console.log(`\n${failureText(about, result)}`);
  return { results, gone };
}

const chosen = choose(known, given);
const groups = groupsOf(chosen);
const all: CaseResult[] = [];
const broke: string[] = [];
for (const [i, group] of groups.entries()) {
  const { results, gone } = await runGroup(group, groups.length === 1 ? parent : join(parent, `group-${i + 1}`));
  all.push(...results);
  if (gone !== undefined) broke.push(gone);
}
console.log(`\nEverything is in ${parent}`);
const last = suiteLine(all, chosen.length, broke.length > 0 ? broke.join('; ') : undefined);
console.log(last);
process.exit(last.startsWith('suite: PASS') ? 0 : 1);
