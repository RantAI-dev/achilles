#!/usr/bin/env bash
# The contract part of scripts/check.sh: builds achilles-server, applies migrations to the test
# database with `achilles-server migrate`, starts the server against it, and runs tests/contract/
# against it. tests/contract/harness.ts also runs a module's tests against the demo transport when
# the module is in apps/web/src/api/migratedModules.ts.
#
#   scripts/contract.sh       (normally through: scripts/check.sh --part contract)
#
# It also runs the Rust PostgreSQL tests: the `postgres` test target of every crate in
# PG_TEST_CRATES, built with that crate's `pg-tests` feature, plus clippy over them. Those need
# only TEST_DATABASE_URL.
#
# Needs TEST_DATABASE_URL and the TEST_S3_* variables. Without them it prints
# "check: contract skipped" and passes, except under CI=true, where it fails: CI must run it.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

# A crate joins this list when it gains a `pg-tests` feature and a `tests/postgres.rs` target.
PG_TEST_CRATES=(achilles-audit achilles-auth achilles-blobs achilles-message achilles-notify achilles-perm achilles-server)

required=(TEST_DATABASE_URL TEST_S3_ENDPOINT TEST_S3_BUCKET TEST_S3_ACCESS_KEY_ID TEST_S3_SECRET_ACCESS_KEY)
missing=()
for name in "${required[@]}"; do [ -n "${!name:-}" ] || missing+=("$name"); done
if [ "${#missing[@]}" -gt 0 ] && [ "${CI:-}" = true ]; then
  echo "contract: CI=true and these variables are unset: ${missing[*]}. CI must run the contract suite."
  exit 1
fi

pg_ran=0
if [ -n "${TEST_DATABASE_URL:-}" ]; then
  pg_args=(); pg_features=()
  for crate in "${PG_TEST_CRATES[@]}"; do pg_args+=(-p "$crate"); pg_features+=("$crate/pg-tests"); done
  features="$(IFS=,; echo "${pg_features[*]}")"
  cargo clippy --quiet --locked "${pg_args[@]}" --features "$features" --all-targets -- -D warnings \
    || { echo "contract: clippy failed on the PostgreSQL tests"; exit 1; }
  cargo test --quiet --locked "${pg_args[@]}" --features "$features" --test postgres \
    || { echo "contract: the Rust PostgreSQL tests failed"; exit 1; }
  # seed-dev's chat atomicity tests drive the server's seed code, so they live in their own target.
  cargo test --quiet --locked "${pg_args[@]}" --features "$features" --test seed_dev_chat_pg \
    || { echo "contract: the seed-dev chat PostgreSQL tests failed"; exit 1; }
  # The chat notification source's tests drive achilles-message and achilles-notify together.
  cargo test --quiet --locked -p achilles-server --features achilles-server/pg-tests \
    --test notifications_chat_pg --test notifications_history_pg \
    || { echo "contract: the chat notification PostgreSQL tests failed"; exit 1; }
  pg_ran=1
fi

if [ "${#missing[@]}" -gt 0 ]; then
  if [ "$pg_ran" -eq 1 ]; then
    # Not "check: contract skipped": the Rust PostgreSQL tests did run and pass.
    echo "contract: Rust PostgreSQL tests passed; the server suite needs ${missing[*]}"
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

# PORT=0 is rejected by the server's config, so ask the OS for a free port first. Another process
# could take it before the server binds; the server then exits and the log below says so.
port="$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true);')" \
  || { echo "contract: could not find a free port"; exit 1; }

log="$(mktemp)"; pid=""
cleanup() {
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$pid" 2>/dev/null
  fi
  rm -f "$log"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# tests/contract/fixtures.ts names these origins. Trusting loopback as a proxy lets each test send
# its own X-Forwarded-For, so rate-limit buckets never collide between tests. The S3 variables point the
# blob routes at the test bucket; presigned URLs name the same endpoint the tests reach (W1-5).
env -i PATH="$PATH" HOME="${HOME:-/tmp}" \
  DATABASE_URL="$TEST_DATABASE_URL" ACHILLES_HOST=127.0.0.1 PORT="$port" \
  ACHILLES_WEB_ORIGIN=http://web.allowed.test \
  ACHILLES_CORS_ALLOWED_ORIGINS=http://cors.allowed.test \
  ACHILLES_TRUSTED_PROXIES=127.0.0.1/32,::1/128 \
  ACHILLES_S3_ENDPOINT="$TEST_S3_ENDPOINT" ACHILLES_S3_PUBLIC_ENDPOINT="$TEST_S3_ENDPOINT" \
  ACHILLES_S3_BUCKET="$TEST_S3_BUCKET" ACHILLES_S3_ACCESS_KEY_ID="$TEST_S3_ACCESS_KEY_ID" \
  ACHILLES_S3_SECRET_ACCESS_KEY="$TEST_S3_SECRET_ACCESS_KEY" \
  "$bin" >"$log" 2>&1 &
pid=$!

base="http://127.0.0.1:$port"
up=0
for _ in $(seq 150); do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "contract: achilles-server exited before it answered /health. Its log:"; tail -n 40 "$log"; exit 1
  fi
  if curl -fsS -o /dev/null --max-time 1 "$base/health" 2>/dev/null; then
    up=1; break
  fi
  sleep 0.1
done
[ "$up" -eq 1 ] || { echo "contract: achilles-server did not answer /health within 15 s. Its log:"; tail -n 40 "$log"; exit 1; }

if ! CONTRACT_BASE_URL="$base" bun test ./tests/contract/; then
  echo "contract: the suite failed. The server log:"; tail -n 40 "$log"; exit 1
fi
