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
put apps/web/src/modules/alpha/apos.ts "import {
  a,
  // the value isn't a string
} from './a';
export const apos = a;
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
put apps/web/src/modules/beta/__tests__/apos.test.ts "import { apos } from '../../alpha/apos';
void apos;
"
put apps/web/src/modules/beta/diskHelper.ts "import { readFileSync } from 'node:fs';
export function readIt(): string { return readFileSync('fixture.txt', 'utf8'); }
"
put apps/web/src/modules/beta/__tests__/helperUser.test.ts "import { readIt } from '../diskHelper';
void readIt;
"
put apps/web/src/modules/beta/__tests__/disk2.test.ts "import { readFile } from 'node:fs/promises';
void readFile;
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
apps/web/src/modules/beta/__tests__/apos.test.ts
apps/web/src/modules/beta/__tests__/b.test.ts
apps/web/src/modules/beta/__tests__/bDirect.test.ts
apps/web/src/modules/beta/__tests__/c.test.ts
apps/web/src/modules/beta/__tests__/disk.test.ts
apps/web/src/modules/beta/__tests__/disk2.test.ts
apps/web/src/modules/beta/__tests__/dynamic.test.ts
apps/web/src/modules/beta/__tests__/helperUser.test.ts
apps/web/src/modules/beta/__tests__/usesAlias.test.ts'

# One module file: that module's tests, direct importers, transitive importers (through a2.ts,
# through index.ts, through a dynamic import, through the @/ alias), and the disk-reading
# tests (one direct, one through node:fs/promises, one only through its disk-reading helper)
# -- and nothing else: not the unrelated beta test, not the lib test.
run_sel 'apps/web/src/modules/alpha/a.ts
'
check "module change selects module, importers and disk readers only" "$(sorted "$module_alpha")" "$(sorted "$got")"
check "module change: selector exits 0" 0 "$sel_rc"
check "module change: reason names the module" 1 "$(grep -c 'module(s) alpha' "$work/err")"
check "module change: reason names the disk-reading tests" 1 "$(grep -c '3 disk-reading' "$work/err")"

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
check "a changed test file inside a module selects that module's tests" "$(sorted 'apps/web/src/modules/beta/__tests__/apos.test.ts
apps/web/src/modules/beta/__tests__/b.test.ts
apps/web/src/modules/beta/__tests__/bDirect.test.ts
apps/web/src/modules/beta/__tests__/c.test.ts
apps/web/src/modules/beta/__tests__/d.test.ts
apps/web/src/modules/beta/__tests__/disk.test.ts
apps/web/src/modules/beta/__tests__/disk2.test.ts
apps/web/src/modules/beta/__tests__/dynamic.test.ts
apps/web/src/modules/beta/__tests__/helperUser.test.ts
apps/web/src/modules/beta/__tests__/usesAlias.test.ts')" "$(sorted "$got")"

run_sel 'apps/web/src/lib/__tests__/helper.test.ts
'
check "a changed lib test file selects itself and the disk readers, not everything" "$(sorted 'apps/web/src/lib/__tests__/helper.test.ts
apps/web/src/modules/beta/__tests__/disk.test.ts
apps/web/src/modules/beta/__tests__/disk2.test.ts
apps/web/src/modules/beta/__tests__/helperUser.test.ts')" "$(sorted "$got")"

rm "$repo/apps/web/src/lib/__tests__/helper.test.ts"
run_sel 'apps/web/src/lib/__tests__/helper.test.ts
'
check "a deleted lib test file still selects the disk readers" "$(sorted 'apps/web/src/modules/beta/__tests__/disk.test.ts
apps/web/src/modules/beta/__tests__/disk2.test.ts
apps/web/src/modules/beta/__tests__/helperUser.test.ts')" "$(sorted "$got")"

run_sel ''
check "an empty change selects nothing" "" "$got"
check "an empty change: selector exits 0" 0 "$sel_rc"
check "an empty change: reason says so" 1 "$(grep -c 'no web tests selected' "$work/err")"

