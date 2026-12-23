// The header and the history panel load neither yjs nor the sheet code before a preview is asked for.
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

const SHEET_CODE = /^modules\/workspace\/sheets\/(model|screen|grid|calc)\//;
const YJS = /^(yjs|lib0)(\/|$)/;

describe('what the history button and panel load', () => {
  const loaded = walk('modules/workspace/drive/useDocVersionHistory.tsx');

  test('holds neither yjs nor the sheet code', () => {
    expect(loaded.files).toContain('components/version-history/VersionHistoryBody.tsx');
    expect(loaded.files.filter((file) => SHEET_CODE.test(file))).toEqual([]);
    expect(loaded.packages.filter((name) => YJS.test(name))).toEqual([]);
  });

  test('the sheet preview is something the walk would catch', () => {
    const preview = walk('modules/workspace/sheets/live/SheetVersionPreview.tsx');
    expect(preview.files.some((file) => SHEET_CODE.test(file))).toBe(true);
    expect(preview.packages.some((name) => YJS.test(name))).toBe(true);
  });
});
