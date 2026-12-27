// `bun run typecheck` covers only `src`, so this test is what keeps the rig's types checked in CI.
import { expect, it } from 'bun:test';
import { join } from 'node:path';

const WEB = join(import.meta.dir, '..', '..', '..');

it('the media rig has no type error', () => {
  const run = Bun.spawnSync(['node_modules/typescript7/bin/tsc', '-p', 'rig/media/tsconfig.json', '--noEmit'], { cwd: WEB });
  expect(run.stdout.toString() + run.stderr.toString()).toBe('');
  expect(run.exitCode).toBe(0);
}, 60_000);
