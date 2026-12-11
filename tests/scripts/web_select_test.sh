#!/usr/bin/env bash
# Tests for scripts/lib/web-select.mjs (which web tests a --changed run selects) and for the
# selected-list mode of scripts/web-test.sh, against a throwaway two-module web tree.
#
#   tests/scripts/web_select_test.sh      exit 0 when every case passes
set -uo pipefail
# A git hook exports GIT_DIR; the real-repo web-test.sh calls below must not inherit it.
# shellcheck disable=SC2046 # each name is its own argument to unset
unset $(git rev-parse --local-env-vars) GIT_PREFIX
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
selector="$root/scripts/lib/web-select.mjs"
command -v bun >/dev/null 2>&1 || { echo "web_select_test.sh: bun is not on PATH; the selector needs bun (CI installs it in the Setup Bun step)"; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}
sorted() { if [ -n "$1" ]; then printf '%s\n' "$1" | sort; fi; }

repo="$work/repo"
put() { mkdir -p "$(dirname "$repo/$1")"; printf '%s' "$2" > "$repo/$1"; } # put <repo-relative path> <content>
put apps/web/tsconfig.json '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}
'
put apps/web/package.json '{}
'
put apps/web/src/modules/alpha/a.ts 'export const a = 1;
'
put apps/web/src/modules/alpha/a2.ts "import { a } from './a';
export const a2 = a;
"
put apps/web/src/modules/alpha/index.ts "export { a } from './a';
"
put apps/web/src/modules/alpha/__tests__/a.test.ts "import { a } from '../a';
void a;
"
put apps/web/src/modules/alpha/__tests__/a2.test.ts 'export const x = 1;
'
put apps/web/src/modules/beta/b.ts "import { a2 } from '../alpha/a2';
export const b = a2;
"
put apps/web/src/modules/beta/c.ts "import { a } from '../alpha';
export const c = a;
"
put apps/web/src/modules/beta/d.ts 'export const d = 1;
'
put apps/web/src/modules/beta/__tests__/b.test.ts "import { b } from '../b';
void b;
"
put apps/web/src/modules/beta/__tests__/bDirect.test.ts "import { a } from '../../alpha/a';
void a;
"
put apps/web/src/modules/beta/__tests__/usesAlias.test.ts "import { a } from '@/modules/alpha/a';
void a;
"
put apps/web/src/modules/beta/__tests__/c.test.ts "import { c } from '../c';
void c;
"
put apps/web/src/modules/beta/__tests__/d.test.ts "import { d } from '../d';
void d;
"
put apps/web/src/modules/beta/__tests__/dynamic.test.ts "export async function load() { return import('../../alpha/a'); }
"
put apps/web/src/modules/beta/__tests__/disk.test.ts "import { readFileSync } from 'node:fs';
void readFileSync;
"
put apps/web/src/lib/helper.ts 'export const h = 1;
'
put apps/web/src/lib/__tests__/helper.test.ts "import { h } from '../helper';
void h;
"

sel() { bun "$selector" --root "$repo" 2>"$work/err"; } # changed files on stdin, selection on stdout
run_sel() { sel_rc=0; got="$(printf '%s' "$1" | sel)" || sel_rc=$?; } # run_sel <changed list>

module_alpha='apps/web/src/modules/alpha/__tests__/a.test.ts
apps/web/src/modules/alpha/__tests__/a2.test.ts
apps/web/src/modules/beta/__tests__/b.test.ts
apps/web/src/modules/beta/__tests__/bDirect.test.ts
apps/web/src/modules/beta/__tests__/c.test.ts
apps/web/src/modules/beta/__tests__/disk.test.ts
apps/web/src/modules/beta/__tests__/dynamic.test.ts
apps/web/src/modules/beta/__tests__/usesAlias.test.ts'

# One module file: that module's tests, direct importers, transitive importers (through a2.ts,
# through index.ts, through a dynamic import, through the @/ alias), and the disk-reading test
# -- and nothing else: not the unrelated beta test, not the lib test.
run_sel 'apps/web/src/modules/alpha/a.ts
'
check "module change selects module, importers and disk readers only" "$(sorted "$module_alpha")" "$(sorted "$got")"
check "module change: selector exits 0" 0 "$sel_rc"
check "module change: reason names the module" 1 "$(grep -c 'module(s) alpha' "$work/err")"
check "module change: reason names the disk-reading test" 1 "$(grep -c '1 disk-reading' "$work/err")"

run_sel 'apps/web/src/modules/alpha/a.ts
crates/x/src/lib.rs
README.md
'
check "a non-web change beside a module change changes nothing" "$(sorted "$module_alpha")" "$(sorted "$got")"

run_sel 'apps/web/src/lib/helper.ts
'
check "a lib change selects everything" ALL "$got"

run_sel 'apps/web/package.json
'
check "a package.json change selects everything" ALL "$got"

run_sel '.github/workflows/ci.yml
'
check "a .github change selects everything" ALL "$got"

