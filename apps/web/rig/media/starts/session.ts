/** Runs the scheduled blocks of a repeated-starts comparison using an injected block runner. */
import { join } from 'node:path';
import type { BrowserKind, ServerRecipe, StepName } from '../types.ts';
import type { What } from './records.ts';
import type { Session } from './table.ts';
import { blockSchedule, type BlockRecord, type Role, type VersusMeta } from './verdict.ts';

export interface BlockRunArgs {
  recipe: ServerRecipe;
  browser: BrowserKind;
  what: What;
  shape: StepName;
  wanted: number;
  out: string;
  role: Role;
  no: number;
  attempt: number;
}

export type BlockRunner = (args: BlockRunArgs) => Promise<{ session: Session; serverStarted: boolean }>;

export interface RunVersusOptions {
  meta: VersusMeta;
  recipes: Record<Role, ServerRecipe>;
  out: string;
  runBlock: BlockRunner;
  stopped: () => boolean;
  onSave?: (meta: VersusMeta, blocks: readonly BlockRecord[]) => void;
  say?: (line: string) => void;
}

/** Retries a block once only when the server failed to start; stops the session after a second such failure. */
export async function runVersusSession(options: RunVersusOptions): Promise<{ meta: VersusMeta; blocks: BlockRecord[] }> {
  const { meta, recipes, out, runBlock, stopped, onSave, say } = options;
  const blocks: BlockRecord[] = [];
  onSave?.(meta, blocks);

  for (const slot of blockSchedule(meta.blocks)) {
    if (stopped()) break;
    const recipe = recipes[slot.role];
    for (let attempt = 1; attempt <= 2 && !stopped(); attempt++) {
      const folder = join(out, `${slot.role}-${slot.no}${attempt > 1 ? `-again${attempt - 1}` : ''}`);
      say?.(`block ${slot.role} ${slot.no} (try ${attempt}): ${recipe.name}`);
      const { session, serverStarted } = await runBlock({
        recipe, browser: meta.browser, what: meta.what, shape: meta.shape, wanted: meta.startsPerBlock,
        out: folder, role: slot.role, no: slot.no, attempt,
      });
      blocks.push({ role: slot.role, no: slot.no, attempt, serverStarted, session });
      onSave?.(meta, blocks);
      if (serverStarted) break;
      if (attempt === 2) {
        meta.state = 'failed';
        meta.stopReason = `${slot.role} ${recipe.name} failed to start its server twice in block ${slot.no}: ${session.failed ?? 'unknown'}`;
      }
    }
    if (meta.state === 'failed') break;
  }

  if (meta.state === 'running') meta.state = stopped() ? 'interrupted' : 'finished';
  onSave?.(meta, blocks);
  return { meta, blocks };
}
