#!/usr/bin/env bash
# The contract part of scripts/check.sh: builds achilles-server, applies migrations to the test
# database with `achilles-server migrate`, starts the server against it, and runs tests/contract/
# against it. tests/contract/harness.ts also runs a module's tests against the demo transport when
# the module is in apps/web/src/api/migratedModules.ts.
#
#   scripts/contract.sh                 both phases (normally through: scripts/check.sh --part contract)
#   scripts/contract.sh --phase rust    only the Rust PostgreSQL tests below
#   scripts/contract.sh --phase suite   only the server and tests/contract/
#
# scripts/check.sh runs the rust phase beside its other parts and the suite phase alone afterwards.
#
# It also runs the Rust PostgreSQL tests: every test target whose required-features name
# `pg-tests`, read from `cargo metadata`, and the library unit tests of every crate whose src/ gates
# code on that feature, each built with its crate's `pg-tests` feature, plus clippy over those
# crates. Those need only TEST_DATABASE_URL. The test binaries run CONTRACT_PG_JOBS at a time
# (default 2).
#
# Needs TEST_DATABASE_URL and the TEST_S3_* variables. Without them it prints
# "check: contract skipped" and passes, except under CI=true, where it fails: CI must run it.
# With TEST_DATABASE_URL set but a TEST_S3_* variable missing, it says before the PostgreSQL tests
# that the room photo test in seed_dev_chat_pg skips itself: libtest hides the skip line it prints.
#
# The suite's files run in CONTRACT_JOBS parallel bun processes (default: half the CPUs, at most
# 4) against the one server. One server, because the WebSocket gateway is in-process: a socket
# must reach the server whose dispatcher publishes to it. Every test makes its own org, users and
# client IP, so files share no rows. Files that create a database run after the pool, side by
# side (see below).
# CONTRACT_JOBS=1 runs the files one at a time.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
# shellcheck source=scripts/lib/contract-files.sh
. scripts/lib/contract-files.sh

phase=all
case "${1:-}" in
  "") ;;
  --phase) phase="${2:-}" ;;
  *) echo "usage: scripts/contract.sh [--phase rust|suite]" >&2; exit 2 ;;
esac
case "$phase" in all|rust|suite) ;; *) echo "contract: --phase must be rust or suite" >&2; exit 2 ;; esac

required=(TEST_DATABASE_URL TEST_S3_ENDPOINT TEST_S3_BUCKET TEST_S3_ACCESS_KEY_ID TEST_S3_SECRET_ACCESS_KEY)
missing=()
for name in "${required[@]}"; do [ -n "${!name:-}" ] || missing+=("$name"); done
if [ "${#missing[@]}" -gt 0 ] && [ "${CI:-}" = true ]; then
  echo "contract: CI=true and these variables are unset: ${missing[*]}. CI must run the contract suite."
  exit 1
fi

