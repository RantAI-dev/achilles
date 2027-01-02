#!/usr/bin/env bash
# The one gate. People, agents, the pre-commit hook and CI all run this file, so "green" means the
# same thing everywhere. Edit the CONFIGURE block for this repo and leave the interface alone.
#
#   scripts/check.sh                  every part (CI on main, nightly, and before a release)
#   scripts/check.sh --changed        only the parts the files changed since the merge base can affect
#   scripts/check.sh --staged         fast format and lint for staged files (pre-commit)
#   scripts/check.sh --plan [--changed]   print the parts that would run, as a JSON list (CI)
#   scripts/check.sh --part NAME      run one part; "repo" is the checks for the whole repository
#   CHECK_LOG_DIR=DIR scripts/check.sh   also keep each part's whole log as DIR/<part>.log
#
# Passing steps print one line. A failing step prints the tail of its output, because an agent
# reads every line this script prints.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

# ---- CONFIGURE ----------------------------------------------------------------------------------
BASE_REF="${CHECK_BASE:-origin/main}"
TAIL_LINES="${CHECK_TAIL:-60}"
# Time budgets in seconds, for a run with warm caches. Over budget prints a SLOW line and does not
# fail here, because a busy machine would make that flaky; CI enforces its own limit with
# timeout-minutes. Lower them if you can. Raising one is the owner's decision.
BUDGET_FULL="${CHECK_BUDGET_FULL:-600}"
BUDGET_CHANGED="${CHECK_BUDGET_CHANGED:-120}"
BUDGET_STAGED="${CHECK_BUDGET_STAGED:-15}"

# Parts. A part is a set of files and the checks that can break when they change: a whole stack to
# start with, later one crate or package group each, so a change rebuilds and tests only its part.
# For each name in PARTS define <name>_paths (an extended regex over repository paths), <name>_full
# and <name>_fast.
# body_limit.rs, time-zones.txt, doc-schema.v1.json and slide-seed.v1.bin are read by path from web
# tests (bodyLimitParity, timeZones, schemaParity, seed), outside every import.
# tests/scripts/web_reads_test.sh fails when a web test starts reading another file outside apps/web
# that this list does not name.
web_paths='^apps/web/|^docs/(REQUIREMENTS|ARCHITECTURE)\.md$|^crates/achilles-server/src/body_limit\.rs$|^crates/achilles-contacts/data/time-zones\.txt$|^crates/achilles-doc-codec/doc-schema\.v1\.json$|^crates/achilles-slides/tests/fixtures/slide-seed\.v1\.bin$|^crates/achilles-sheet-codec/tests/fixtures/filter-cases\.json$'
web_full() { web_early && web_late; }
web_early() {
  (cd apps/web && bun run sync-docs) && \
    git diff --exit-code -- apps/web/src/content && \
    schema_current && \
    (cd apps/web && bun run typecheck) && \
    (cd apps/web && nice -n 10 bun run build)
}
# The unit tests run in the late group, alone: each has bun's 5 s timeout, and beside the Rust
# compile and the PostgreSQL tests a test that takes 2 s on an idle machine crossed it. The
# production build has no timeout, so it runs in the early group under nice: alone after the tests
# it added about 35 s to every gate.
# In --changed mode outside CI, only the web tests the change can affect run (the selector in
# scripts/lib/web-select.mjs picks them; typecheck and build above still run in full, so breakage
# outside the selection is caught there). Full runs and CI always run every file. CHECK_WEB_ALL=1
# forces every file locally.
web_late() {
  if [ "$mode" != changed ] || [ "${CHECK_WEB_ALL:-}" = 1 ] || [ "${CI:-}" = true ]; then
    scripts/web-test.sh
    return
  fi
  local sel rc
  sel="$(bun scripts/lib/web-select.mjs <<<"$files")"; rc=$?
  if [ "$rc" != 0 ]; then
    echo "web-select: selector failed (exit $rc), so every web test file runs"
    scripts/web-test.sh
  elif [ "$sel" = ALL ]; then
    scripts/web-test.sh
  elif [ -n "$sel" ]; then
    local picked
    mapfile -t picked <<<"$sel"
    echo "web-select: running ${#picked[@]} selected web test file(s):"
    printf 'web-select:   %s\n' "${picked[@]}"
    # A selection is small: 5 processes in groups of 4 keep one heavy group from running alone (82 s at 3 and 8).
    WEB_TEST_JOBS="${WEB_TEST_JOBS:-5}" WEB_TEST_GROUP="${WEB_TEST_GROUP:-4}" scripts/web-test.sh "${picked[@]}"
  else
    echo "web-select: no web test file is affected by this change, so none runs"
  fi
}
# schema.gen.ts must be what openapi-typescript writes from openapi.json. A subshell keeps this
# script's own EXIT trap.
schema_current() (
  tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
  (cd apps/web && ./node_modules/.bin/openapi-typescript src/api/openapi.json -o "$tmp" >/dev/null) || return 1
  diff -u apps/web/src/api/schema.gen.ts "$tmp" \
    || { echo "apps/web/src/api/schema.gen.ts is out of date. Run scripts/gen-api.sh and commit the result."; return 1; }
)
web_fast() { (cd apps/web && bun run sync-docs && bun run typecheck); }

