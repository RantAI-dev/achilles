# shellcheck shell=bash
# Helpers for scripts/contract.sh, kept apart so tests/scripts/contract_files_test.sh can source them.

# Names that create or drop a database in a contract test file. The helpers come from
# tests/contract/seed-fixtures.ts (freshDatabase, dropCreatedDatabases); the SQL covers a file that
# does it by hand. A new helper that creates a database must be added here by name.
contract_solo_pattern='CREATE DATABASE|DROP DATABASE|freshDatabase|dropCreatedDatabases'

# contract_is_solo <file>: true when the file must run alone, after the others.
contract_is_solo() { grep -Eq "$contract_solo_pattern" "$1"; }

# contract_count_fails <log>: the number of failed tests in a bun log; 0 when the log is missing,
# since the caller already reports a file without its log as failed.
contract_count_fails() {
  local n
  n="$(grep -c '^(fail)' "$1" 2>/dev/null)"
  echo "${n:-0}"
}

# contract_pg_binaries <file> [<package directory>...]: reads the JSON lines
# `cargo test --no-run --message-format=json` wrote to <file> and prints
# "<package directory><TAB><test executable>" for each test target built, and for the library test
# binary of each directory given. `--lib` builds one for every selected package; only those run.
contract_pg_binaries() {
  local file="$1"; shift
  jq -r 'select(.reason == "compiler-artifact" and .profile.test == true and .executable != null)
    | (.manifest_path | rtrimstr("/Cargo.toml")) as $dir
    | select((.target.kind | index("test"))
        or ((.target.kind | index("lib") or index("rlib")) and ($ARGS.positional | index($dir))))
    | "\($dir)\t\(.executable)"' "$file" --args "$@"
}

# contract_pg_lib_deps <file> <package directory>...: from the same JSON lines, the dependency file
# (beside the binary, with .d) of the library test binary of each directory given.
contract_pg_lib_deps() {
  local file="$1"; shift
  jq -r 'select(.reason == "compiler-artifact" and .profile.test == true and .executable != null)
    | (.manifest_path | rtrimstr("/Cargo.toml")) as $dir
    | select((.target.kind | index("lib") or index("rlib")) and ($ARGS.positional | index($dir)))
    | "\(.executable).d"' "$file" --args "$@"
}

# contract_free_port: a port the OS just reported free. Another process can take it before the server
# binds, so contract_start_server checks the bind instead of trusting this.
contract_free_port() {
  bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true);'
}

# contract_owns_port <log> <pid> <port>: true when process <pid> is alive, its log says it started on
# <port>, and /health on that port answers. /health alone is not proof: on a taken port another
# process answers while this server exits at the bind. The same three proofs as startServer in
# tests/contract/seed-fixtures.ts.
contract_owns_port() {
  kill -0 "$2" 2>/dev/null || return 1
  jq -Rne --argjson port "$3" 'any(inputs | fromjson? | objects; .msg == "server started" and .port == $port)' \
    "$1" >/dev/null || return 1
  curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:$3/health" 2>/dev/null && kill -0 "$2" 2>/dev/null
}

# contract_start_server <log> <launch> [port]: runs `<launch> <port>` in the background with its output
# in <log>, and returns 0 once the process owns the port, with pid, port and base set. Without [port]
# it takes a fresh free port and tries up to three times while the bind fails; an explicit port gets
# one attempt, so a taken port fails loudly. On failure it prints why and the log's tail. <launch>
# must exec the server, or pid names a subshell that a kill would not stop.
contract_start_server() {
  local log="$1" launch="$2" want="${3:-}" attempt attempts=3
  [ -n "$want" ] && attempts=1
  for attempt in $(seq "$attempts"); do
    port="${want:-$(contract_free_port)}" || { echo "contract: could not find a free port"; return 1; }
    # shellcheck disable=SC2034 # read by the caller, which sources this file
    base="http://127.0.0.1:$port"
    : >"$log"
    "$launch" "$port" >"$log" 2>&1 &
    pid=$!
    for _ in $(seq 150); do
      contract_owns_port "$log" "$pid" "$port" && return 0
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null
      echo "contract: achilles-server did not prove it owns port $port within 15 s. Its log:"; tail -n 40 "$log"; return 1
    fi
    wait "$pid" 2>/dev/null
    if grep -q 'failed to bind listener' "$log" && [ "$attempt" -lt "$attempts" ]; then
      echo "contract: port $port was taken before the server bound it; trying another"; continue
    fi
    echo "contract: achilles-server exited before it proved it owns port $port. Its log:"; tail -n 40 "$log"; return 1
  done
}

# The PostgreSQL test targets come from `cargo metadata --no-deps --format-version 1` (in <file>),
# so a new `[[test]]` with `required-features = ["pg-tests"]` runs without a second list to update.

# contract_pg_targets <file>: "<package><TAB><test target>" for every test target whose
# required-features name pg-tests, sorted.
contract_pg_targets() {
  jq -r '.packages[] | .name as $p | .targets[]
    | select(.kind == ["test"] and ((.["required-features"] // []) | index("pg-tests")))
    | "\($p)\t\(.name)"' "$1" | sort
}

# contract_pg_unmarked <file>: the source of every other test target whose root file gates code
# on the pg-tests feature. cargo builds such a target without the feature as an empty binary, and
# the list above leaves it out, so its tests would never run: it must declare required-features.
contract_pg_unmarked() {
  local src
  jq -r '.packages[].targets[]
    | select(.kind == ["test"] and (((.["required-features"] // []) | index("pg-tests")) | not))
    | .src_path' "$1" | while IFS= read -r src; do
    if grep -Eq 'feature *= *"pg-tests"' "$src"; then printf '%s\n' "$src"; fi
  done
}

# A crate can also keep PostgreSQL tests in its src/, behind the same feature. No test target names
# them, so their files are found by their text.

# contract_pg_src_files <metadata>: "<package><TAB><file>" for every Rust file under a package's src/
# that names the pg-tests feature, the file relative to the workspace root, sorted.
contract_pg_src_files() {
  local root name dir file
  root="$(jq -r .workspace_root "$1")"
  jq -r '.packages[] | "\(.name)\t\(.manifest_path | rtrimstr("/Cargo.toml"))"' "$1" \
    | while IFS=$'\t' read -r name dir; do
      grep -rlE --include='*.rs' 'feature *= *"pg-tests"' "$dir/src" 2>/dev/null \
        | while IFS= read -r file; do printf '%s\t%s\n' "$name" "${file#"$root"/}"; done
    done | LC_ALL=C sort
}

# contract_pg_lib_packages <metadata>: the packages of those files that have a library and declare
# the feature, so their library tests can be built with it.
contract_pg_lib_packages() {
  local name
  contract_pg_src_files "$1" | cut -f1 | uniq | while IFS= read -r name; do
    jq -e --arg name "$name" 'any(.packages[]; .name == $name and (.features | has("pg-tests"))
      and any(.targets[]; .kind | index("lib") or index("rlib")))' "$1" >/dev/null && printf '%s\n' "$name"
  done
}

# contract_pg_src_unrun <metadata> <dep-info file>...: the files above that no given library test
# binary compiled, so their tests run in no step: a package without a library or without the
# feature, a file only a binary target holds, or one no module includes. rustc's dependency file
# has one "<file>:" line for each file it read.
contract_pg_src_unrun() {
  local meta="$1" file; shift
  contract_pg_src_files "$meta" | cut -f2 | while IFS= read -r file; do
    # With no dependency file grep would read the list itself from stdin.
    [ $# -gt 0 ] && grep -qsxF -- "$file:" "$@" || printf '%s\n' "$file"
  done
}
