#!/usr/bin/env bash
# Tests for scripts/lib/contract-files.sh: which contract files run alone, the failure count when a
# log is missing, and which PostgreSQL tests the contract runner finds and builds.
#
#   tests/scripts/contract_files_test.sh      exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../../scripts/lib/contract-files.sh
. "$here/../../scripts/lib/contract-files.sh"
command -v bun >/dev/null 2>&1 || { echo "contract_files_test.sh: bun is not on PATH; the fake servers below need bun (CI installs it in the Setup Bun step)"; exit 1; }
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

# The PostgreSQL test binaries come from cargo's JSON lines: the test targets, and the library test
# binary of each package directory given, never another library's, a build script or a plain build.
cat > "$work/build.json" <<'JSON'
{"reason":"compiler-artifact","manifest_path":"/r/crates/a/Cargo.toml","target":{"kind":["lib"]},"profile":{"test":false},"executable":null}
{"reason":"compiler-artifact","manifest_path":"/r/crates/a/Cargo.toml","target":{"kind":["lib"]},"profile":{"test":true},"executable":"/t/debug/deps/a-00"}
{"reason":"compiler-artifact","manifest_path":"/r/crates/a/Cargo.toml","target":{"kind":["test"]},"profile":{"test":true},"executable":"/t/debug/deps/postgres-11"}
{"reason":"compiler-artifact","manifest_path":"/r/crates/s/Cargo.toml","target":{"kind":["bin"]},"profile":{"test":false},"executable":"/t/debug/s"}
{"reason":"compiler-message","message":{"rendered":"warning"}}
{"reason":"compiler-artifact","manifest_path":"/r/crates/s/Cargo.toml","target":{"kind":["test"]},"profile":{"test":true},"executable":"/t/debug/deps/seed_pg-22"}
{"reason":"compiler-artifact","manifest_path":"/r/crates/s/Cargo.toml","target":{"kind":["lib"]},"profile":{"test":true},"executable":"/t/debug/deps/s-33"}
{"reason":"build-finished","success":true}
JSON
check "pg binaries" "$(printf '/r/crates/a\t/t/debug/deps/postgres-11\n/r/crates/s\t/t/debug/deps/seed_pg-22')" \
  "$(contract_pg_binaries "$work/build.json")"
check "pg binaries with a library" \
  "$(printf '/r/crates/a\t/t/debug/deps/postgres-11\n/r/crates/s\t/t/debug/deps/seed_pg-22\n/r/crates/s\t/t/debug/deps/s-33')" \
  "$(contract_pg_binaries "$work/build.json" /r/crates/s)"
check "runner lists binaries with the helper" 1 "$(grep -c 'contract_pg_binaries "\$pg_tmp/build.json"' "$root/scripts/contract.sh")"

check "library dependency files" /t/debug/deps/s-33.d "$(contract_pg_lib_deps "$work/build.json" /r/crates/s)"
check "no library dependency files without a directory" "" "$(contract_pg_lib_deps "$work/build.json")"

# The PostgreSQL targets come from cargo metadata: every test target whose required-features name
# pg-tests, in any package; a target that gates on the feature without declaring it is reported.
mkdir -p "$work/src"
printf '#[cfg(feature = "pg-tests")]\nmod pg_suite {}\n' > "$work/src/gated.rs"
printf '#[test]\nfn plain() {}\n' > "$work/src/plain.rs"
cat > "$work/metadata.json" <<JSON
{"packages":[
 {"name":"achilles-server","targets":[
  {"kind":["test"],"name":"postgres","required-features":["pg-tests"],"src_path":"$work/src/plain.rs"},
  {"kind":["test"],"name":"seed_dev_calendar_pg","required-features":["pg-tests"],"src_path":"$work/src/plain.rs"},
  {"kind":["test"],"name":"auth_router","src_path":"$work/src/plain.rs"},
  {"kind":["lib"],"name":"achilles_server","required-features":["pg-tests"],"src_path":"$work/src/plain.rs"}]},
 {"name":"achilles-blobs","targets":[
  {"kind":["test"],"name":"attachment_download","src_path":"$work/src/gated.rs"},
  {"kind":["test"],"name":"both","required-features":["s3","pg-tests"],"src_path":"$work/src/gated.rs"}]}
]}
JSON
check "pg targets" "$(printf 'achilles-blobs\tboth\nachilles-server\tpostgres\nachilles-server\tseed_dev_calendar_pg')" \
  "$(contract_pg_targets "$work/metadata.json")"