# openapi.json is written by achilles-server; tests/openapi_export.rs fails when it is stale. The
# fixtures and reactionSet.ts are files outside crates/ that Rust code reads; tests/scripts/
# rust_reads_test.sh fails when a crate starts reading another one that this list does not name.
rust_paths='^crates/|^vendor/|^Cargo\.(toml|lock)$|^rust-toolchain\.toml$|^apps/web/src/api/openapi\.json$|^apps/web/src/lib/__tests__/fixtures/|^apps/web/src/demo/fixtures/|^apps/web/src/modules/chat/reactionSet\.ts$|^docs/slides\.md$|^deploy/staging/bin/(lib|object-backup)\.sh$'
rust_full() {
  [ -f Cargo.toml ] || { echo "check: rust skipped (no root Cargo.toml workspace)"; return 0; }
  # Compiling runs under nice, so it yields the CPU to the other parts beside it; it once starved
  # the web unit tests, which now run after the parallel group. The contract part waits for this
  # one (contract_after below). The tests themselves run at normal priority.
  cargo fmt --all --check && nice -n 10 cargo clippy --workspace --all-targets -- -D warnings \
    && nice -n 10 cargo test --workspace --no-run && cargo test --workspace
}
rust_fast() {
  [ -f Cargo.toml ] || { echo "check: rust skipped (no root Cargo.toml workspace)"; return 0; }
  cargo fmt --all --check
}
# Split by crate once Wave 1+ adds multiple crates in crates/:
#   rust_chat_paths='^crates/achilles-(realtime|message)/'
#   rust_chat_full() { cargo clippy -p achilles-realtime -p achilles-message --all-targets -- -D warnings && cargo test -p achilles-realtime -p achilles-message; }

# The contract suite against a running server (scripts/contract.sh). Skipped locally without the
# TEST_* variables; CI runs it in its own job, with PostgreSQL and S3.
contract_paths='^tests/contract/|^crates/|^Cargo\.(toml|lock)$|^rust-toolchain\.toml$|^apps/web/src/api/|^apps/web/src/demo/'
contract_full() { scripts/contract.sh; }
contract_fast() { echo "check: contract skipped (staged mode)"; }
# A part may also define <name>_early and <name>_late, which together do what <name>_full does. The
# early half runs beside the other parts, the late half alone after them (see the run below). Here
# the Rust PostgreSQL tests go early; the server suite goes late, because its notification tests
# wait on a consumer that any long transaction on the PostgreSQL server holds back, and the Rust
# tests create and drop databases.
contract_early() { scripts/contract.sh --phase rust; }
contract_late() { scripts/contract.sh --phase suite; }
# A part may name another in <name>_after: in the parallel group it starts when that part's first
# half has finished, pass or fail, instead of beside it. The PostgreSQL tests in contract_early time
# things, so rust_full's tests must not run beside them. Both compile into one target directory,
# whose lock makes cargo run one at a time anyway, so this costs little wall clock.
contract_after=rust

# The wasm/ workspace wraps shared crates (first achilles-doc-codec) for the browser; its output is
# committed under apps/web/src/generated/ and scripts/gen-wasm.sh --check fails when it is stale.
# The root Cargo.toml is in the list because the wrapped crates take their dependency versions and
# features from it.
wasm_paths='^wasm/|^Cargo\.toml$|^crates/achilles-doc-codec/|^crates/achilles-sheet-calc/|^crates/achilles-sheet-codec/|^apps/web/src/generated/|^scripts/gen-wasm\.sh$|^rust-toolchain\.toml$'
# The wasm workspace builds into its own directory, the one scripts/gen-wasm.sh also uses, so its
# artifacts never mix with the root workspace's.
wasm_target() { if [ -n "${CARGO_TARGET_DIR:-}" ]; then echo "$CARGO_TARGET_DIR/wasm"; else echo "$PWD/wasm/target"; fi; }
wasm_full() {
  CARGO_TARGET_DIR="$(wasm_target)" cargo fmt --manifest-path wasm/Cargo.toml --all --check && \
    CARGO_TARGET_DIR="$(wasm_target)" cargo clippy --quiet --locked --manifest-path wasm/Cargo.toml --target wasm32-unknown-unknown --all-targets -- -D warnings && \
    CARGO_TARGET_DIR="$(wasm_target)" cargo test --quiet --locked --manifest-path wasm/Cargo.toml && \
    scripts/gen-wasm.sh --check
}
wasm_fast() { cargo fmt --manifest-path wasm/Cargo.toml --all --check; }

