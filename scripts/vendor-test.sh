#!/usr/bin/env bash
# Runs the tests of the copies in vendor/ whose description (vendor/sources/<copy>.toml) says
# tests = true, each in its own workspace. A copy that is off prints its reason. Then it runs our
# adapter on top of them with the official test streams. A failure does not stop the next one, and
# the script fails at the end.
#
#   scripts/vendor-test.sh                every copy (normally through: scripts/check.sh --part vendor)
#   scripts/vendor-test.sh --workspaces   print the workspace and target directory of each copy with
#                                         tests, for the Rust cache in .github/workflows/ci.yml
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$(git rev-parse --show-toplevel)" || exit 2
root="$PWD"
case "${1:-}" in
  ""|--workspaces) ;;
  *) echo "usage: scripts/vendor-test.sh [--workspaces]" >&2; exit 2 ;;
esac

records="$(bun "$here/lib/vendor-sources.mjs" vendor/sources)" || { printf '%s\n' "$records"; exit 1; }
field() { awk -F '\t' -v c="$1" -v f="$2" '$1 == c && $2 == f { print $3 }' <<<"$records"; }
mapfile -t copies < <(awk -F '\t' '$2 == "tests" { print $1 }' <<<"$records")

if [ "${1:-}" = --workspaces ]; then
  for copy in "${copies[@]}"; do
    [ "$(field "$copy" tests)" = true ] && echo "vendor/$copy -> ../../target/vendor/$copy"
  done
  exit 0
fi
[ "${#copies[@]}" -gt 0 ] || { echo "vendor-test: there is no copy in vendor/, so nothing to test"; exit 0; }

# A directory for each copy: two copies may hold crates of the same name.
target="$(realpath -m "${CARGO_TARGET_DIR:-$root/target}")/vendor"
# Overflow checks are set because a copy's own manifest could turn them off.
export CARGO_PROFILE_DEV_OVERFLOW_CHECKS=true CARGO_PROFILE_TEST_OVERFLOW_CHECKS=true
log="$(mktemp)" || exit 2
trap 'rm -f "$log"' EXIT
failed=()
for copy in "${copies[@]}"; do
  if [ "$(field "$copy" tests)" != true ]; then
    echo "vendor-test: $copy is off: $(field "$copy" reason)"; continue
  fi
  features="$(field "$copy" features | paste -sd,)"
  # A codec without optimisation takes minutes for its tests. Other code spends them on the build.
  opt=3; [ "$(field "$copy" optimise)" = false ] && opt=0
  start=$SECONDS
  if (cd "vendor/$copy" && CARGO_TARGET_DIR="$target/$copy" CARGO_PROFILE_DEV_OPT_LEVEL="$opt" \
      cargo test --locked --workspace ${features:+--features "$features"}) >"$log" 2>&1; then
    echo "vendor-test: $copy ok ($((SECONDS - start))s)"
  else
    cat "$log"; echo "vendor-test: $copy FAILED ($((SECONDS - start))s)"; failed+=("$copy")
  fi
done
start=$SECONDS
if { scripts/media-vectors.sh \
    && cargo test --locked -p achilles-media-codecs --features official-vectors; } >"$log" 2>&1; then
  echo "vendor-test: achilles-media-codecs ok ($((SECONDS - start))s)"
else
  cat "$log"; echo "vendor-test: achilles-media-codecs FAILED ($((SECONDS - start))s)"
  failed+=(achilles-media-codecs)
fi
[ "${#failed[@]}" -eq 0 ] || { echo "vendor-test: FAIL (${failed[*]})"; exit 1; }
