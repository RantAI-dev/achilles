# shellcheck shell=bash
# Helpers for scripts/check.sh about the cargo target directory, kept apart so
# tests/scripts/target_dir_test.sh can source them.
#
# cargo fingerprints a workspace member by its path relative to the workspace, so two checkouts
# (worktrees) that share one CARGO_TARGET_DIR reuse each other's test binaries. A binary keeps the
# CARGO_MANIFEST_DIR of the checkout that built it; once that worktree is removed, tests that read
# files through env!("CARGO_MANIFEST_DIR") fail with NotFound in a crate nobody touched.

# The file in the target directory that names the checkout that last ran the gate there.
target_dir_owner_file() { printf '%s/.achilles-checkout' "$1"; }

# target_dir_claim <target dir> <checkout>: when another checkout ran the gate in <target dir> last,
# touches every source file in <checkout>/crates that reads CARGO_MANIFEST_DIR, so cargo rebuilds
# those crates with this checkout's path, and says so. Then records <checkout> as the owner.
target_dir_claim() {
  local target="$1" checkout="$2" owner prev files
  owner="$(target_dir_owner_file "$target")"
  mkdir -p "$target" || return 1
  prev="$(cat "$owner" 2>/dev/null || true)"
  if [ -n "$prev" ] && [ "$prev" != "$checkout" ]; then
    files="$(grep -rlE --include='*.rs' 'env!\("CARGO_MANIFEST_DIR"\)' "$checkout/crates" 2>/dev/null || true)"
    if [ -n "$files" ]; then
      # One name per line; paths in this repository have no newlines.
      while IFS= read -r f; do touch "$f"; done <<<"$files"
    fi
    echo "check: $target was last used by $prev; rebuilding the $(grep -c . <<<"$files") files that read CARGO_MANIFEST_DIR"
  fi
  printf '%s\n' "$checkout" >"$owner"
}
