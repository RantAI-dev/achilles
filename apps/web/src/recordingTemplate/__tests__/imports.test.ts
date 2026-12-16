// Behaviour 17: the template page stands alone. It imports nothing from the app's state, data access,
// auth, demo or module code, so Egress's headless Chrome loads it without the rest of the app.
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const TEMPLATE_DIR = resolve(import.meta.dir, '..');
const SRC_DIR = resolve(TEMPLATE_DIR, '..');
const FORBIDDEN_TOP_LEVEL = ['store', 'api', 'auth', 'demo', 'modules'];

// Static imports, re-exports, dynamic imports and require calls, with the module specifier captured.
const SPECIFIER =
  /(?:\bimport\s+(?:[^'"`;]*?\bfrom\s*)?|\bexport\s+[^'"`;]*?\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => /\.(ts|tsx)$/.test(name))
    .map((name) => join(dir, name));
}

/** The top-level folder under src/ that a specifier reaches, or null for a package import. */
function reachedFolder(file: string, specifier: string): string | null {
  if (specifier.startsWith('.')) {
    return relative(SRC_DIR, resolve(dirname(file), specifier)).split('/')[0] ?? null;
  }
  if (specifier.startsWith('@/')) {
    return specifier.slice(2).split('/')[0] ?? null;
  }
  return null;
}

describe('recording template imports', () => {
  it('reaches no store, api, auth, demo or module code, by relative path or @/ alias', () => {
    const files = sourceFiles(TEMPLATE_DIR);
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(SPECIFIER)) {
        const specifier = match[1] ?? '';
        const folder = reachedFolder(file, specifier);
        if (folder !== null && FORBIDDEN_TOP_LEVEL.includes(folder)) {
          offenders.push(`${relative(TEMPLATE_DIR, file)} imports ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
