#!/usr/bin/env bun
// Which web test files a change can affect, for scripts/check.sh --changed.
//
//   bun scripts/lib/web-select.mjs [--root DIR] < changed-files.txt
//
// Changed files are repository-relative paths, one per line on stdin (or as arguments).
// Standard output is one of:
//   ALL                  run every web test file
//   <path> (one a line)  run only these test files (empty output runs none)
// A one-line reason goes to stderr either way. The decision fails closed: anything the
// selector cannot prove local to one module prints ALL, because running every test is
// slow but never wrong. scripts/check.sh calls this only outside CI; full runs and CI
// run every file without asking.
//
// The rule, per changed file:
//   - a test file under apps/web/ selects itself, and every test file of its module
//     when it sits under apps/web/src/modules/<name>/;
//   - a file under apps/web/src/modules/<name>/ selects every test file in that module,
//     plus every test file that imports the changed file, directly or transitively
//     (through the import graph of apps/web/src, relative imports, dynamic imports and
//     the tsconfig `@/` alias included);
//   - any other file that can affect the web tests (shared code under apps/web/, the
//     gate scripts under scripts/, the gate config under .github/, .agents/ and
//     .githooks/, the two docs the web part syncs) selects ALL;
//   - a file that cannot affect the web tests through imports is ignored here, which
//     is safe only because of the next rule;
//   - additionally, every test file that reads files from disk (it scans apps/web/src
//     or reads a repository file by path, as the parity tests for the Rust crates do)
//     is always selected, because no import edge reaches it.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const TEST_RE = /([._](test|spec)|_(test|spec))\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
// A test file whose text touches the filesystem APIs below can break on any change,
// imported or not (source scans, parity fixtures read by path), so it always runs.
const DISK_RE = /\breadFileSync\b|\breadFile\s*\(|\breaddirSync\b|\bBun\.file\s*\(|\bBun\.Glob\b|\bglobSync\b|\bglob\s*\(|['"](?:node:)?fs(?:\/promises)?['"]/;
const SCRIPT_RE = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);
const PROBE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs', '.d.ts', '.json', '.css'];

let root = process.cwd();
const positional = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--root') {
    if (++i >= argv.length) failUsage('--root needs a directory');
    root = path.resolve(argv[i]);
  } else if (argv[i] === '--') {
    positional.push(...argv.slice(++i));
    break;
  } else if (argv[i].startsWith('-')) {
    failUsage(`unknown option ${argv[i]}`);
  } else {
    positional.push(argv[i]);
  }
}
function failUsage(msg) {
  console.error(`web-select: ${msg}`);
  process.exit(2);
}

const input = positional.length > 0 ? positional.join('\n') : await Bun.stdin.text();
const changed = [...new Set(input.split('\n').map((s) => s.trim().replace(/^\.\//, '')).filter(Boolean))];

// ALL is a decision, not an error: the caller runs every file and stays green on the
// selector's say-so. The reason line is the proof in the gate log.
function all(reason) {
  console.error(`web-select: all web tests (${reason})`);
  console.log('ALL');
  process.exit(0);
}
function none(reason) {
  console.error(`web-select: no web tests selected (${reason})`);
  process.exit(0);
}

// --- classify the change -------------------------------------------------------
const modules = new Set();
const changedTests = [];
const seeds = [];
for (const f of changed) {
  const onDisk = existsSync(path.join(root, f));
  if (TEST_RE.test(f) && f.startsWith('apps/web/')) {
    const tm = f.match(/^apps\/web\/src\/modules\/([^/]+)\//);
    if (tm) modules.add(tm[1]);
    if (onDisk) { changedTests.push(f); seeds.push(f); }
    continue;
  }
  const mod = f.match(/^apps\/web\/src\/modules\/([^/]+)\/(.+)$/);
  if (mod) {
    modules.add(mod[1]);
    if (onDisk) seeds.push(f);
    continue;
  }
  if (f.startsWith('apps/web/')) all(`${f} is outside a module`);
  if (f.startsWith('scripts/')) all(`${f} is a gate script`);
  // check.sh runs every part for these, so the web part must not select no tests.
  if (f.startsWith('.github/') || f.startsWith('.agents/') || f.startsWith('.githooks/')) all(`${f} is gate configuration`);
  if (f === 'docs/REQUIREMENTS.md' || f === 'docs/ARCHITECTURE.md') all(`${f} is synced into the web tests`);
  // Anything else (Rust, contracts, docs, deploy) reaches no web test through an
  // import. It can still reach one by path: the disk-reading tests selected below
  // read Rust sources and fixtures by path, so they run whenever the web part runs.
}
// Only an empty change selects nothing. Any other change that reaches this selector
// (the web part is running) still selects the disk-reading tests below, even when the
// changed files are all outside apps/web, such as a crates file a parity test reads.
if (changed.length === 0) none('no changed files');

// --- the path aliases, from the tsconfig the typechecker uses -------------------
let aliases;
try {
  const tsconfig = JSON.parse(readFileSync(path.join(root, 'apps/web/tsconfig.json'), 'utf8'));
  aliases = Object.entries(tsconfig.compilerOptions?.paths ?? {}).map(([pattern, targets]) => {
    if (!pattern.endsWith('/*') || !Array.isArray(targets) || targets.length !== 1 || !targets[0].endsWith('/*')) {
      throw new Error(`unsupported tsconfig path pattern ${pattern}`);
    }
    // `@/*` -> `./src/*`, relative to apps/web.
    return { prefix: pattern.slice(0, -1), base: `apps/web/${targets[0].slice(2, -1)}` };
  });
} catch (e) {
  all(`cannot read the tsconfig aliases: ${e.message}`);
}

// --- every file under apps/web, then the import graph over src ------------------
function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'));
    }
  }
  return out;
}
let allFiles;
try {
  const webDir = path.join(root, 'apps/web');
  if (!existsSync(path.join(webDir, 'src'))) all(`no ${path.relative(root, webDir)}/src directory`);
  allFiles = walk(webDir, []);
} catch (e) {
  all(`cannot list the web sources: ${e.message}`);
}
const fileSet = new Set(allFiles);

function probe(base) {
  if (fileSet.has(base)) return base;
  for (const ext of PROBE_EXTS) if (fileSet.has(base + ext)) return base + ext;
  for (const ext of PROBE_EXTS) if (fileSet.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  // Bundler-style extension swaps: `./foo.js` naming foo.ts, and the like.
  const m = base.match(/\.(js|jsx|mjs|cjs)$/);
  if (m) {
    const stem = base.slice(0, -m[0].length);
    for (const ext of PROBE_EXTS) if (fileSet.has(stem + ext)) return stem + ext;
    for (const ext of PROBE_EXTS) if (fileSet.has(`${stem}/index${ext}`)) return `${stem}/index${ext}`;
  }
  return null;
}

// The clause between `import` and `from` may hold comments, and a comment may hold an
// apostrophe (`// the value isn't a string`), so comments are consumed as part of the
// clause instead of stopping the match at their quote. The clause still stops at a
// quote or semicolon, so it cannot run past the statement.
const GAP = String.raw`(?:\s|//[^\n]*|/\*[\s\S]*?\*/)*`;
const CLAUSE = String.raw`(?:[^'";]|//[^\n]*|/\*[\s\S]*?\*/)*?`;
const IMPORT_RE = new RegExp(
  String.raw`(?:\bimport\b${GAP}(?:${CLAUSE}${GAP}\bfrom\b${GAP})?|\bexport\b${GAP}${CLAUSE}${GAP}\bfrom\b${GAP}|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])((?:(?!\1).)+)\1`,
  'g',
);
// A cruder net under the same matches: every `import`/`export ... from '...'` shape in
// the file must have been matched above, or the edge is lost silently (a clause with a
// string-literal name, say). More declarations than matches fails closed to ALL.
const FROM_DECL_RE = /\b(?:import|export)\b[^;]*?\bfrom\s*['"]/g;
const DYNAMIC_EXPR_RE = /\b(?:import|require)\s*\(\s*(?!['"])/;
const importers = new Map(); // imported file -> files that import it
for (const rel of allFiles) {
  if (!rel.startsWith('apps/web/src/') || !SCRIPT_RE.test(rel)) continue;
  let source;
  try {
    source = readFileSync(path.join(root, rel), 'utf8');
  } catch (e) {
    all(`cannot read ${rel}: ${e.message}`);
  }
  // The test preload loads two helpers by a computed path (test/dom.ts and
  // store/resetRegistry.ts), and nothing imports the preload. A change to either
  // helper is outside a module, so it selects ALL above; that is what makes leaving
  // the computed load without an edge safe. If the preload ever loads a file from
  // modules/ or lib/, a module change would need an edge through it, so
  // tests/scripts/web_select_test.sh scans every file under src/test/ and
  // resetRegistry.ts for such a load and fails on it today.
  if (!rel.startsWith('apps/web/src/test/') && DYNAMIC_EXPR_RE.test(source)) all(`a dynamic import in ${rel} is not a string literal`);
  const decls = source.match(FROM_DECL_RE)?.length ?? 0;
  let fromMatches = 0;
  for (const match of source.matchAll(IMPORT_RE)) {
    if (/\bfrom\b/.test(match[0])) fromMatches++;
    // Vite suffixes (`?raw`, `?url`) name the same file. A leading `#` is a package
    // import, which this selector does not resolve, so it fails closed below on the
    // unstripped specifier.
    const rawSpec = match[2];
    const spec = rawSpec.split(/[?#]/)[0];
    let base = null;
    if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
      base = path.posix.join(path.posix.dirname(rel), spec);
    } else {
      const alias = aliases.find((a) => spec.startsWith(a.prefix));
      if (alias) base = path.posix.join(alias.base, spec.slice(alias.prefix.length));
      else if (rawSpec.startsWith('#') || spec.startsWith('~') || spec.startsWith('/')) all(`unknown alias in '${rawSpec}' imported by ${rel}`);
      else continue; // a package import; it cannot be a changed file in this repo
    }
    const target = probe(base);
    if (!target) all(`cannot resolve '${spec}' imported by ${rel}`);
    if (!importers.has(target)) importers.set(target, []);
    importers.get(target).push(rel);
  }
  if (decls > fromMatches) all(`an import or export in ${rel} could not be parsed`);
}

// --- select: module tests, changed tests, transitive importers, disk readers ---
// Disk-reading files are found by their text, so a new one is covered with no list
// to keep. A test is a disk reader when it reads disk itself or imports a file that
// does, directly or through other files, so walk the importer graph backwards from
// every disk-reading file. Disk readers run whenever the web part runs in --changed
// mode (this selector is only asked then), because a change outside the import graph
// can break them.
const diskFiles = [];
for (const rel of allFiles) {
  if (!(rel.startsWith('apps/web/src/') && SCRIPT_RE.test(rel)) && !TEST_RE.test(rel)) continue;
  let text;
  try {
    text = readFileSync(path.join(root, rel), 'utf8');
  } catch {
    continue;
  }
  if (DISK_RE.test(text)) diskFiles.push(rel);
}
const diskTests = [];
{
  const seen = new Set(diskFiles);
  const queue = [...diskFiles];
  for (let i = 0; i < queue.length; i++) {
    if (TEST_RE.test(queue[i])) diskTests.push(queue[i]);
    for (const importer of importers.get(queue[i]) ?? []) {
      if (!seen.has(importer)) { seen.add(importer); queue.push(importer); }
    }
  }
}
const selected = new Set(changedTests);
for (const mod of modules) {
  const dir = `apps/web/src/modules/${mod}/`;
  for (const f of allFiles) if (f.startsWith(dir) && TEST_RE.test(f)) selected.add(f);
}
const importerTests = new Set();
const visited = new Set(seeds);
const queue = [...seeds];
for (let i = 0; i < queue.length; i++) {
  for (const importer of importers.get(queue[i]) ?? []) {
    if (visited.has(importer)) continue;
    visited.add(importer);
    queue.push(importer);
    if (TEST_RE.test(importer)) { selected.add(importer); importerTests.add(importer); }
  }
}
for (const f of diskTests) selected.add(f);

const why = [];
if (modules.size > 0) why.push(`module(s) ${[...modules].sort().join(', ')}`);
if (changedTests.length > 0) why.push(`${changedTests.length} changed test file(s)`);
if (importerTests.size > 0) why.push(`${importerTests.size} transitive importer test file(s)`);
if (diskTests.length > 0) why.push(`${diskTests.length} disk-reading test file(s)`);
if (why.length === 0) why.push('no web-affecting change');
console.error(`web-select: ${why.join('; ')}; ${selected.size} file(s) selected`);
for (const f of [...selected].sort()) console.log(f);
