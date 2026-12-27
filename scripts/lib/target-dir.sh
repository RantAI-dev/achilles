# shellcheck shell=bash
# Helpers for scripts/check.sh about the cargo target directory, kept apart so
# tests/scripts/target_dir_test.sh can source them.
#
# cargo fingerprints a workspace member by its path relative to the workspace, so two checkouts
# (worktrees) that share one CARGO_TARGET_DIR reuse each other's test binaries whenever this
# checkout's sources are older than the last build. The reused binary runs the other checkout's code,
# so a real failure can pass, and it keeps the other checkout's CARGO_MANIFEST_DIR, so a test that
# reads files through it fails with NotFound once that worktree is removed.

# The file in the target directory that names the checkout that last ran the gate there.
target_dir_owner_file() { printf '%s/.achilles-checkout' "$1"; }

# target_dir_claim <target dir> <checkout>: when another checkout ran the gate in <target dir> last,
# touches every .rs file in <checkout>/crates and <checkout>/vendor, so cargo rebuilds every workspace
# crate and every copied crate it uses from this checkout's sources, and says so. Then records
# <checkout> as the owner. Dependencies from the registry stay cached.
target_dir_claim() {
  local target="$1" checkout="$2" owner prev count
  owner="$(target_dir_owner_file "$target")"
  mkdir -p "$target" || return 1
  prev="$(cat "$owner" 2>/dev/null || true)"
  if [ -n "$prev" ] && [ "$prev" != "$checkout" ]; then
    count="$(find "$checkout/crates" "$checkout/vendor" -name '*.rs' -type f 2>/dev/null | wc -l)"
    find "$checkout/crates" "$checkout/vendor" -name '*.rs' -type f -exec touch {} + 2>/dev/null
    echo "check: $target was last used by $prev; rebuilding the workspace and copied crates ($count .rs files touched)"
  fi
  printf '%s\n' "$checkout" >"$owner"
}