pg_ran=0
if [ -n "${TEST_DATABASE_URL:-}" ] && [ "$phase" != suite ]; then
  # libtest hides the eprintln! of a passing test, so a skip inside the room photo test would
  # leave this gate green with no trace of it. Name the skip here instead.
  # TEST_DATABASE_URL is set here, so `missing` holds only TEST_S3_* names.
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "contract: without $(IFS=,; echo "${missing[*]}" | sed 's/,/, /g') the room photo test in seed_dev_chat_pg skips itself"
  fi
  command -v jq >/dev/null || { echo "contract: jq is needed to list the PostgreSQL test targets"; exit 1; }
  pg_tmp="$(mktemp -d)"
  trap 'rm -rf "$pg_tmp"' EXIT
  # The targets come from Cargo.toml through cargo, never from a list here: a hand list left
  # seed_dev_calendar_pg out, so it never ran.
  cargo metadata --quiet --no-deps --locked --format-version 1 >"$pg_tmp/metadata.json" \
    || { echo "contract: cargo metadata failed"; exit 1; }
  mapfile -t pg_unmarked < <(contract_pg_unmarked "$pg_tmp/metadata.json")
  if [ "${#pg_unmarked[@]}" -gt 0 ]; then
    echo "contract: these test targets gate code on the pg-tests feature but do not declare it, so"
    echo "contract: no gate step runs them. Give each a [[test]] with required-features = [\"pg-tests\"]:"
    printf '  %s\n' "${pg_unmarked[@]}"
    exit 1
  fi
  mapfile -t pg_targets < <(contract_pg_targets "$pg_tmp/metadata.json")
  [ "${#pg_targets[@]}" -gt 0 ] || { echo "contract: cargo metadata lists no pg-tests test targets"; exit 1; }
  # Crates with PostgreSQL tests in src/. Their whole library test binary runs: no name filter
  # could tell the gated tests from the others without missing one.
  mapfile -t pg_libs < <(contract_pg_lib_packages "$pg_tmp/metadata.json")
  pg_lib_flag=(); [ "${#pg_libs[@]}" -eq 0 ] || pg_lib_flag=(--lib)
  pg_lib_dirs=()
  for crate in ${pg_libs[@]+"${pg_libs[@]}"}; do
    pg_lib_dirs+=("$(jq -r --arg name "$crate" \
      '.packages[] | select(.name == $name) | .manifest_path | rtrimstr("/Cargo.toml")' "$pg_tmp/metadata.json")")
  done
  pg_args=(); pg_features=(); pg_tests=()
  while IFS= read -r crate; do pg_args+=(-p "$crate"); pg_features+=("$crate/pg-tests"); done \
    < <({ printf '%s\n' "${pg_targets[@]}" | cut -f1; printf '%s\n' ${pg_libs[@]+"${pg_libs[@]}"}; } | grep . | sort -u)
  while IFS= read -r name; do pg_tests+=(--test "$name"); done \
    < <(printf '%s\n' "${pg_targets[@]}" | cut -f2 | sort -u)
  features="$(IFS=,; echo "${pg_features[*]}")"
  # Compiling runs under nice, the tests at normal priority (see rust_full in scripts/check.sh).
  nice -n 10 cargo clippy --quiet --locked "${pg_args[@]}" --features "$features" --all-targets -- -D warnings \
    || { echo "contract: clippy failed on the PostgreSQL tests"; exit 1; }
  # One build of every PostgreSQL target with one feature set, so no dependency is compiled twice.
  # --lib also builds a harness for each other selected package: a second build with only pg_libs
  # would resolve other features (no tokio test-util) and recompile most of the workspace.
  # Each test makes its own database, so the binaries run side by side, CONTRACT_PG_JOBS at a time.
  nice -n 10 cargo test --quiet --locked "${pg_args[@]}" --features "$features" --no-run --message-format=json \
    ${pg_lib_flag[@]+"${pg_lib_flag[@]}"} "${pg_tests[@]}" >"$pg_tmp/build.json" || {
      jq -r 'select(.reason == "compiler-message") | .message.rendered' "$pg_tmp/build.json" | tail -n 40
      echo "contract: the Rust PostgreSQL tests did not build"; exit 1
    }
  contract_pg_binaries "$pg_tmp/build.json" ${pg_lib_dirs[@]+"${pg_lib_dirs[@]}"} >"$pg_tmp/bins.tsv" \
    || { echo "contract: could not read cargo's list of test binaries"; exit 1; }
  mapfile -t pg_bins <"$pg_tmp/bins.tsv"
  # One binary per target and per library. More means a target name also matched a target without
  # pg-tests in another of these crates; fewer means cargo skipped one.
  pg_want=$((${#pg_targets[@]} + ${#pg_libs[@]}))
  [ "${#pg_bins[@]}" -eq "$pg_want" ] \
    || { echo "contract: cargo built ${#pg_bins[@]} PostgreSQL test binaries, expected $pg_want"; exit 1; }
  # Every file under a src/ that gates on pg-tests must be compiled into a library binary run here.
  mapfile -t pg_lib_deps < <(contract_pg_lib_deps "$pg_tmp/build.json" ${pg_lib_dirs[@]+"${pg_lib_dirs[@]}"})
  mapfile -t pg_unrun < <(contract_pg_src_unrun "$pg_tmp/metadata.json" ${pg_lib_deps[@]+"${pg_lib_deps[@]}"})
  if [ "${#pg_unrun[@]}" -gt 0 ]; then
    echo "contract: these files gate code on the pg-tests feature, but no library test binary of this step"
    echo "contract: compiles them, so their tests run nowhere. Move the tests into the library of a crate"
    echo "contract: that declares the feature, or into a [[test]] with required-features = [\"pg-tests\"]:"
    printf '  %s\n' "${pg_unrun[@]}"
    exit 1
  fi
  # Two at a time: only the web checks before the unit tests (sync-docs, schema, typecheck) run
  # beside this phase, and more at once pushed a 1 s notification latency test over its budget at
  # load average 31.
  pg_jobs="${CONTRACT_PG_JOBS:-2}"
  [[ "$pg_jobs" =~ ^[1-9][0-9]*$ ]] || { echo "contract: CONTRACT_PG_JOBS must be a positive integer, got '$pg_jobs'"; exit 2; }
  # cargo test runs a test binary from its package directory; so does this. The slot name keeps the
  # binary's hash, so two targets with one name (every crate's `postgres`) never share a log.
  run_pg_bin() {
    local dir="${1%%$'\t'*}" exe="${1#*$'\t'}" out start=$SECONDS
    out="$pg_tmp/$(basename "$dir")-$(basename "$exe")"
    (cd "$dir" && CARGO_MANIFEST_DIR="$dir" "$exe" --quiet --test-threads="$pg_threads") >"$out.log" 2>&1
    echo $? >"$out.rc"
    echo "$((SECONDS - start))" >"$out.secs"
  }
  # Each test holds up to 5 connections, so 8 threads per binary keep even 2 binaries well under
  # PostgreSQL's default 100 (4 binaries of 8 threads peaked at 69). More CPUs would mean more
  # threads, so cap them at 8.
  pg_threads="$(nproc 2>/dev/null || echo 4)"
  [ "$pg_threads" -gt 8 ] && pg_threads=8
  export -f run_pg_bin
  export pg_tmp pg_threads
  # Largest binary first: it holds the most tests, so it should not start last.
  for bin in "${pg_bins[@]}"; do printf '%s\t%s\n' "$(wc -c <"${bin#*$'\t'}")" "$bin"; done | sort -rn | cut -f2- \
    | tr '\n' '\0' | xargs -0 -r -n 1 -P "$pg_jobs" bash -c 'run_pg_bin "$1"' _
  pg_failed=0
  for bin in "${pg_bins[@]}"; do
    dir="${bin%%$'\t'*}"; exe="${bin#*$'\t'}"; out="$pg_tmp/$(basename "$dir")-$(basename "$exe")"
    rc="$(cat "$out.rc" 2>/dev/null || echo missing)"
    # A binary that exits 0 without running a test did not test anything.
    if [ "$rc" != 0 ] || ! grep -Eq '^test result: ok\. [1-9][0-9]* passed; 0 failed' "$out.log"; then
      pg_failed=1
      echo "contract: $(basename "$dir") $(basename "$exe") failed (exit $rc). Its last lines:"
      tail -n 40 "$out.log" 2>/dev/null
    fi
  done
  pg_slowest="$(for bin in "${pg_bins[@]}"; do
      dir="${bin%%$'\t'*}"; exe="${bin#*$'\t'}"; out="$pg_tmp/$(basename "$dir")-$(basename "$exe")"
      printf '%ss %s %s\n' "$(cat "$out.secs" 2>/dev/null || echo 0)" "$(basename "$dir")" "$(basename "$exe" | sed 's/-[0-9a-f]*$//')"
    done | sort -rn | head -n 3 | tr '\n' ',' | sed 's/,$//; s/,/, /g')"
  echo "contract: ${#pg_bins[@]} Rust PostgreSQL test binaries (${#pg_libs[@]} library), $pg_jobs at a time; slowest: $pg_slowest"
  [ "$pg_failed" -eq 0 ] || { echo "contract: the Rust PostgreSQL tests failed"; exit 1; }
  pg_ran=1
fi

if [ "$phase" = rust ]; then
  if [ "$pg_ran" -eq 1 ]; then echo "contract: Rust PostgreSQL tests passed"; exit 0; fi
  echo "check: contract skipped (set TEST_DATABASE_URL and TEST_S3_* to run; missing: ${missing[*]})"
  exit 0
fi

if [ "${#missing[@]}" -gt 0 ]; then
  # Not "check: contract skipped" when the Rust PostgreSQL tests can run: they did, in this call or
  # in the rust phase.
  if [ -n "${TEST_DATABASE_URL:-}" ]; then
    echo "contract: the server suite needs ${missing[*]}"
    exit 0
  fi
  echo "check: contract skipped (set TEST_DATABASE_URL and TEST_S3_* to run; missing: ${missing[*]})"
  exit 0
fi

cargo build --quiet --locked -p achilles-server || exit 1
bin="${CARGO_TARGET_DIR:-target}/debug/achilles-server"

# Migrations are a deploy step, never part of boot (docs/cutover.md), so the suite runs it first.
env -i PATH="$PATH" HOME="${HOME:-/tmp}" DATABASE_URL="$TEST_DATABASE_URL" "$bin" migrate \
  || { echo "contract: achilles-server migrate failed"; exit 1; }

log="$(mktemp)"; pid=""
cleanup() {
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$pid" 2>/dev/null
  fi
  rm -f "$log"
  rm -rf "${pg_tmp:-}"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# The server's sessions commit without waiting for the WAL flush (synchronous_commit=off, a
# per-session setting). Its outbox dispatcher commits once per event, and with a flush per commit on
# a busy disk it fell up to 4.7 s behind, past the 3 s the realtime tests wait for a frame. Only a
# crash of the PostgreSQL server could lose such a commit, and a test database does not survive one.
case "$TEST_DATABASE_URL" in *\?*) sep='&' ;; *) sep='?' ;; esac
server_db_url="${TEST_DATABASE_URL}${sep}options=-c%20synchronous_commit%3Doff"

# tests/contract/fixtures.ts names these origins. Trusting loopback as a proxy lets each test send
# its own X-Forwarded-For, so rate-limit buckets never collide between tests. The S3 variables point the
# blob routes at the test bucket; presigned URLs name the same endpoint the tests reach (W1-5).
# ACHILLES_ENV=test mounts the test-only scheduled-job endpoint (W3-0a).
# The meetings contract test signs webhooks with these LiveKit noop keys.
# exec, so the pid contract_start_server records is the server and the cleanup above stops it.
launch_server() {
  exec env -i PATH="$PATH" HOME="${HOME:-/tmp}" \
    DATABASE_URL="$server_db_url" ACHILLES_HOST=127.0.0.1 PORT="$1" ACHILLES_ENV=test \
    ACHILLES_WEB_ORIGIN=http://web.allowed.test \
    ACHILLES_CORS_ALLOWED_ORIGINS=http://cors.allowed.test \
    ACHILLES_TRUSTED_PROXIES=127.0.0.1/32,::1/128 \
    ACHILLES_S3_ENDPOINT="$TEST_S3_ENDPOINT" ACHILLES_S3_PUBLIC_ENDPOINT="$TEST_S3_ENDPOINT" \
    ACHILLES_S3_BUCKET="$TEST_S3_BUCKET" ACHILLES_S3_ACCESS_KEY_ID="$TEST_S3_ACCESS_KEY_ID" \
    ACHILLES_S3_SECRET_ACCESS_KEY="$TEST_S3_SECRET_ACCESS_KEY" \
    ACHILLES_MEDIA_PLANE=noop \
    ACHILLES_LIVEKIT_EGRESS_ENABLED=true \
    ACHILLES_LIVEKIT_API_KEY=contract-livekit-key \
    ACHILLES_LIVEKIT_API_SECRET=contract-livekit-secret-0123456789abcdef \
    "$bin"
}
# PORT=0 is rejected by the server's config, so the helper picks a free port and waits until this
# process proves it owns it; a /health answer alone could come from whatever else took the port.
contract_start_server "$log" launch_server || exit 1

# bun's own test file patterns, found on disk, so a new file runs before it is committed.
mapfile -t files < <(find tests/contract -type f -regextype posix-extended \
  -regex '.*[._](test|spec)\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$' | sort)
[ "${#files[@]}" -gt 0 ] || { echo "contract: no test files under tests/contract"; exit 1; }
jobs="${CONTRACT_JOBS:-}"
if [ -z "$jobs" ]; then
  jobs=$(( $(nproc 2>/dev/null || echo 2) / 2 ))
  [ "$jobs" -gt 4 ] && jobs=4
  [ "$jobs" -lt 1 ] && jobs=1
fi
[[ "$jobs" =~ ^[1-9][0-9]*$ ]] || { echo "contract: CONTRACT_JOBS must be a positive integer, got '$jobs'"; exit 2; }

runs="$(mktemp -d)"
trap 'cleanup; rm -rf "$runs"' EXIT
# One bun process per file. Each file's log, exit status and seconds land in $runs; a missing status
# is a failure.
slot() { printf '%s/%s' "$runs" "$(printf '%s' "$1" | tr '/' '_')"; }
run_file() {
  local out start=$SECONDS; out="$(slot "$1")"
  CONTRACT_BASE_URL="$base" bun test "./$1" >"$out.log" 2>&1
  echo $? >"$out.rc"
  echo $((SECONDS - start)) >"$out.secs"
}
export -f slot run_file
export base runs
# A file that creates or drops a database runs after the pool, never beside it. DROP DATABASE holds a
# transaction id for seconds, and the notification consumer reads only below the cluster-wide
# pg_snapshot_xmin, so every other file's notifications would wait that long (measured: 10.8 s).
pool=(); solo=()
for f in "${files[@]}"; do
  if contract_is_solo "$f"; then solo+=("$f"); else pool+=("$f"); fi
done
# Largest file first, so a long file does not start last while the other processes sit idle.
for f in "${pool[@]}"; do printf '%s\t%s\n' "$(wc -c <"$f")" "$f"; done | sort -rn | cut -f2- \
  | tr '\n' '\0' | xargs -0 -r -n 1 -P "$jobs" bash -c 'run_file "$1"' _
# Those files run side by side with each other. Each test in them makes its own database and starts
# its own server on it, and none waits on a notification or a socket frame, so another file's
# DROP DATABASE cannot hold them back.
if [ "${#solo[@]}" -gt 0 ]; then
  printf '%s\0' "${solo[@]}" | xargs -0 -r -n 1 -P "$jobs" bash -c 'run_file "$1"' _
fi

failed=(); tests=0; fails=0
for f in "${files[@]}"; do
  out="$(slot "$f")"
  rc="$(cat "$out.rc" 2>/dev/null || echo missing)"
  ran="$(sed -n 's/^Ran \([0-9][0-9]*\) tests\{0,1\} across.*/\1/p' "$out.log" | tail -n 1)"
  tests=$((tests + ${ran:-0}))
  fails=$((fails + $(contract_count_fails "$out.log")))
  # A file that exits 0 without bun's summary line did not run its tests.
  if [ "$rc" != 0 ] || [ -z "$ran" ]; then failed+=("$f"); fi
done
echo "contract: ${#files[@]} files, $tests tests, $fails failed, $jobs bun processes at a time, ${#solo[@]} files after the pool"
slowest="$(for f in "${files[@]}"; do printf '%ss %s\n' "$(cat "$(slot "$f").secs" 2>/dev/null || echo 0)" "$f"; done \
  | sort -rn | head -n 3 | tr '\n' ',' | sed 's/,$//; s/,/, /g')"
echo "contract: slowest files: $slowest"
if [ "${#failed[@]}" -gt 0 ]; then
  for f in "${failed[@]}"; do
    out="$(slot "$f")"
    echo "contract: $f failed (exit $(cat "$out.rc" 2>/dev/null || echo missing)). Its failing tests, then its last lines:"
    grep -E '^\(fail\)' "$out.log" | head -n 20
    tail -n 30 "$out.log"
  done
  echo "contract: the suite failed. The server log:"; tail -n 40 "$log"; exit 1
fi