run_sel 'README.md
crates/x/src/lib.rs
'
check "a non-web change still selects the disk-reading tests" "$(sorted 'apps/web/src/modules/beta/__tests__/disk.test.ts
apps/web/src/modules/beta/__tests__/disk2.test.ts
apps/web/src/modules/beta/__tests__/helperUser.test.ts')" "$(sorted "$got")"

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

# A clause the matcher cannot parse (a string-literal import name) fails closed: more
# declarations than matches, so everything runs.
put apps/web/src/modules/alpha/str.ts 'import { "a-b" as ab } from "./a";
export const str = ab;
'
run_sel 'apps/web/src/modules/alpha/str.ts
'
check "an unparsable import clause selects everything" ALL "$got"
check "an unparsable import clause: reason says so" 1 "$(grep -c 'could not be parsed' "$work/err")"
rm -f "$repo/apps/web/src/modules/alpha/str.ts"

# A dynamic import that is not a string literal cannot be resolved, so it fails closed too.
put apps/web/src/modules/alpha/dyn.ts 'export const load = (p: string) => import(p);
'
run_sel 'apps/web/src/modules/alpha/dyn.ts
'
check "a computed dynamic import selects everything" ALL "$got"

# The selector exempts apps/web/src/test/ from its computed-dynamic-import check (see
# web-select.mjs): safe only while nothing under src/test/, and nothing the preload loads
# by computed path (test/dom.ts and store/resetRegistry.ts), comes from a module or lib.
# A new computed load with a modules/ or lib/ literal in preload.mjs trips the scan too.
for f in $(find "$root/apps/web/src/test" -type f | sort); do
  check "src/test file ${f#$root/} loads nothing from modules or lib" 0 "$(grep -cE 'modules/|lib/' "$f")"
done
check "preload-loaded resetRegistry loads nothing from modules or lib" 0 "$(grep -cE 'modules/|lib/' "$root/apps/web/src/store/resetRegistry.ts")"

# --- scripts/web-test.sh list mode, against the real script in the fixture ---
# dyn.ts above would make every selector answer ALL; the runs below need the graph clean.
rm -f "$repo/apps/web/src/modules/alpha/dyn.ts"
put apps/web/src/tiny/good.test.ts "import { expect, test } from 'bun:test';
test('good', () => { expect(1).toBe(1); });
"
put apps/web/src/tiny/bad.test.ts "import { expect, test } from 'bun:test';
test('bad', () => { expect(1).toBe(2); });
"
mkdir -p "$repo/scripts"
cp "$root/scripts/web-test.sh" "$repo/scripts/web-test.sh"
git -C "$repo" init -q
out="$(cd "$repo" && bash scripts/web-test.sh src/tiny/good.test.ts 2>&1)"; rc=$?
check "web-test list mode runs only the listed file and passes" 0 "$rc"
check "web-test list mode summary counts the selection" 1 "$(grep -c '^web-test: 1 files found, 1 run,' <<<"$out")"
out="$(cd "$repo" && bash scripts/web-test.sh apps/web/src/tiny/good.test.ts 2>&1)"; rc=$?
check "web-test list mode accepts repo-relative paths" 0 "$rc"
out="$(cd "$repo" && bash scripts/web-test.sh src/tiny/bad.test.ts 2>&1)"; rc=$?
check "web-test list mode runs a listed failing file" 1 "$rc"
check "web-test list mode failing summary counts the selection" 1 "$(grep -c '^web-test: 1 files found, 1 run,' <<<"$out")"

