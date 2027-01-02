// The history panel of an uploaded file loads no yjs.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SRC = join(import.meta.dir, '..', '..', '..', '..');
const scanner = new Bun.Transpiler({ loader: 'jsx' });

/** The imports that survive compiling: type-only ones are gone. */
function imports(file: string) {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve },
  });
  return scanner.scanImports(outputText);
}

/** The files reached from `entry` by imports that load with it, and the packages they name. */
function walk(entry: string) {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const queue = [join(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { kind, path } of imports(file)) {
      if (kind !== 'import-statement') continue;
      if (!path.startsWith('.') && !path.startsWith('@/')) {
        packages.add(path);
        continue;
      }
      const base = path.startsWith('@/') ? join(SRC, path.slice(2)) : resolve(dirname(file), path);
      const next = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
        .map((ending) => base + ending)
        .find((found) => /\.tsx?$/.test(found) && existsSync(found) && statSync(found).isFile());
      if (next) queue.push(next);
    }
  }
  return { files: [...seen].map((file) => relative(SRC, file)), packages: [...packages] };
}

const YJS = /^(yjs|lib0)(\/|$)/;

describe('what the file history panel loads', () => {
  const loaded = walk('components/version-history/file/FileVersionHistoryPanel.tsx');

  test('holds no yjs', () => {
    expect(loaded.files).toContain('components/version-history/file/FileVersionHistoryPanel.tsx');
    expect(loaded.packages.filter((name) => YJS.test(name))).toEqual([]);
  });
});
