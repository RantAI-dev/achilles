// Follows a module's imports the way the bundler does and reports each import that breaks Behaviour 17.
// Type-only imports are dropped, because the bundler drops them too. Packages are not followed.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const TEMPLATE_ENTRY = join(SRC_DIR, 'recordingTemplate', 'main.tsx');

const FORBIDDEN_TOP_LEVEL = ['store', 'auth', 'demo', 'modules'];

// `import x from`, `export * from` and `export { y } from`, with the keyword and the clause captured.
const FROM_STATEMENT = /\b(import|export)\s+((?:type\s+)?)([^'"`;]*?)\s*from\s*(['"])([^'"\n]+)\4/g;
const SIDE_EFFECT_IMPORT = /\bimport\s*(['"])([^'"\n]+)\1/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;

/** The module specifiers that a source file imports or re-exports at run time. */
export function importedSpecifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const specifiers: string[] = [];
  for (const match of code.matchAll(FROM_STATEMENT)) {
    const typeKeyword = match[2] ?? '';
    const clause = match[3] ?? '';
    if (typeKeyword !== '' || isTypeOnlyClause(clause)) continue;
    specifiers.push(match[5] ?? '');
  }
  for (const match of code.matchAll(SIDE_EFFECT_IMPORT)) specifiers.push(match[2] ?? '');
  for (const match of code.matchAll(DYNAMIC_IMPORT)) specifiers.push(match[2] ?? '');
  return specifiers;
}

/** `{ type A, type B }` imports nothing at run time. `{ type A, b }` keeps `b`, so it is not type-only. */
function isTypeOnlyClause(clause: string): boolean {
  const named = /^\{([\s\S]*)\}$/.exec(clause.trim());
  if (!named) return false;
  const items = (named[1] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  return items.length > 0 && items.every((item) => /^type\s/.test(item));
}

/** Why a file under src/ must not be reached from the template, or null when it may. */
export function forbiddenReason(srcRelative: string): string | null {
  if (srcRelative === '..' || srcRelative.startsWith('../')) return 'it is outside src/';
  const [top, second] = srcRelative.split('/');
  if (FORBIDDEN_TOP_LEVEL.includes(top ?? '')) return `it is under src/${top}/`;
  if (top === 'api' && second !== 'media') return 'it is under src/api/ outside src/api/media/';
  return null;
}

export interface GraphReport {
  /** Every file the walk reached, relative to src/, with forward slashes. */
  files: string[];
  /** One line per import that breaks the rule, or that does not resolve. */
  offenders: string[];
}

type Resolved = { kind: 'file'; path: string } | { kind: 'missing' } | { kind: 'package' };

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

function resolveImport(fromFile: string, specifier: string): Resolved {
  if (specifier.startsWith('@/')) return resolveCandidates(join(SRC_DIR, specifier.slice(2)));
  if (specifier.startsWith('.')) return resolveCandidates(resolve(dirname(fromFile), specifier));
  return { kind: 'package' };
}

function resolveCandidates(base: string): Resolved {
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
  const found = candidates.find(isFile);
  return found ? { kind: 'file', path: found } : { kind: 'missing' };
}

function srcPath(absolute: string): string {
  return relative(SRC_DIR, absolute).split('\\').join('/');
}

/** Walks the imports of `entry`, and every file they reach, and reports what breaks the rule. */
export function checkImportGraph(entry: string): GraphReport {
  const files: string[] = [];
  const offenders: string[] = [];
  const queued = new Set<string>([entry]);
  const pending = [entry];
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    files.push(srcPath(next));
    if (!/\.tsx?$/.test(next)) continue;
    for (const specifier of importedSpecifiers(readFileSync(next, 'utf8'))) {
      const target = resolveImport(next, specifier);
      if (target.kind === 'package') continue;
      if (target.kind === 'missing') {
        offenders.push(`${srcPath(next)} imports ${specifier}, which does not resolve`);
        continue;
      }
      const reason = forbiddenReason(srcPath(target.path));
      if (reason !== null) {
        offenders.push(`${srcPath(next)} imports ${specifier}: ${reason}`);
        continue;
      }
      if (!queued.has(target.path)) {
        queued.add(target.path);
        pending.push(target.path);
      }
    }
  }
  return { files, offenders };
}