# Round-robin grouping: with groups of 2 over four files sized largest first, the largest file
# shares its group with the third largest. Consecutive groups of 2 would put the second largest
# there instead.
make_sized() { # make_sized <name> <pad lines> <fail 0/1>
  local f="$repo/apps/web/src/tiny/$1" i
  {
    echo "import { expect, test } from 'bun:test';"
    for i in $(seq 1 "$2"); do echo '// padding padding padding padding'; done
    if [ "$3" = 1 ]; then echo "test('sized', () => { expect(1).toBe(2); });"; else echo "test('sized', () => { expect(1).toBe(1); });"; fi
  } >"$f"
}
make_sized a-largest.test.ts 400 1
make_sized b-second.test.ts 300 0
make_sized c-third.test.ts 200 0
make_sized d-fourth.test.ts 100 0
out="$(cd "$repo" && WEB_TEST_GROUP=2 WEB_TEST_JOBS=1 bash scripts/web-test.sh src/tiny/d-fourth.test.ts src/tiny/c-third.test.ts src/tiny/b-second.test.ts src/tiny/a-largest.test.ts 2>&1)"; rc=$?
check "grouping: the largest file's failure fails the run" 1 "$rc"
group_list="$(awk '/a group of files failed/{f=1; next} /^\(fail\)/{f=0} f' <<<"$out")"
check "grouping: failing group contains the largest file" 1 "$(grep -c 'a-largest' <<<"$group_list")"
check "grouping: failing group contains the third largest file" 1 "$(grep -c 'c-third' <<<"$group_list")"
check "grouping: failing group excludes the second largest file" 0 "$(grep -c 'b-second' <<<"$group_list")"

# --- web_late in check.sh, exercised with a stub web-test.sh recording its arguments ---
mkdir -p "$repo/scripts/lib"
cp "$selector" "$repo/scripts/lib/web-select.mjs"
cat > "$repo/scripts/web-test.sh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$work/webtest-args.txt"
printf 'jobs=%s\ngroup=%s\n' "\${WEB_TEST_JOBS:-}" "\${WEB_TEST_GROUP:-}" > "$work/webtest-env.txt"
echo "stub web-test ran"
EOF
chmod +x "$repo/scripts/web-test.sh"
sed -n '/^web_late()/,/^}/p' "$root/scripts/check.sh" > "$work/web_late.sh"
run_late() { # run_late <mode> <CI> <CHECK_WEB_ALL> <changed files>
  rm -f "$work/webtest-args.txt" "$work/webtest-env.txt"
  (cd "$repo" && WEB_TEST_JOBS= WEB_TEST_GROUP= mode="$1" CI="$2" CHECK_WEB_ALL="$3" files="$4" bash -c '. "$1"; web_late' _ "$work/web_late.sh") >"$work/late.out" 2>"$work/late.err"
}
args_count() { if [ -f "$work/webtest-args.txt" ]; then grep -c . "$work/webtest-args.txt"; else echo missing; fi; }
late_env() { if [ -f "$work/webtest-env.txt" ]; then sed -n "s/^$1=//p" "$work/webtest-env.txt"; else echo missing; fi; } # late_env <jobs|group>

run_late changed '' '' 'apps/web/src/modules/alpha/a.ts
'
check "web_late changed mode passes the selection to web-test.sh" 11 "$(args_count)"
check "web_late changed mode prints the choice" 1 "$(grep -c 'running 11 selected web test file(s):' "$work/late.out")"
check "web_late changed mode passes an importer from another module" 1 "$(grep -c 'apps/web/src/modules/beta/__tests__/usesAlias.test.ts' "$work/webtest-args.txt")"
check "web_late changed selection uses 5 jobs" 5 "$(late_env jobs)"
check "web_late changed selection uses groups of 4" 4 "$(late_env group)"

run_late changed true '' 'apps/web/src/modules/alpha/a.ts
'
check "web_late in CI runs every file (no arguments)" 0 "$(args_count)"
check "web_late in CI leaves jobs unset" "" "$(late_env jobs)"
check "web_late in CI leaves group size unset" "" "$(late_env group)"

run_late changed '' 1 'apps/web/src/modules/alpha/a.ts
'
check "web_late with CHECK_WEB_ALL=1 runs every file" 0 "$(args_count)"
check "web_late with CHECK_WEB_ALL=1 leaves jobs unset" "" "$(late_env jobs)"
check "web_late with CHECK_WEB_ALL=1 leaves group size unset" "" "$(late_env group)"

run_late full '' '' 'apps/web/src/modules/alpha/a.ts
'
check "web_late in full mode runs every file" 0 "$(args_count)"

