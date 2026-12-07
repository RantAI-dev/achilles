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
# The real contract files: the two that seed databases run alone, an ordinary one stays in the pool.
root="$here/../.."
check "seed-dev file" solo "$(contract_is_solo "$root/tests/contract/seed-dev.contract.test.ts" && echo solo || echo pool)"
check "chat-seed file" solo "$(contract_is_solo "$root/tests/contract/chat-seed.contract.test.ts" && echo solo || echo pool)"
[ -f "$root/tests/contract/auth.contract.test.ts" ] || { echo "FAIL [auth file] missing"; failures=$((failures + 1)); }
check "auth file" pool "$(contract_is_solo "$root/tests/contract/auth.contract.test.ts" && echo solo || echo pool)"

# The PostgreSQL test binaries come from cargo's JSON lines: test targets only, with their package
# directory, and never a build script or a library.
cat > "$work/build.json" <<'JSON'
{"reason":"compiler-artifact","manifest_path":"/r/crates/a/Cargo.toml","profile":{"test":false},"executable":null}
{"reason":"compiler-artifact","manifest_path":"/r/crates/a/Cargo.toml","profile":{"test":true},"executable":"/t/debug/deps/postgres-11"}
{"reason":"compiler-artifact","manifest_path":"/r/crates/s/Cargo.toml","profile":{"test":false},"executable":"/t/debug/s"}
{"reason":"compiler-message","message":{"rendered":"warning"}}
{"reason":"compiler-artifact","manifest_path":"/r/crates/s/Cargo.toml","profile":{"test":true},"executable":"/t/debug/deps/seed_pg-22"}
{"reason":"build-finished","success":true}
JSON
check "pg binaries" "$(printf '/r/crates/a\t/t/debug/deps/postgres-11\n/r/crates/s\t/t/debug/deps/seed_pg-22')" \
  "$(contract_pg_binaries "$work/build.json")"
check "runner lists binaries with the helper" 1 "$(grep -c 'contract_pg_binaries "\$pg_tmp/build.json"' "$root/scripts/contract.sh")"

# contract.sh must use the helpers, so a revert to an inline grep fails here.
check "runner classifies with the helper" 1 "$(grep -c 'if contract_is_solo "\$f"' "$root/scripts/contract.sh")"
check "runner counts with the helper" 1 "$(grep -c 'contract_count_fails "\$out.log"' "$root/scripts/contract.sh")"

echo "contract files: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
