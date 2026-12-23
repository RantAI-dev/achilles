// The document sync client brings yjs with it, so nothing the shell loads at start may reach it.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SRC = join(import.meta.dir, '..', '..');
const HEAVY = /^(yjs|lib0|@tiptap)(\/|$)|generated\/doc-codec/;
const UI = /^(@base-ui|react-dom|lucide-react)(\/|$)|(^|\/)components\//;
const scanner = new Bun.Transpiler({ loader: 'jsx' });

/** The static imports that survive compiling: type-only ones are gone, and lazy ones do not count. */
function staticImports(file: string): string[] {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve },
  });
  return scanner
    .scanImports(outputText)
    .filter((found) => found.kind === 'import-statement')
    .map((found) => found.path);
}

/** The source file an import names, or null for a package or a file that is no script. */
function sourceOf(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.') && !specifier.startsWith('@/')) return null;
  const base = specifier.startsWith('@/') ? join(SRC, specifier.slice(2)) : resolve(dirname(from), specifier);
  const found = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']
    .map((ending) => base + ending)
    .find((path) => /\.tsx?$/.test(path) && existsSync(path) && statSync(path).isFile());
  return found ?? null;
}

/** Every file reached from `entry`, and the imports met on the way that `unwanted` names. */
function walk(entry: string, unwanted = HEAVY) {
  const seen = new Set<string>();
  const heavy: string[] = [];
  const queue = [join(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of staticImports(file)) {
      if (unwanted.test(specifier)) heavy.push(`${relative(SRC, file)} -> ${specifier}`);
      else {
        const next = sourceOf(file, specifier);
        if (next) queue.push(next);
      }
    }
  }
  return { files: [...seen].map((file) => relative(SRC, file)), heavy };
}

// Plan 35.
describe('what loads at start', () => {
  const shell = walk('main.tsx');

  test('the walk follows the shell into its parts', () => {
    expect(shell.files).toContain('App.tsx');
    expect(shell.files.length).toBeGreaterThan(50);
  });

  test('holds no yjs, editor or codec', () => {
    expect(shell.heavy).toEqual([]);
  });

  // With the walk above, this is what would fail if the shell imported the session.
  test('the session is something the walk would catch', () => {
    expect(walk('lib/docSync/session.ts').heavy).not.toEqual([]);
  });

  // The demo's room brings yjs too: only the document socket imports it, and lazily.
  test('the demo room is something the walk would catch', () => {
    expect(walk('demo/docRoom.ts').heavy).not.toEqual([]);
  });

  // A room loads the rules of its own kind of document, when it opens.
  test('the demo room holds the rules of no kind from the start', () => {
    const { files } = walk('demo/docRoom.ts');
    expect(files).not.toContain('demo/docRules.ts');
    expect(files).not.toContain('demo/sheetRules.ts');
  });

  test('the table of kinds loads no yjs', () => {
    expect(walk('demo/docKinds.ts').heavy).toEqual([]);
  });

  test('the sheet rules are something the walk would catch', () => {
    expect(walk('demo/sheetRules.ts').heavy).not.toEqual([]);
  });

  // The model brings yjs through most of its files, not all, so it is named as well.
  test('holds neither the sheet rules nor the sheet model', () => {
    const rules = /^demo\/sheet(Rules|Schema|Values|Counts)\.ts$|^modules\/workspace\/sheets\/model\//;
    expect(walk('demo/sheetRules.ts').files.filter((file) => rules.test(file)).length).toBeGreaterThan(4);
    expect(shell.files.filter((file) => rules.test(file))).toEqual([]);
  });
});

// Plan 31: the shell may read unsent text, so its store stays free of yjs.
test('the store of unsent text loads no yjs, also not through another file', () => {
  expect(walk('lib/docSync/unsentText.ts').heavy).toEqual([]);
});

// Stores and data hooks ask who is signed in, also where no page exists. Base UI decides once, when it
// loads, whether there is one, so a dialog mounted later in the same process would never open.
describe('the session hook', () => {
  test('loads no UI component', () => {
    expect(walk('auth/SessionContext.tsx', UI).heavy).toEqual([]);
  });

  test('its provider, which draws the question before a sign-out, is something the walk would catch', () => {
    expect(walk('auth/SessionProvider.tsx', UI).heavy).not.toEqual([]);
  });
});