# The tests of the copied crates in vendor/, each in its own workspace. That a copy is upstream plus
# our patches is checked for every change, by scripts/vendor-copy.sh in the repository checks.
vendor_paths='^vendor/|^crates/achilles-media-codecs/|^scripts/(vendor-test|media-vectors)'
vendor_full() { nice -n 10 scripts/vendor-test.sh; }
vendor_fast() { echo "check: vendor skipped (staged mode)"; }

# deploy/ holds the staging stack, its shell tests and the local S3 setup. Its tests run against fake
# docker, git and curl, so they need no daemon. Compose files are only parsed, with placeholder values
# for the variables that stop `docker compose config` (the staging stack names them with :?).
deploy_paths='^deploy/|^docker-compose\.yml$'
deploy_full() {
  local t found=0
  # The pathspec's `*` also crosses directories, so a test at any depth under deploy/ runs.
  while IFS= read -r -d '' t; do
    found=1
    bash "$t" || { echo "deploy: $t failed"; return 1; }
  done < <(git ls-files -z -- 'deploy/*_test.sh')
  # Zero tests would pass silently, so an empty selection fails.
  [ "$found" = 1 ] || { echo "deploy: no *_test.sh under deploy/ was found"; return 1; }
  if command -v shellcheck >/dev/null 2>&1; then
    # -x follows `. lib.sh`; -P SCRIPTDIR resolves the sourced path against each script's directory.
    git ls-files -z -- 'deploy/*.sh' | xargs -0 -r shellcheck -x -P SCRIPTDIR || return 1
  elif [ "${CI:-}" = true ]; then
    echo "deploy: shellcheck is not installed, and CI=true must run it"; return 1
  else
    echo "deploy: shellcheck not installed here, so the shell lint was not run (CI runs it)"
  fi
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    docker compose -f docker-compose.yml config -q || return 1
    env ACHILLES_IMAGE_TAG=sha-check ACHILLES_STAGING_HOST=192.0.2.10 ACHILLES_WEB_ORIGIN=https://192.0.2.10 \
      ACHILLES_S3_PUBLIC_ENDPOINT=https://192.0.2.10:8444 ACHILLES_S3_ACCESS_KEY_ID=check \
      ACHILLES_S3_SECRET_ACCESS_KEY=check POSTGRES_PASSWORD=check \
      docker compose -f deploy/staging/compose.yaml config -q || return 1
  else
    if [ "${CI:-}" = true ]; then
      echo "deploy: docker compose is not installed, and CI=true must parse the compose files"; return 1
    fi
    echo "deploy: docker compose not installed here, so the compose files were not parsed (CI runs it)"
  fi
}
deploy_fast() { echo "check: deploy skipped (staged mode)"; }

PARTS=(web rust contract deploy wasm vendor)

# A changed file here can affect every part, so --changed runs all of them.
ALL_PATHS='^scripts/|^\.github/|^\.agents/|^\.githooks/|^\.env\.example$|(^|/)Dockerfile|^compose|^migrations/'
# A changed file here affects no part (the repository checks still run).
NO_PATHS='\.md$|^docs/|^LICENSE|^\.gitignore$|^\.claude/|^\.opencode/|^opencode\.json$|^t3\.json$|^CODEOWNERS$'
# Any other file that no part claims selects every part: an unknown path means everything.
# -------------------------------------------------------------------------------------------------

mode=full; plan=0; only=""
while [ $# -gt 0 ]; do
  case "$1" in
    --changed) mode=changed ;;
    --staged)  mode=staged ;;
    --plan)    plan=1 ;;
    --part)    only="${2:-}"; [ -n "$only" ] || { echo "check: --part needs a name" >&2; exit 2; }; shift ;;
    *) echo "usage: scripts/check.sh [--changed|--staged] [--plan] [--part NAME]" >&2; exit 2 ;;
  esac
  shift
done

for part in "${PARTS[@]}"; do  # a part with a missing piece would be skipped without a word
  var="${part}_paths"
  [ -n "${!var:-}" ] && declare -F "${part}_full" >/dev/null && declare -F "${part}_fast" >/dev/null \
    || { echo "check: part $part needs ${part}_paths, ${part}_full and ${part}_fast in the CONFIGURE block" >&2; exit 2; }
  var="${part}_after"
  if [ -n "${!var:-}" ] && [[ " ${PARTS[*]} " != *" ${!var} "* ]]; then
    echo "check: ${part}_after names ${!var}, which is not a part" >&2; exit 2
  fi
done
if [ -n "$only" ] && [ "$only" != repo ] && [[ " ${PARTS[*]} " != *" $only "* ]]; then
  echo "check: no part named $only (parts: ${PARTS[*]} repo)" >&2; exit 2
fi

files=""
if [ "$mode" = changed ]; then
  if base="$(git merge-base HEAD "$BASE_REF" 2>/dev/null)"; then
    files="$( { git diff --name-only --no-renames "$base"; git ls-files --others --exclude-standard; } | sort -u)"
  else
    echo "check: cannot find the merge base with $BASE_REF, so every part runs" >&2; mode=full
  fi