check "pg-gated target without required-features" "$work/src/gated.rs" "$(contract_pg_unmarked "$work/metadata.json")"
check "runner lists targets with the helper" 1 "$(grep -c 'contract_pg_targets "\$pg_tmp/metadata.json"' "$root/scripts/contract.sh")"
check "runner fails on unmarked targets" 1 "$(grep -c 'contract_pg_unmarked "\$pg_tmp/metadata.json"' "$root/scripts/contract.sh")"
# A hand list of targets in contract.sh is how seed_dev_calendar_pg was left out.
check "runner names no test target by hand" 0 "$(grep -Ec -- '--test [a-z_]+' "$root/scripts/contract.sh")"

# Library unit tests gated on pg-tests are found by their text under each package's src/, and every
# such file must be in the dependency file of a library test binary that this step runs.
ws="$work/ws"
mkdir -p "$ws/crates/s/src/sub" "$ws/crates/nolib/src" "$ws/crates/nofeature/src" "$ws/crates/plain/src"
printf '#[cfg(all(test, feature = "pg-tests"))]\nmod pg_tests;\n' > "$ws/crates/s/src/sub/gate.rs"
printf '#![cfg(feature="pg-tests")]\n' > "$ws/crates/s/src/inner.rs"
printf '#[cfg(feature = "pg-tests")]\nmod pg {}\n' > "$ws/crates/nolib/src/main.rs"
printf '#[cfg(feature = "pg-tests")]\nmod pg {}\n' > "$ws/crates/nofeature/src/lib.rs"
printf '// pg-tests are elsewhere\n' > "$ws/crates/plain/src/lib.rs"
package() { # package <name> <features json> <kind>
  printf '{"name":"%s","manifest_path":"%s/crates/%s/Cargo.toml","features":%s,"targets":[{"kind":["%s"],"name":"%s"}]}' \
    "$1" "$ws" "$1" "$2" "$3" "$1"
}
printf '{"workspace_root":"%s","packages":[%s,%s,%s,%s]}\n' "$ws" \
  "$(package s '{"pg-tests":[]}' lib)" "$(package nolib '{"pg-tests":[]}' bin)" \
  "$(package nofeature '{}' lib)" "$(package plain '{"pg-tests":[]}' lib)" > "$work/ws.json"
check "pg source files" \
  "$(printf 'nofeature\tcrates/nofeature/src/lib.rs\nnolib\tcrates/nolib/src/main.rs\ns\tcrates/s/src/inner.rs\ns\tcrates/s/src/sub/gate.rs')" \
  "$(contract_pg_src_files "$work/ws.json")"
check "packages whose library tests run" s "$(contract_pg_lib_packages "$work/ws.json")"
# rustc writes one "<file>:" line per source file it read.
printf 'out: crates/s/src/sub/gate.rs crates/s/src/inner.rs.bak\n\ncrates/s/src/sub/gate.rs:\ncrates/s/src/inner.rs.bak:\n' > "$work/s.d"
check "pg source files no library test binary holds" \
  "$(printf 'crates/nofeature/src/lib.rs\ncrates/nolib/src/main.rs\ncrates/s/src/inner.rs')" \
  "$(contract_pg_src_unrun "$work/ws.json" "$work/s.d")"
check "without a library test binary every file is unrun" 4 "$(contract_pg_src_unrun "$work/ws.json" </dev/null | wc -l | tr -d ' ')"
check "runner builds library tests" 1 "$(grep -c 'contract_pg_lib_packages "\$pg_tmp/metadata.json"' "$root/scripts/contract.sh")"
check "runner reads the library dependency files" 1 "$(grep -c 'contract_pg_lib_deps "\$pg_tmp/build.json"' "$root/scripts/contract.sh")"
check "runner fails on unrun library tests" 1 "$(grep -c 'contract_pg_src_unrun "\$pg_tmp/metadata.json"' "$root/scripts/contract.sh")"