run_late changed '' '' 'apps/web/src/lib/helper.ts
'
check "web_late with an ALL selection runs every file" 0 "$(args_count)"
check "web_late with an ALL selection shows the selector reason" 1 "$(grep -c 'all web tests' "$work/late.err")"

printf 'process.exit(3);\n' > "$repo/scripts/lib/web-select.mjs"
run_late changed '' '' 'apps/web/src/modules/alpha/a.ts
'
check "web_late when the selector fails runs every file" 0 "$(args_count)"
check "web_late when the selector fails says so" 1 "$(grep -c 'selector failed' "$work/late.out")"
cp "$selector" "$repo/scripts/lib/web-select.mjs"

run_late changed '' '' ''
check "web_late with an empty selection runs no tests" missing "$(args_count)"
check "web_late with an empty selection says so" 1 "$(grep -c 'no web test file is affected' "$work/late.out")"

# The real tree: the two parity reads outside apps/web select their disk-reading tests. Each run
# builds the import graph over the whole apps/web/src tree (about 5 s), so they run side by side.
(cd "$root" && printf 'crates/achilles-server/src/body_limit.rs\n' | bun "$selector" >"$work/real-body.out" 2>/dev/null) &
(cd "$root" && printf 'crates/achilles-contacts/data/time-zones.txt\n' | bun "$selector" >"$work/real-tz.out" 2>/dev/null) &
wait
got_real="$(cat "$work/real-body.out")"
check "body_limit.rs selects bodyLimitParity in the real tree" 1 "$(grep -c 'bodyLimitParity.test.ts' <<<"$got_real")"
got_real="$(cat "$work/real-tz.out")"
check "time-zones.txt selects timeZones in the real tree" 1 "$(grep -c 'modules/admin/__tests__/timeZones.test.ts' <<<"$got_real")"

# The gate wiring: check.sh calls the selector, keeps CI on the full suite, and runs this test.
check "check.sh calls the selector" 1 "$(grep -c 'bun scripts/lib/web-select.mjs' "$root/scripts/check.sh")"
# shellcheck disable=SC2016 # the single-quoted pattern is literal text to grep for
check "check.sh keeps CI on every file" 1 "$(sed -n '/^web_late()/,/^}/p' "$root/scripts/check.sh" | grep -cF '${CI:-}" = true')"
check "check.sh runs this test beside the other script tests" 1 "$(grep -c 'web_select_test.sh' "$root/scripts/check.sh")"

# web-test.sh with an explicit empty selection, and with a name that is not on disk.
out="$(cd "$root" && bash scripts/web-test.sh --none 2>&1)"; rc=$?
check "web-test --none passes" 0 "$rc"
check "web-test --none summary" 1 "$(grep -c '^web-test: 0 files found, 0 run' <<<"$out")"
out="$(cd "$root" && WEB_TEST_GROUP=0 bash scripts/web-test.sh --none 2>&1)"; rc=$?
check "web-test with WEB_TEST_GROUP=0 fails" 2 "$rc"
check "web-test with WEB_TEST_GROUP=0 says so" 1 "$(grep -cF "web-test: WEB_TEST_GROUP must be a positive integer, got '0'" <<<"$out")"
out="$(cd "$root" && WEB_TEST_GROUP=x bash scripts/web-test.sh --none 2>&1)"; rc=$?
check "web-test with WEB_TEST_GROUP=x fails" 2 "$rc"
check "web-test with WEB_TEST_GROUP=x says so" 1 "$(grep -cF "web-test: WEB_TEST_GROUP must be a positive integer, got 'x'" <<<"$out")"
out="$(cd "$root" && bash scripts/web-test.sh apps/web/src/nope.test.ts 2>&1)"; rc=$?
check "web-test with a missing selected file fails" 1 "$rc"
check "web-test with a missing selected file says so" 1 "$(grep -c 'selected test file not found' <<<"$out")"

if [ "$failures" -gt 0 ]; then echo "web_select_test: $failures failed, $passed passed"; exit 1; fi
echo "web_select_test: $passed passed"
