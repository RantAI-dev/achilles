/**
 * Tests the instrument on faults it makes itself: pictures hidden for 1000 ms, sound muted for
 * 300 ms, sound 100 ms late, and a sender that paints nothing for 2 s, which has to void a run.
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 20 3m \
 *     bun rig/media/run/faults.ts --recipe rig/media/recipes/livekit.json --browser chrome
 */
import { mkdtempSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Commands } from '../driver/protocol.ts';
import { SIZES } from '../page/sizes.ts';
import { readRecipe } from '../stack/recipe.ts';
import { withStack } from '../stack/stack.ts';
import type { StepMark } from '../types.ts';
import { browserFrom } from './arguments.ts';
import { browsersFor, PEOPLE } from './cast.ts';
import { readEvents } from './events.ts';
import { faultRows, type FaultMarks } from './faultRows.ts';
import { meet, SCRIPTS } from './room.ts';

const { values } = parseArgs({
  options: { recipe: { type: 'string' }, browser: { type: 'string', default: 'chrome' }, out: { type: 'string' }, cores: { type: 'string' } },
});
if (!values.recipe) throw new Error('--recipe <file> is missing');
const browser = browserFrom(values.browser);
const out = values.out ?? mkdtempSync(join(tmpdir(), 'mrig-faults-'));
const [viewer, sender] = PEOPLE.slice(0, 2) as [(typeof PEOPLE)[0], (typeof PEOPLE)[0]];

const marks = await withStack(
  { recipe: readRecipe(values.recipe), out, cores: values.cores, scripts: SCRIPTS, browsers: browsersFor(browser, [viewer, sender]) },
  async (stack): Promise<FaultMarks> => {
    await meet(stack, [viewer, sender], 'small', console.log);
    const during = async (seconds: number, who?: string, fault?: Commands['fault']['needs']): Promise<StepMark> => {
      const start = Date.now();
      if (who && fault) {
        await stack.pause(1500);
        await stack.tell(who, 'fault', fault);
      }
      await stack.pause(seconds * 1000);
      return { step: 'clean', start, end: Date.now() };
    };
    // Long enough that one second with a step of the audio clock is still within the 10% of the rule.
    const clean = await during(12);
    const hide = await during(5, viewer.name, { kind: 'hide', ms: 1000 });
    const silence = await during(4, viewer.name, { kind: 'silence', ms: 300 });
    await stack.tell(viewer.name, 'fault', { kind: 'delay', ms: 100 });
    // The second in which the sound jumps belongs to neither side.
    await stack.pause(1500);
    const delay = await during(12);
    await stack.tell(viewer.name, 'fault', { kind: 'delay', ms: 0 });
    await stack.pause(1500);
    const rest = await during(5, sender.name, { kind: 'rest', ms: 2000 });
    await stack.pause(1500);
    return { clean, hide, silence, delay, rest };
  },
);
const { fps } = SIZES.small;
const rows = faultRows(readEvents(out), { viewer: viewer.name, from: sender.name, source: 'camera' }, marks, fps);
console.log(`\nKnown faults, ${browser}, 640x360, 2 people, load ${loadavg()[0]?.toFixed(1)}`);
for (const { what, asked, measured, right } of rows) console.log(`${right ? 'right' : 'WRONG'}  ${what}: asked ${asked}, measured ${measured}`);
console.log(`Everything is in ${out}`);
process.exit(rows.every((row) => row.right) ? 0 : 1);
