// The api door's bundle carries no demo code or fixtures (docs/cutover.md, W1-8). This runs a real
// production build in api mode, so it takes about 20 seconds.
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Strings that exist only in src/demo/fixtures and src/data/seedData.ts. `rantai.test` is not one:
// the docs viewer's copy of ARCHITECTURE.md mentions it.
const SENTINELS = [
  'd4e46990-03ec-576f-bd57-a649023a8125', // fixture org id
  '94bcde57-5863-5a56-8dac-48bc39c90cef', // fixture user id
  'Replace 100vh with 100dvh in sticky summary wrapper', // seed task title
];

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

describe('api-only production build', () => {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'achilles-api-build-'));
  const saved = { mode: process.env.VITE_API_MODE, hybrid: process.env.VITE_HYBRID_DEMO };

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
    for (const [key, value] of [['VITE_API_MODE', saved.mode], ['VITE_HYBRID_DEMO', saved.hybrid]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it(
    'builds, and no emitted file carries a fixture or seed string',
    async () => {
      // Set explicitly so a developer's .env.local with hybrid on cannot change what is tested.
      process.env.VITE_API_MODE = 'api';
      process.env.VITE_HYBRID_DEMO = 'false';
      const { build } = await import('vite');
      await build({
        root: webRoot,
        configFile: path.join(webRoot, 'vite.config.ts'),
        mode: 'production',
        logLevel: 'error',
        build: { outDir, emptyOutDir: true },
      });

      const files = filesUnder(outDir);
      expect(files.some((f) => f.endsWith('.js'))).toBe(true);
      const leaks = files.flatMap((file) => {
        const text = readFileSync(file, 'utf8');
        return SENTINELS.filter((s) => text.includes(s)).map((s) => `${path.relative(outDir, file)}: ${s}`);
      });
      expect(leaks).toEqual([]);
    },
    120_000
  );
});