# contract.sh must use the helpers, so a revert to an inline grep fails here.
check "runner classifies with the helper" 1 "$(grep -c 'if contract_is_solo "\$f"' "$root/scripts/contract.sh")"
check "runner counts with the helper" 1 "$(grep -c 'contract_count_fails "\$out.log"' "$root/scripts/contract.sh")"

# contract_start_server: the main contract server counts as up only once its own process proves it
# owns the port. fake_server stands in for achilles-server: it binds after a short start-up, logs
# "server started" with its port, and exits with the server's bind error when the port is taken.
fake_server() {
  exec bun -e '
    const port = Number(process.argv[1]);
    await Bun.sleep(300);
    try {
      Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("ok") });
    } catch (e) {
      console.error(`failed to bind listener: ${e}`);
      process.exit(1);
    }
    console.log(JSON.stringify({ level: "INFO", msg: "server started", host: "127.0.0.1", port }));
  ' "$1"
}
started=()
stop_started() { local p; for p in "${started[@]}"; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done; }
trap 'stop_started; rm -rf "$work"' EXIT
# The impostor prints its port only after Bun.serve has bound it, so a printed port means the port is held.
# On a loaded machine bun can take seconds to start, so wait up to 30 s. Without a port the taken-port
# checks are skipped: they would run against a free port and pass or fail by accident.
bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("impostor") }); console.log(s.port);' \
  >"$work/impostor.port" 2>&1 &
impostor=$!
started+=("$impostor")
taken=""
for _ in $(seq 300); do
  taken="$(grep -Ex '[0-9]+' "$work/impostor.port" 2>/dev/null | head -n 1)"
  [ -n "$taken" ] && break
  kill -0 "$impostor" 2>/dev/null || break
  sleep 0.1
done
if [ -z "$taken" ]; then
  echo "FAIL [taken port] impostor server did not start within 30 s; its output: $(tr '\n' ' ' <"$work/impostor.port")"
  failures=$((failures + 1))
else
  pid=""; port=""; base=""
  contract_start_server "$work/server.log" fake_server "$taken" >"$work/start.out" 2>&1; rc=$?
  [ -n "$pid" ] && started+=("$pid")
  check "taken port: start fails" 1 "$rc"
  check "taken port: says the server exited" 1 "$(grep -c "exited before it proved it owns port $taken" "$work/start.out")"
  check "taken port: shows the bind error" 1 "$(grep -c 'failed to bind listener' "$work/start.out")"
fi

pid=""; port=""; base=""
contract_start_server "$work/server.log" fake_server >"$work/start.out" 2>&1; rc=$?
[ -n "$pid" ] && started+=("$pid")
check "free port: start succeeds" 0 "$rc"
check "free port: base names the port" "http://127.0.0.1:$port" "$base"
check "free port: the server answers" ok "$(curl -fsS --max-time 2 "$base/health" 2>/dev/null)"

# A free port lost to another process between the probe and the bind is retried on a fresh port.
racy() {
  if [ ! -e "$work/raced" ]; then : >"$work/raced"; echo "failed to bind listener: address in use"; exit 1; fi
  fake_server "$1"
}
pid=""; port=""; base=""
contract_start_server "$work/server.log" racy >"$work/start.out" 2>&1; rc=$?
[ -n "$pid" ] && started+=("$pid")
check "lost race: start succeeds" 0 "$rc"
check "lost race: says it retried" 1 "$(grep -c 'trying another' "$work/start.out")"
check "runner starts the server with the helper" 1 "$(grep -c 'contract_start_server "\$log" launch_server' "$root/scripts/contract.sh")"
check "runner execs the server" 1 "$(grep -c '^  exec env -i' "$root/scripts/contract.sh")"

echo "contract files: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