run_sel '.agents/ratchet.tsv
'
check "an .agents change selects everything" ALL "$got"

run_sel 'apps/web/src/modules/beta/__tests__/d.test.ts
'
check "a changed test file inside a module selects that module's tests" "$(sorted 'apps/web/src/modules/beta/__tests__/b.test.ts
apps/web/src/modules/beta/__tests__/bDirect.test.ts
apps/web/src/modules/beta/__tests__/c.test.ts
apps/web/src/modules/beta/__tests__/d.test.ts
apps/web/src/modules/beta/__tests__/disk.test.ts
apps/web/src/modules/beta/__tests__/dynamic.test.ts
apps/web/src/modules/beta/__tests__/usesAlias.test.ts')" "$(sorted "$got")"

run_sel 'apps/web/src/lib/__tests__/helper.test.ts
'
check "a changed lib test file selects itself and the disk readers, not everything" "$(sorted 'apps/web/src/lib/__tests__/helper.test.ts
apps/web/src/modules/beta/__tests__/disk.test.ts')" "$(sorted "$got")"

rm "$repo/apps/web/src/lib/__tests__/helper.test.ts"
run_sel 'apps/web/src/lib/__tests__/helper.test.ts
'
check "a deleted lib test file still selects the disk readers" 'apps/web/src/modules/beta/__tests__/disk.test.ts' "$got"

run_sel ''
check "an empty change selects nothing" "" "$got"
check "an empty change: selector exits 0" 0 "$sel_rc"
check "an empty change: reason says so" 1 "$(grep -c 'no web tests selected' "$work/err")"

run_sel 'README.md
crates/x/src/lib.rs
'
check "a change that cannot affect web tests selects nothing" "" "$got"

# A tsconfig that does not parse fails closed to every file.
printf '{oops' > "$repo/apps/web/tsconfig.json"
run_sel 'apps/web/src/modules/alpha/a.ts
'
check "a malformed tsconfig selects everything" ALL "$got"
check "a malformed tsconfig: reason names the tsconfig" 1 "$(grep -c 'tsconfig' "$work/err")"
printf '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n' > "$repo/apps/web/tsconfig.json"

# An alias this selector does not know also fails closed.
put apps/web/src/modules/alpha/bad.ts "import { a } from '#internal/a';
export const bad = a;
"
put apps/web/src/modules/beta/__tests__/bad.test.ts "import { bad } from '../../alpha/bad';
void bad;
"
# The unknown alias in alpha/bad.ts alone must already select everything.
run_sel 'apps/web/src/modules/alpha/bad.ts
'
check "an unknown alias selects everything" ALL "$got"
check "an unknown alias: reason says so" 1 "$(grep -c 'unknown alias' "$work/err")"
rm -f "$repo/apps/web/src/modules/alpha/bad.ts" "$repo/apps/web/src/modules/beta/__tests__/bad.test.ts"

# A dynamic import that is not a string literal cannot be resolved, so it fails closed too.
put apps/web/src/modules/alpha/dyn.ts 'export const load = (p: string) => import(p);
'
run_sel 'apps/web/src/modules/alpha/dyn.ts
'
check "a computed dynamic import selects everything" ALL "$got"

# The selector exempts apps/web/src/test/ from its computed-dynamic-import check (see
# web-select.mjs): safe only while the preload loads nothing from a module or lib.
check "preload loads nothing from modules or lib" 0 "$(grep -cE 'modules/|lib/' "$root/apps/web/src/test/preload.mjs")"
check "test dom helper loads nothing from modules or lib" 0 "$(grep -cE 'modules/|lib/' "$root/apps/web/src/test/dom.ts")"

# The gate wiring: check.sh calls the selector, keeps CI on the full suite, and runs this test.
check "check.sh calls the selector" 1 "$(grep -c 'bun scripts/lib/web-select.mjs' "$root/scripts/check.sh")"
check "check.sh keeps CI on every file" 1 "$(sed -n '/^web_late()/,/^}/p' "$root/scripts/check.sh" | grep -c 'CI:-}.*= true')"
check "check.sh runs this test beside the other script tests" 1 "$(grep -c 'web_select_test.sh' "$root/scripts/check.sh")"

# web-test.sh with an explicit empty selection, and with a name that is not on disk.
out="$(cd "$root" && bash scripts/web-test.sh --none 2>&1)"; rc=$?
check "web-test --none passes" 0 "$rc"
check "web-test --none summary" 1 "$(grep -c '^web-test: 0 files found, 0 run' <<<"$out")"
out="$(cd "$root" && bash scripts/web-test.sh apps/web/src/nope.test.ts 2>&1)"; rc=$?
check "web-test with a missing selected file fails" 1 "$rc"
check "web-test with a missing selected file says so" 1 "$(grep -c 'selected test file not found' <<<"$out")"

if [ "$failures" -gt 0 ]; then echo "web_select_test: $failures failed, $passed passed"; exit 1; fi
echo "web_select_test: $passed passed"
