#!/usr/bin/env bash
# Tests for scripts/lib/contract-files.sh: which contract files run alone, and the failure count
# when a log is missing.
#
#   tests/scripts/contract_files_test.sh      exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../../scripts/lib/contract-files.sh
. "$here/../../scripts/lib/contract-files.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}
solo() { printf '%s\n' "$1" > "$work/t.test.ts"; if contract_is_solo "$work/t.test.ts"; then echo solo; else echo pool; fi; }

check "freshDatabase helper" solo "$(solo 'const url = await freshDatabase();')"
check "dropCreatedDatabases helper" solo "$(solo 'afterAll(dropCreatedDatabases, SLOW);')"
check "CREATE DATABASE by hand" solo "$(solo 'await admin.unsafe("CREATE DATABASE x");')"
check "DROP DATABASE by hand" solo "$(solo 'await admin.unsafe("DROP DATABASE x");')"
check "ordinary file" pool "$(solo 'test("lists conversations", async () => {});')"

check "missing log counts 0" 0 "$(contract_count_fails "$work/missing.log" 2>&1)"
printf '(pass) a\n(fail) b\n(fail) c\n' > "$work/run.log"
check "two failures" 2 "$(contract_count_fails "$work/run.log")"
printf '(pass) a\n' > "$work/ok.log"
check "no failures" 0 "$(contract_count_fails "$work/ok.log")"
fails=0; fails=$((fails + $(contract_count_fails "$work/missing.log")))
check "arithmetic on a missing log" 0 "$fails"

echo "contract files: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
