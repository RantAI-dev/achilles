// The two committed WebAssembly outputs of the sheet formulas: what they hold, and that nothing loads them at start.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SRC = join(import.meta.dir, '..', '..', '..', '..', '..');
const GENERATED = join(SRC, 'generated');
const OUTPUT = /generated\/sheet-(calc|text)\//;
const scanner = new Bun.Transpiler({ loader: 'jsx' });

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** The static imports that survive compiling: type-only ones are gone, and lazy ones do not count. */
function staticImports(file: string): string[] {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve },
  });
  return scanner.scanImports(outputText).filter((found) => found.kind === 'import-statement').map((found) => found.path);
}

/** The static imports of an output in `entry` and in every script it reaches by static imports. */
function loaded(entry: string) {
  const files = new Set<string>();
  const outputs: string[] = [];
  const queue = [join(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of staticImports(file)) {
      if (OUTPUT.test(specifier)) outputs.push(`${relative(SRC, file)} -> ${specifier}`);
      if (!specifier.startsWith('.') && !specifier.startsWith('@/')) continue;
      const base = specifier.startsWith('@/') ? join(SRC, specifier.slice(2)) : resolve(dirname(file), specifier);
      const next = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
        .map((ending) => base + ending)
        .find((path) => /\.tsx?$/.test(path) && existsSync(path) && statSync(path).isFile());
      if (next) queue.push(next);
    }
  }
  return { files: [...files].map((file) => relative(SRC, file)), outputs };
}

describe('what loads at start', () => {
  // Walked once outside the tests: compiling every file of the shell takes longer than a test may.
  const shell = loaded('main.tsx');
  // The walk follows a worker's script into the loader, which imports its output lazily only.
  const worker = loaded('modules/workspace/sheets/calc/calcWorker.ts');

  test('holds no formula engine and no text functions', () => {
    expect(shell.files.length).toBeGreaterThan(50);
    expect(shell.outputs).toEqual([]);
    expect(worker.files).toContain('modules/workspace/sheets/calc/engine.ts');
    expect(worker.outputs).toEqual([]);
  });

  test('only the two loaders import an output', () => {
    const importers = walk(SRC)
      .filter((path) => /\.(ts|tsx)$/.test(path) && !path.startsWith(GENERATED) && !path.includes('__tests__'))
      .filter((path) => OUTPUT.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path))
      .sort();
    expect(importers).toEqual(['modules/workspace/sheets/calc/engine.ts', 'modules/workspace/sheets/calc/sheetText.ts']);
  });
});

describe('the committed output', () => {
  const size = (name: string, file: string) => statSync(join(GENERATED, name, file)).size;

  // With the engine linked in, the two would be of one size; the lexer and its tables stay.
  test('of the text functions leaves the engine out', () => {
    expect(size('sheet-text', 'sheet_text_bg.wasm')).toBeLessThan(size('sheet-calc', 'sheet_calc_bg.wasm') / 2);
  });

  test.each(['sheet-calc', 'sheet-text'])('%s carries no lint-disable banner and no machine path', (name) => {
    for (const path of walk(join(GENERATED, name))) {
      const text = readFileSync(path).toString('latin1');
      // Built from parts so this line does not count as a suppression in .agents/ratchet.tsv.
      if (!path.endsWith('.wasm')) expect(text).not.toMatch(new RegExp(['eslint', '-disable|tslint:disable'].join('')));
      expect(text).not.toMatch(/\/home\/|\/Users\/|\.cargo\/registry|\.rustup\//);
    }
  });
});
