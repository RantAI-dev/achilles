/**
 * Runs repeated starts for a reference and a candidate in turn and judges them against fixed limits:
 *
 *   flock -o ~/.cache/achilles-heavy.lock timeout -k 30 35m \
 *     bun rig/media/starts/versus.ts --reference rig/media/recipes/livekit.json --candidate <recipe> \
 *       --browser chrome --what join|share --shape rate400 [--blocks 4] [--starts 5] --out <folder>
 *   bun rig/media/starts/versus.ts --report <folder>
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { stateChanges } from '../metrics/allocator.ts';
import { browserFrom } from '../run/arguments.ts';
import { parseSteps } from '../run/steps.ts';
import { readRecipe } from '../stack/recipe.ts';
import { joinCongestion } from './judged.ts';
import { BLOCKS_DEFAULT, STARTS_PER_BLOCK_DEFAULT } from './limits.ts';
import type { What } from './records.ts';
import { versusReport } from './report.ts';
import { runVersusSession, type BlockRunner } from './session.ts';
import { runStarts } from './starts.ts';
import { blocksReplacer, validateSession } from './validate.ts';
import { blockSchedule, judgeStarts, versusExitCode, type BlockRecord, type Role, type VersusMeta } from './verdict.ts';

const RIG = resolve(import.meta.dir, '..');
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
const recipeAt = (path: string) => readRecipe(existsSync(path) ? resolve(path) : join(RIG, path));

/** A reader, or a kill, never sees half a file. */
function writeAtomic(path: string, text: string) {
  writeFileSync(`${path}.part`, text);
  renameSync(`${path}.part`, path);
}

function save(out: string, meta: VersusMeta, blocks: readonly BlockRecord[]) {
  const result = judgeStarts(meta, blocks);
  const report = versusReport(meta, blocks, result);
  writeAtomic(join(out, 'blocks.json'), `${JSON.stringify({ meta, blocks }, blocksReplacer, 2)}\n`);
  writeAtomic(join(out, 'values.json'), report.values);
  writeAtomic(join(out, 'report.md'), report.markdown);
  return { result, report };
}

function attachReferenceAllocator(role: Role, what: What, session: BlockRecord['session']) {
  if (role !== 'reference' || what !== 'join') return;
  const log = join(session.out, 'logs', 'server.log');
  if (!existsSync(log)) return;
  const changes = stateChanges(readFileSync(log, 'utf8'));
  for (const start of session.starts) start.allocator = joinCongestion(changes, start, session.liveKit);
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
    for (const stale of ['report.md', 'values.json']) rmSync(join(out, stale), { force: true });
    let saved: { meta: VersusMeta; blocks: BlockRecord[] };
    try {
      saved = validateSession(JSON.parse(readFileSync(join(out, 'blocks.json'), 'utf8')));
    } catch (error) {
      console.error(`refused ${join(out, 'blocks.json')}: ${(error as Error).message}`);
      process.exitCode = 1;
      return;
    }
    const result = judgeStarts(saved.meta, saved.blocks);
    const report = versusReport(saved.meta, saved.blocks, result);
    writeAtomic(join(out, 'values.json'), report.values);
    writeAtomic(join(out, 'report.md'), report.markdown);
    console.log(`${report.markdown}\n${report.summary}`);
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

  const order = blockSchedule(blocksPerServer).map((s) => `${s.role === 'reference' ? 'R' : 'C'}${s.no}`).join(', ');
  console.log(
    `plan: ${what} on ${shape} (${browser}), ${blocksPerServer} blocks per server x ${startsPerBlock} starts (${order}), ` +
    `about ${estimateMinutes(what, blocksPerServer, startsPerBlock)} min, out ${out}`,
  );

  const meta: VersusMeta = {
    what, shape, browser, blocks: blocksPerServer, startsPerBlock,
    servers: { reference: recipes.reference.name, candidate: recipes.candidate.name },
    state: 'running', stopReason: null,
  };
  let signalCode: number | null = null;
  let latest: readonly BlockRecord[] = [];
  for (const [signal, code] of Object.entries(SIGNALS)) {
    process.on(signal, () => {
      signalCode = code;
      meta.state = 'interrupted';
      save(out, meta, latest);
    });
  }

  const runBlock: BlockRunner = async ({ recipe, wanted, out: folder, role }) => {
    const res = await runStarts({ recipe, browser, what, shape, wanted, out: folder });
    attachReferenceAllocator(role, what, res.session);
    return res;
  };
  const finished = await runVersusSession({
    meta, recipes, out, runBlock,
    stopped: () => signalCode !== null,
    onSave: (m, b) => { latest = b; save(out, m, b); },
    say: (line) => console.log(line),
  });
  const { result, report } = save(out, finished.meta, finished.blocks);
  console.log(`\n${report.markdown}\n${report.summary}`);
  process.exitCode = versusExitCode(finished.meta, result, signalCode !== null, signalCode ?? 130);
}

await runCli();