elif [ "$mode" = staged ]; then
  files="$(git diff --cached --name-only --diff-filter=ACMR)"
fi

# Which parts run. In --changed mode this fails closed: a shared or unknown file selects them all.
# grep -q exits on the first match and the producer then dies of SIGPIPE, which pipefail reports as a
# failure. A here-string reads the producer to the end first, so grep -q never closes a pipe.
present() { local var="$1_paths"; grep -Eq "${!var}" <<<"$(git ls-files --cached --others --exclude-standard)"; }
claims()  { local var="$1_paths"; grep -Eq "${!var}" <<<"$2"; }
selected=()
if [ "$mode" = changed ]; then
  every=0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if printf '%s\n' "$f" | grep -Eq "$ALL_PATHS"; then every=1; break; fi
    hit=0; for part in "${PARTS[@]}"; do claims "$part" "$f" && hit=1; done
    [ "$hit" -eq 1 ] && continue
    printf '%s\n' "$f" | grep -Eq "$NO_PATHS" && continue
    echo "check: no part claims $f, so every part runs. Add it to a part, ALL_PATHS or NO_PATHS." >&2
    every=1; break
  done <<<"$files"
  for part in "${PARTS[@]}"; do
    if [ "$every" -eq 1 ]; then present "$part" && selected+=("$part")
    elif grep -Eq "$(v="${part}_paths"; echo "${!v}")" <<<"$files"; then selected+=("$part"); fi
  done
else
  for part in "${PARTS[@]}"; do
    if [ "$mode" = staged ]; then claims "$part" "$files" && selected+=("$part")
    else present "$part" && selected+=("$part"); fi
  done
fi
# Fail closed: in full mode a part that the repository has must be selected. A miss stops here
# instead of letting the gate pass with that part skipped.
if [ "$mode" = full ]; then
  for part in "${PARTS[@]}"; do
    if present "$part" && [[ " ${selected[*]} " != *" $part "* ]]; then
      echo "check: $part is in the repository but was not selected, so the gate would be partial. Stopping." >&2
      exit 1
    fi
  done
fi
[ -n "$only" ] && { [ "$only" = repo ] && selected=() || selected=("$only"); }

if [ "$plan" -eq 1 ]; then
  printf '["repo"'; for part in "${selected[@]}"; do printf ',"%s"' "$part"; done; printf ']\n'; exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'kill $(jobs -p) 2>/dev/null; exit 130' INT TERM
# One gate at a time per cargo target directory, and a target directory last used by another
# checkout rebuilds the crates that read CARGO_MANIFEST_DIR (scripts/lib/target-dir.sh). Two gates
# in one target directory overwrite each other's achilles-server binary while tests run it.
gate_lock=""
if [ "$mode" != staged ] && [ -f Cargo.toml ] && [[ " ${selected[*]} " =~ \ (rust|contract|wasm|vendor)\  ]]; then
  # shellcheck source=scripts/lib/target-dir.sh
  . scripts/lib/target-dir.sh
  target_dir="${CARGO_TARGET_DIR:-$PWD/target}"
  mkdir -p "$target_dir"
  if command -v flock >/dev/null 2>&1; then
    exec {gate_lock}>"$target_dir/.achilles-gate.lock"
    flock -n "$gate_lock" || {
      echo "check: another gate is running with the cargo target directory $target_dir (last checkout: $(cat "$(target_dir_owner_file "$target_dir")" 2>/dev/null || echo unknown)). Give each checkout its own CARGO_TARGET_DIR, or wait for it."
      exit 1
    }
  fi
  target_dir_claim "$target_dir" "$PWD" || { echo "check: cannot write to $target_dir"; exit 1; }
