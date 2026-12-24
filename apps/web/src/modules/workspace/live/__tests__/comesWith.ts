// What a module brings along, to keep the editors out of what the Drive loads.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every module that comes with `entry` at once, by the imports that are not of types alone. */
export function comesWith(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const src = fileURLToPath(new URL('../../../../', import.meta.url));
  const walk = (file: string) => {
    const name = relative(src, file);
    if (files.has(name)) return;
    files.add(name);
    const text = readFileSync(file, 'utf8');
    for (const [, clause, from] of text.matchAll(/^(?:import|export)\s+(?!type\b)([^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
      if (clause && /^\{(\s*type\s+\w+(\s+as\s+\w+)?\s*,?)+\}\s+from\s+$/.test(clause)) continue;
      if (!from.startsWith('.')) {
        packages.add(from);
        continue;
      }
      const base = join(dirname(file), from);
      const next = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(existsSync);
      if (next) walk(next);
    }
  };
  walk(join(src, entry));
  return { files, packages };
}
