/**
 * Runs repeated starts for a reference and a candidate in turn and judges them against fixed limits:
 *
 *   bun rig/media/starts/versus.ts --reference rig/media/recipes/livekit.json --candidate <recipe> \
 *     --browser chrome --what join|share --shape rate400 [--blocks 4] [--starts 5] --out <folder>
 *   bun rig/media/starts/versus.ts --report <folder>
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { congestion, stateChanges } from '../metrics/allocator.ts';
import { browserFrom } from '../run/arguments.ts';
import { parseSteps } from '../run/steps.ts';
import { readRecipe } from '../stack/recipe.ts';
import { BLOCKS_DEFAULT, STARTS_PER_BLOCK_DEFAULT } from './limits.ts';
import type { What } from './records.ts';
import { versusReport } from './report.ts';
import { VIEWER } from './stage.ts';
import { runStarts } from './starts.ts';
import { blockSchedule, judgeStarts, versusExitCode, type BlockRecord, type Role, type VersusMeta } from './verdict.ts';

const RIG = resolve(import.meta.dir, '..');
const recipeAt = (path: string) => readRecipe(existsSync(path) ? resolve(path) : join(RIG, path));

/** A reader, or a kill, never sees half a file. */
function writeAtomic(path: string, text: string) {
  writeFileSync(`${path}.part`, text);
  renameSync(`${path}.part`, path);
}

function save(out: string, meta: VersusMeta, blocks: readonly BlockRecord[]): ReturnType<typeof judgeStarts> {
  const result = judgeStarts(meta, blocks);
  const { markdown, values } = versusReport(meta, blocks, result);
  writeAtomic(join(out, 'blocks.json'), `${JSON.stringify({ meta, blocks }, null, 2)}\n`);
  writeAtomic(join(out, 'values.json'), values);
  writeAtomic(join(out, 'report.md'), markdown);
  return result;
}

function attachReferenceAllocator(block: BlockRecord, what: What) {
  if (block.role !== 'reference' || what !== 'join') return;
  const log = join(block.session.out, 'logs', 'server.log');
  if (!existsSync(log)) return;
  const changes = stateChanges(readFileSync(log, 'utf8'));
  for (const start of block.session.starts) {
    start.allocator = congestion(changes, VIEWER, start.asked, start.end);
  }
}

function estimateMinutes(what: What, blocksPerServer: number, startsPerBlock: number): number {
  const perStart = what === 'share' ? 27 : 28;
  const overhead = what === 'share' ? 75 : 50;
  return Math.ceil((blocksPerServer * 2 * (overhead + startsPerBlock * perStart)) / 60);
}

function positiveInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} is a whole number from 1 on`);
  return value;
}

async function runCli() {
  const { values: given } = parseArgs({
    options: {
      reference: { type: 'string' },
      candidate: { type: 'string' },
      browser: { type: 'string', default: 'chrome' },
      what: { type: 'string' },
      shape: { type: 'string' },
      blocks: { type: 'string', default: String(BLOCKS_DEFAULT) },
      starts: { type: 'string', default: String(STARTS_PER_BLOCK_DEFAULT) },
      out: { type: 'string' },
      report: { type: 'string' },
    },
  });

  if (given.report !== undefined) {
    const out = resolve(given.report);
    const saved = JSON.parse(readFileSync(join(out, 'blocks.json'), 'utf8')) as { meta: VersusMeta; blocks: BlockRecord[] };
    const result = judgeStarts(saved.meta, saved.blocks);
    const { markdown, values } = versusReport(saved.meta, saved.blocks, result);
    writeAtomic(join(out, 'values.json'), values);
    writeAtomic(join(out, 'report.md'), markdown);
    console.log(markdown);
    process.exitCode = versusExitCode(saved.meta, result, false);
    return;
  }

  const { what } = given;
  if (!given.reference || !given.candidate) throw new Error('--reference <recipe> and --candidate <recipe> are both needed');
  if (what !== 'share' && what !== 'join') throw new Error('--what is share or join');
  if (!given.shape) throw new Error('--shape <step> is missing');
  const shape = parseSteps(`${given.shape}:1`)[0]!.step;
  const blocksPerServer = positiveInt('blocks', given.blocks);
  const startsPerBlock = positiveInt('starts', given.starts);
  const browser = browserFrom(given.browser);
  const recipes: Record<Role, ReturnType<typeof readRecipe>> = {
    reference: recipeAt(given.reference),
    candidate: recipeAt(given.candidate),
  };
  const out = resolve(given.out ?? mkdtempSync(join(tmpdir(), 'mrig-versus-')));
  if (existsSync(join(out, 'blocks.json'))) throw new Error(`${out} already holds a versus session`);
  mkdirSync(out, { recursive: true });

  const slots = blockSchedule(blocksPerServer);
  const order = slots.map((s) => `${s.role === 'reference' ? 'R' : 'C'}${s.no}`).join(', ');
  console.log(
    `plan: ${what} on ${shape} (${browser}), ${blocksPerServer} blocks per server x ${startsPerBlock} starts (${order}), ` +
    `about ${estimateMinutes(what, blocksPerServer, startsPerBlock)} min, out ${out}`,
  );

  const meta: VersusMeta = {
    what, shape, browser, blocks: blocksPerServer, startsPerBlock,
    servers: { reference: recipes.reference.name, candidate: recipes.candidate.name },
    state: 'running', stopReason: null,
  };
  const blocks: BlockRecord[] = [];
  let stopped = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      stopped = true;
      meta.state = 'interrupted';
      save(out, meta, blocks);
    });
  }
  save(out, meta, blocks);

  for (const slot of slots) {
    if (stopped) break;
    const recipe = recipes[slot.role];
    for (let attempt = 1; attempt <= 2 && !stopped; attempt++) {
      const folder = join(out, `${slot.role}-${slot.no}${attempt > 1 ? `-again${attempt - 1}` : ''}`);
      console.log(`block ${slot.role} ${slot.no} (try ${attempt}): ${recipe.name}`);
      const { session, serverStarted } = await runStarts({
        recipe, browser, what, shape, wanted: startsPerBlock, out: folder,
      });
      const record: BlockRecord = { role: slot.role, no: slot.no, attempt, serverStarted, session };
      attachReferenceAllocator(record, what);
      blocks.push(record);
      save(out, meta, blocks);
      if (serverStarted) break;
      if (attempt === 2) {
        meta.state = 'failed';
        meta.stopReason = `${slot.role} ${recipe.name} failed to start its server twice in block ${slot.no}: ${session.failed ?? 'unknown'}`;
      }
    }
    if (meta.state === 'failed') break;
  }

  if (meta.state === 'running') meta.state = stopped ? 'interrupted' : 'finished';
  const result = save(out, meta, blocks);
  console.log(`\n${versusReport(meta, blocks, result).markdown}`);
  process.exitCode = versusExitCode(meta, result, stopped);
}

await runCli();