fi
# Runs one function of a part into $work/<part>.log, appending, and adds its exit status and
# seconds to the part's. A part whose .rc file is missing afterwards was killed, and counts as failed.
run_step() {
  local part="$1" fn="$2" start=$SECONDS rc prev_rc prev_secs
  # The steps do not inherit the gate lock, so a process one leaves behind cannot hold it.
  if [ -n "$gate_lock" ]; then "$fn" {gate_lock}>&- >>"$work/$part.log" 2>&1; else "$fn" >>"$work/$part.log" 2>&1; fi; rc=$?
  prev_rc="$(cat "$work/$part.rc" 2>/dev/null || echo 0)"
  prev_secs="$(cat "$work/$part.secs" 2>/dev/null || echo 0)"
  echo "$((prev_secs + SECONDS - start))" >"$work/$part.secs"
  # Each half's seconds, so a SLOW line points at the half that took the time.
  printf '%s %ss\n' "${fn#"${part}_"}" "$((SECONDS - start))" >>"$work/$part.steps"
  if [ "$prev_rc" != 0 ]; then rc="$prev_rc"; fi
  echo "$rc" >"$work/$part.rc"
}
split_part() { [ "$mode" != staged ] && declare -F "$1_early" >/dev/null && declare -F "$1_late" >/dev/null; }
# Migration versions: sqlx keys migrations by their numeric prefix, so two files with one
# version (0001_a.sql and 1_b.sql, or two branches that each took the next free version)
# migrate alone but fail together with a duplicate-key error. Forward-only migrations: a
# .up.sql and .down.sql pair gets no special case and counts as two files with one version.
check_migrations() {
  local base="${BASE_REF:-origin/main}" fail=0 f name raw ver i j dv on_main
  local -a work_files=() work_vers=() main_files=() dup_vers=() uniq_dups=()
  local main_max=-1 main_newest="" files_line=""
  if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null 2>&1; then
    echo "check: migrations: cannot resolve $base; run git fetch to fetch it."
    return 1
  fi
  for f in migrations/*.sql; do
    [ -e "$f" ] || continue
    name="${f##*/}"; raw="${name%%_*}"
    case "$raw" in
      ''|*[!0-9]*)
        echo "check: migrations: $f has no numeric version prefix; rename it to <version>_<name>.sql."
        fail=1; continue ;;
    esac
    work_files+=("$f"); work_vers+=("$((10#$raw))")
  done
  # -z: without it git quotes non-ASCII names, so they would not match the work files.
  while IFS= read -r -d '' f; do
    [ -n "$f" ] || continue
    case "$f" in migrations/*.sql) ;; *) continue ;; esac
    case "${f#migrations/}" in */*) continue ;; esac
    name="${f##*/}"; raw="${name%%_*}"
    case "$raw" in ''|*[!0-9]*) continue ;; esac
    ver="$((10#$raw))"
    main_files+=("$f")
    if [ "$ver" -gt "$main_max" ]; then main_max="$ver"; main_newest="$f"; fi
  done < <(git ls-tree -z --name-only "$base" migrations/ 2>/dev/null)
  for ((i = 0; i < ${#work_vers[@]}; i++)); do
    for ((j = i + 1; j < ${#work_vers[@]}; j++)); do
      if [ "${work_vers[$i]}" = "${work_vers[$j]}" ]; then dup_vers+=("${work_vers[$i]}"); break; fi
    done
  done
  if [ "${#dup_vers[@]}" -gt 0 ]; then
    mapfile -t uniq_dups < <(printf '%s\n' "${dup_vers[@]}" | sort -un)
  fi
  for dv in "${uniq_dups[@]}"; do
    files_line=""
    for ((i = 0; i < ${#work_files[@]}; i++)); do
      [ "${work_vers[$i]}" = "$dv" ] || continue
      if [ -n "$files_line" ]; then files_line="$files_line, "; fi
      files_line="$files_line${work_files[$i]}"
    done
    echo "check: migrations: version $dv is used by $files_line; give the newer one a later version."
    fail=1
  done
  for ((i = 0; i < ${#work_files[@]}; i++)); do
    f="${work_files[$i]}"; on_main=0
    for ((j = 0; j < ${#main_files[@]}; j++)); do
      if [ "${main_files[$j]}" = "$f" ]; then on_main=1; break; fi
    done
    [ "$on_main" = 1 ] && continue
    if [ "$main_max" -ge 0 ] && [ "${work_vers[$i]}" -le "$main_max" ]; then
      echo "check: migrations: $f is not on $base and does not sort after its newest migration, $main_newest; give it a version after $main_max."
      fail=1
    fi
  done
  # Applied migrations are immutable: sqlx checksums their bytes and keys them by version, so a
  # migration in the merge-base tree must keep its name and bytes in the working tree (staged and
  # unstaged alike, because the gate runs before commits). Compare with the merge-base of HEAD
  # and $base, not the tip of $base: a branch behind main has not gained main's newest migrations
  # yet, and that alone must not read as a deletion. Hashes come from three bulk listings plus one
  # hash-object for the files the index cannot describe, never a process per migration file.
  local mb entry rest typ p oid new_name
  local -A base_map=() work_map=() by_oid=()
  local -a rehash=() new_oids=() base_paths=()
  if ! mb="$(git merge-base HEAD "$base" 2>/dev/null)" || [ -z "$mb" ]; then
    echo "check: migrations: cannot find a merge base with $base; fetch the full history (git fetch --unshallow) so edited, renamed or deleted applied migrations can be detected."
    return 1
  fi
  # A process substitution hides its exit code, so an unreadable tree would look like no migrations.
  if ! git ls-tree -r "$mb" migrations/ >/dev/null || ! git ls-tree "$base" migrations/ >/dev/null; then
    echo "check: migrations: git could not list the migrations on $base or at the merge base (see the git error above); fetch $base again."
    return 1
  fi
  while IFS= read -r -d '' entry; do
    [ -n "$entry" ] || continue
    rest="${entry%%$'\t'*}"; p="${entry#*$'\t'}"
    typ="${rest#* }"; typ="${typ%% *}"
    [ "$typ" = blob ] || continue
    case "$p" in migrations/*.sql) ;; *) continue ;; esac
    case "${p#migrations/}" in */*) continue ;; esac
    base_map["$p"]="${rest##* }"
  done < <(git ls-tree -rz "$mb" migrations/)
  while IFS= read -r -d '' entry; do
    [ -n "$entry" ] || continue
    rest="${entry%%$'\t'*}"; p="${entry#*$'\t'}"
    case "$p" in migrations/*.sql) ;; *) continue ;; esac
    case "${p#migrations/}" in */*) continue ;; esac
    rest="${rest#* }"; work_map["$p"]="${rest%% *}"
  done < <(git ls-files -s -z -- migrations/)
  # --no-renames: a rename marked with git add -N would otherwise list only the new path.
  while IFS= read -r -d '' p; do
    [ -n "$p" ] || continue
    case "$p" in migrations/*.sql) ;; *) continue ;; esac
    case "${p#migrations/}" in */*) continue ;; esac
    if [ -e "$p" ]; then rehash+=("$p"); else unset 'work_map[$p]'; fi
  done < <(git diff --no-renames --name-only -z -- migrations/)
  while IFS= read -r -d '' p; do
    [ -n "$p" ] || continue
    case "$p" in migrations/*.sql) ;; *) continue ;; esac
    case "${p#migrations/}" in */*) continue ;; esac
    [ -e "$p" ] && rehash+=("$p")
  done < <(git ls-files --others --exclude-standard -z -- migrations/)
  if [ "${#rehash[@]}" -gt 0 ]; then
    mapfile -t new_oids < <(printf '%s\n' "${rehash[@]}" | git hash-object --stdin-paths)
    if [ "${#new_oids[@]}" -ne "${#rehash[@]}" ]; then
      echo "check: migrations: git could not hash every changed file in migrations/ (see the git error above), so edits cannot be ruled out."
      return 1
    fi
    for ((i = 0; i < ${#rehash[@]}; i++)); do
      work_map["${rehash[$i]}"]="${new_oids[$i]}"
    done
  fi
  for p in "${!work_map[@]}"; do
    [ -n "${base_map[$p]:-}" ] && continue
    by_oid["${work_map[$p]}"]="$p"
  done
  if [ "${#base_map[@]}" -gt 0 ]; then
    mapfile -t base_paths < <(printf '%s\n' "${!base_map[@]}" | sort)
  fi
  for p in "${base_paths[@]}"; do
    oid="${base_map[$p]}"
    if [ -n "${work_map[$p]:-}" ]; then
      if [ "${work_map[$p]}" != "$oid" ]; then
        echo "check: migrations: $p was edited, but it is already on $base; applied migrations are immutable because sqlx checksums their bytes. Restore it, or add a new migration instead."
        fail=1
      fi
      continue
    fi
    new_name="${by_oid[$oid]:-}"
    if [ -n "$new_name" ]; then
      echo "check: migrations: $p was renamed to $new_name, but it is already on $base; applied migrations keep their version and name. Restore the name, or add a new migration instead."
      unset 'by_oid[$oid]'
    else
      echo "check: migrations: $p was deleted, but it is already on $base; sqlx would refuse to start on a database that already applied it. Restore it, or add a new migration instead."
    fi
    fail=1
  done
  return "$fail"
}
# The merge lane's rule files: a line that is not a valid grep -E pattern makes the lane unable
# to decide (exit 2), so broken rules must never reach the base branch in the first place.
check_rules() {
  local fail=0 f pat rc
  for f in .agents/risky-paths .agents/protected-paths; do
    [ -r "$f" ] || { echo "check: rules: $f is missing or cannot be read"; return 1; }
    while IFS= read -r pat || [ -n "$pat" ]; do
      case "$pat" in ''|'#'*) continue ;; esac
      grep -Eq -- "$pat" <<<""; rc=$?
      if [ "$rc" -gt 1 ]; then
        echo "check: rules: a line of $f is not a valid grep -E pattern: $pat"
        fail=1
      fi
    done < "$f"
  done
  return "$fail"
}
# The whole-repository checks (file size, error codes, hooks, the script tests, the ratchet,
# migration versions and the target-directory guard). Each step's output and exit status land
# in $work/repo-<name>.log/.rc and its name in $work/repo.ran, in the order they have always
# printed; report_repo_checks prints them (see below), so a failure still fails the gate with
# its output exactly as before. No step has an existence guard any more: a missing or
# non-executable script or data file fails its step instead of passing silently.
run_repo_checks() {
  local rc p t
  local -a pids=()
  # The steps share no files, so they run side by side and the slowest one sets the time, not their sum.
  repo_step() { # repo_step <name> <command...>: runs it into repo-<name>.log, its status into .rc
    local name="$1"; shift
    ( "$@" >"$work/repo-$name.log" 2>&1; echo "$?" >"$work/repo-$name.rc" ) &
    pids+=("$!")
  }
  repo_fail() { echo "$@"; return 1; } # repo_fail <message>: a required file that is missing
  : >"$work/repo.ran"
  # File size: a source file over the limit fails; one already over it may only shrink.
  echo size >>"$work/repo.ran"; repo_step size scripts/file-size.sh
  # Error codes: the registry is valid, published codes are unchanged, generated files are current.
  echo errors >>"$work/repo.ran"
  if [ -f .agents/error-codes.tsv ]; then repo_step errors scripts/error-codes.sh
  else repo_step errors repo_fail "check: .agents/error-codes.tsv is missing"; fi
  # Specs and feature map: every spec has checkable examples and no open question, and every
  # feature on the map names a flow that exists. Skipped in the fast pre-commit mode, so a spec
  # can be committed while it is still being written.
  if [ "$mode" != staged ]; then
    echo specs >>"$work/repo.ran"; repo_step specs scripts/spec.sh check
    echo features >>"$work/repo.ran"; repo_step features scripts/feature-map.sh check
  fi
  # Copied code: every copy in vendor/ is upstream's files plus our patches.
  echo copies >>"$work/repo.ran"; repo_step copies scripts/vendor-copy.sh
  # The commit-msg hook: its own cases, so a rule change cannot silently stop rejecting what it should.
  echo hooks >>"$work/repo.ran"; repo_step hooks bash tests/hooks/commit_msg_test.sh
  # The contract runner's file checks, the size check's own cases and the rust and web parts'
  # paths. No -f guard: a deleted test must fail the gate. Each runs with its own log and status,
  # and the scripts step joins them below in this order.
  echo scripts >>"$work/repo.ran"
  repo_step script-contract_files bash tests/scripts/contract_files_test.sh
  repo_step script-file_size bash tests/scripts/file_size_test.sh
  repo_step script-web_select bash tests/scripts/web_select_test.sh
  repo_step script-web_reads bash tests/scripts/web_reads_test.sh
  repo_step script-rust_reads bash tests/scripts/rust_reads_test.sh
  repo_step script-repo_checks bash tests/scripts/repo_checks_test.sh
  repo_step script-vendor_copy bash tests/scripts/vendor_copy_test.sh
  repo_step script-vendor_test bash tests/scripts/vendor_test_test.sh
  repo_step script-media_vectors bash tests/scripts/media_vectors_test.sh
  # The merge lane: who must approve a change, judged in temporary repositories (about 7 seconds).
  # Skipped in staged mode: alone it breaks the 15 second pre-commit budget.
  if [ "$mode" != staged ]; then
    repo_step script-merge_lane bash tests/scripts/merge_lane_test.sh
  fi
  # The lane's rule files: every pattern must stay a valid grep -E pattern.
  echo rules >>"$work/repo.ran"; repo_step rules check_rules
  # The ratchet: counts that may fall but never rise. Skipped in the fast pre-commit mode.
  if [ "$mode" != staged ]; then
    echo ratchet >>"$work/repo.ran"
    if [ -f .agents/ratchet.tsv ]; then repo_step ratchet scripts/ratchet.sh
    else repo_step ratchet repo_fail "check: .agents/ratchet.tsv is missing"; fi
  fi
  # Migration versions: a duplicate or out-of-order version passes alone but fails after merge.
  if [ "$mode" != staged ]; then
    echo migrations >>"$work/repo.ran"; repo_step migrations check_migrations
  fi
  # The target directory guard above: its own cases. No -f guard: a deleted test must fail the gate.
  echo target >>"$work/repo.ran"; repo_step target bash tests/scripts/target_dir_test.sh
  for p in "${pids[@]}"; do wait "$p"; done
  # The scripts step: the logs in order, and it passes only when every one exited 0. The merge
  # lane test is not in the list in staged mode, where it did not run either.
  local -a script_tests=(contract_files file_size web_select web_reads rust_reads repo_checks vendor_copy vendor_test media_vectors)
  [ "$mode" != staged ] && script_tests+=(merge_lane)
  rc=0; : >"$work/repo-scripts.log"
  for t in "${script_tests[@]}"; do
    cat "$work/repo-script-$t.log" >>"$work/repo-scripts.log" 2>/dev/null
    [ "$(cat "$work/repo-script-$t.rc" 2>/dev/null)" = 0 ] || rc=1
  done
  echo "$rc" >"$work/repo-scripts.rc"
  : >"$work/repo.done"
}
report_repo_checks() {
  local name rc
  # A repo job that was killed leaves no repo.done; the steps it never reached must not pass silently.
  if [ ! -f "$work/repo.done" ]; then echo "check: repo checks did not finish (killed?)"; ran+=("repo"); failed+=("repo"); fi
  [ -f "$work/repo.ran" ] || return 0
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    ran+=("$name")
    rc="$(cat "$work/repo-$name.rc" 2>/dev/null || echo missing)"
    if [ "$rc" = 0 ]; then echo "check: $name ok"; else cat "$work/repo-$name.log"; failed+=("$name"); fi
  done <"$work/repo.ran"
}
# The parts share no files, so they run side by side; each part's lines are printed together, in
# PARTS order, once all have finished. A part with _early and _late halves runs its early half in
# that group and its late half alone afterwards, only if the early half passed and was not skipped. CHECK_PARALLEL=0
# runs every part's _full (or _fast) one after another.
# The whole-repository checks run beside the parts from here, in the background: run after the
# parts they added their whole time to every gate. The parallel group's bare `wait` below reaps
# them before the late halves start, so they never run beside the timeout-sensitive late tests;
# the serial branch waits for them before its loop. report_repo_checks prints their results where
# the block used to print them, after the part results, in the same order.
repo_pid=""
if [ -z "$only" ] || [ "$only" = repo ]; then
  if [ -n "$gate_lock" ]; then run_repo_checks {gate_lock}>&- & else run_repo_checks & fi
  repo_pid=$!
fi
if [ "${CHECK_PARALLEL:-1}" = 0 ]; then
  # Serial means serial: the repo checks finish before web_full's timed tests start.
  [ -n "$repo_pid" ] && wait "$repo_pid" 2>/dev/null
  for part in "${selected[@]}"; do
    fn="${part}_full"; [ "$mode" = staged ] && fn="${part}_fast"
    run_step "$part" "$fn"
  done
else
  # Runs a part's first half, then every selected part whose <name>_after names it.
  run_chain() {
    local part="$1" fn next var
    if split_part "$part"; then fn="${part}_early"
    else fn="${part}_full"; [ "$mode" = staged ] && fn="${part}_fast"; fi
    run_step "$part" "$fn"
    for next in "${selected[@]}"; do
      var="${next}_after"
      if [ "${!var:-}" = "$part" ]; then run_chain "$next"; fi
    done
  }
  for part in "${selected[@]}"; do
    var="${part}_after"
    # A part that waits on a selected part runs in that part's chain, not on its own.
    if [ -n "${!var:-}" ] && [[ " ${selected[*]} " == *" ${!var} "* ]]; then continue; fi
    run_chain "$part" &
  done
  wait
  for part in "${selected[@]}"; do
    # A skipped early half means the whole part is skipped, so the late half does not run either.
    if split_part "$part" && [ "$(cat "$work/$part.rc" 2>/dev/null)" = 0 ] \
      && ! grep -Eq "^check: ${part} skipped" "$work/$part.log"; then
      run_step "$part" "${part}_late"
    fi
  done
fi

ran=(); failed=()
for part in "${selected[@]}"; do
  secs="$(cat "$work/$part.secs" 2>/dev/null || echo "?")"
  rc="$(cat "$work/$part.rc" 2>/dev/null || echo missing)"
  # A split part also names each half's seconds: "contract ok (358s; early 166s, late 192s)".
  steps="$(paste -sd, "$work/$part.steps" 2>/dev/null | sed 's/,/, /g')"
  case "$steps" in full\ *|fast\ *) steps="" ;; esac
  # CI uploads these as artifacts: the whole log of each part, not only the tail printed below.
  if [ -n "${CHECK_LOG_DIR:-}" ]; then
    mkdir -p "$CHECK_LOG_DIR" && cp "$work/$part.log" "$CHECK_LOG_DIR/$part.log" 2>/dev/null
  fi
  if [ "$rc" = 0 ]; then
    if grep -Eq "^check: ${part} skipped" "$work/$part.log"; then
      cat "$work/$part.log"; continue  # a skipped part did nothing, so it stays out of the PASS line
    fi
    echo "check: $part ok (${secs}s${steps:+; $steps})"
  else
    echo "check: $part FAILED (${secs}s${steps:+; $steps}, exit $rc) — last $TAIL_LINES lines:"
    tail -n "$TAIL_LINES" "$work/$part.log" 2>/dev/null
    failed+=("$part")
  fi
  ran+=("$part")
done

# The checks for the whole repository: always, unless one other part was asked for. They ran
# beside the parts above; this only prints their results, in the order they always printed.
if [ -z "$only" ] || [ "$only" = repo ]; then
  report_repo_checks
fi

if [ "${#ran[@]}" -eq 0 ]; then echo "check: nothing to run ($mode)"; exit 0; fi
total=$SECONDS
case "$mode" in changed) budget=$BUDGET_CHANGED ;; staged) budget=$BUDGET_STAGED ;; *) budget=$BUDGET_FULL ;; esac
if [ "$total" -gt "$budget" ]; then
  echo "check: SLOW ($mode took ${total}s; the budget is ${budget}s). The slowest step is in the lines above."
  echo "       Make it faster by caching, by splitting a crate or package so less is rebuilt, or by asking the"
  echo "       owner to move a slow suite to the nightly job. Never by removing or skipping a test. Report it in your handoff."
fi
if [ "${#failed[@]}" -gt 0 ]; then echo "check: FAIL (${failed[*]}; $mode; ${total}s)"; exit 1; fi
echo "check: PASS (${ran[*]}; $mode; ${total}s)"
