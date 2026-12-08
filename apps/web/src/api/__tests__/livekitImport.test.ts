// W3-6w acceptance, written by the lead before the build: `livekit-client` loads only on first use, from
// one file, so it never reaches the main bundle. Type-only imports are allowed anywhere.
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dir, '..', '..');
const LOADER = 'api/media/livekitSession.ts';

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== '__tests__' && name !== 'content') out.push(...sources(path));
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

// A static value import or re-export of the package; `import type` and `export type` are fine.
const STATIC_IMPORT = /^\s*(import|export)\s+(?!type\b)[^;]*?from\s+['"]livekit-client['"]/m;
const BARE_IMPORT = /^\s*import\s+['"]livekit-client['"]/m;
const DYNAMIC_IMPORT = /import\(\s*['"]livekit-client['"]\s*\)/;

describe('livekit-client loading', () => {
  const files = sources(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, 'utf8') }));

  it('is never imported for its values at module load', () => {
    const offenders = files.filter((f) => STATIC_IMPORT.test(f.text) || BARE_IMPORT.test(f.text)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('is loaded on demand by the LiveKit session and nowhere else', () => {
    const loaders = files.filter((f) => DYNAMIC_IMPORT.test(f.text)).map((f) => f.path);
    expect(loaders).toEqual([LOADER]);
  });
});
