#!/usr/bin/env bash
# Regenerates the committed WebAssembly outputs for the crates under wasm/, one folder each under
# apps/web/src/generated/: the .js glue, its .d.ts files, the .wasm binary and, where a crate needs
# JavaScript of its own, snippets/.
#   doc-codec    the document codec
#   sheet-calc   the sheet formula engine, for a Web Worker
#   sheet-text   the text of sheet formulas, for the page, without the engine
# The wasm-bindgen-cli version is pinned by wasm/Cargo.lock and installed (once) under
# ~/.cache/achilles-wasm-bindgen/<version>. The Rust build remaps machine paths away, so the
# output is byte-for-byte reproducible from any checkout. No wasm-opt runs.
#
#   scripts/gen-wasm.sh             build and write into apps/web/src/generated/
#   scripts/gen-wasm.sh --check     build into a temp dir and fail if the committed output differs
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
repo="$PWD"

mode="${1:-}"
case "$mode" in
  ""|--check) ;;
  *) echo "usage: scripts/gen-wasm.sh [--check]" >&2; exit 2 ;;
esac

version="$(awk '
  /^\[\[package\]\]/ { name = "" }
  /^name = / { gsub(/"/, "", $3); name = $3 }
  /^version = / && name == "wasm-bindgen" { gsub(/"/, "", $3); print $3; exit }
' wasm/Cargo.lock)"
[ -n "$version" ] || { echo "gen-wasm: no wasm-bindgen version found in wasm/Cargo.lock" >&2; exit 1; }

root="${WASM_BINDGEN_ROOT:-$HOME/.cache/achilles-wasm-bindgen/$version}"
bin="$root/bin/wasm-bindgen"
installed=""
if [ -x "$bin" ]; then installed="$("$bin" --version 2>/dev/null || true)"; fi
if [ "$installed" != "wasm-bindgen $version" ]; then
  cargo install --quiet wasm-bindgen-cli --version "$version" --locked --root "$root"
fi

if [ -n "${CARGO_TARGET_DIR:-}" ]; then
  wasm_target="$CARGO_TARGET_DIR/wasm"
else
  wasm_target="$repo/wasm/target"
fi
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
rustup_home="${RUSTUP_HOME:-$HOME/.rustup}"
# Cargo hashes the absolute path of a path dependency outside the wasm workspace (crates/) into
# crate metadata and symbol names, which --remap-path-prefix does not reach: a build from another
# checkout path gave other bytes. Every machine builds through this one fixed path instead, under a
# lock because two checkouts would race on the link.
build_root=/tmp/achilles-wasm-build
exec {build_lock}>"$build_root.lock"
flock "$build_lock"
if [ -e "$build_root" ] && [ ! -L "$build_root" ]; then
  echo "gen-wasm: $build_root exists and is not a symbolic link; remove it" >&2; exit 1
fi
ln -sfn "$repo" "$build_root"
remaps="--remap-path-prefix=$build_root=/achilles --remap-path-prefix=$repo=/achilles --remap-path-prefix=$cargo_home=/cargo --remap-path-prefix=$rustup_home=/rustup"
# Inherited flags (target-cpu and the like) would change the bytes, so only the remaps are passed.
unset CARGO_ENCODED_RUSTFLAGS CARGO_BUILD_RUSTFLAGS
export RUSTFLAGS="$remaps"

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

outputs=(doc-codec sheet-calc sheet-text)
# Each crate is built alone, so that the features one needs do not change another's bytes.
for output in "${outputs[@]}"; do
  name="${output//-/_}"
  CARGO_TARGET_DIR="$wasm_target" cargo build --quiet \
    --manifest-path "$build_root/wasm/Cargo.toml" -p "achilles-$output-wasm" \
    --release --locked --target wasm32-unknown-unknown
  extra=()
  # The page makes a new instance after a trap.
  if [ "$output" = sheet-text ]; then extra=(--experimental-reset-state-function); fi
  "$bin" --target web --out-dir "$stage/$output" --out-name "$name" "${extra[@]}" \
    "$wasm_target/wasm32-unknown-unknown/release/achilles_${name}_wasm.wasm"
done

# The lint-disable banners would trip the suppression ratchet and the acceptance test.
while IFS= read -r -d '' f; do
  sed -i '/\/\* tslint:disable \*\//d; /\/\* eslint-disable \*\//d' "$f"
done < <(find "$stage" -type f \( -name '*.js' -o -name '*.d.ts' \) -print0)

generated="$repo/apps/web/src/generated"
rel_files() { (cd "$1" && find . -type f | LC_ALL=C sort); }

if [ "$mode" = --check ]; then
  differ=()
  for output in "${outputs[@]}"; do
    out_dir="$generated/$output"
    if [ ! -d "$out_dir" ]; then
      differ+=("$output (committed output is missing)")
      continue
    fi
    staged_list="$(rel_files "$stage/$output")"
    committed_list="$(rel_files "$out_dir")"
    while IFS= read -r rel; do
      [ -n "$rel" ] && differ+=("$output/${rel#./}")
    done < <(comm -3 <(printf '%s\n' "$staged_list") <(printf '%s\n' "$committed_list") | tr -d '\t')
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      [ -f "$out_dir/$rel" ] || continue
      cmp -s "$stage/$output/$rel" "$out_dir/$rel" || differ+=("$output/${rel#./}")
    done <<<"$staged_list"
  done
  if [ "${#differ[@]}" -gt 0 ]; then
    echo "wasm: the committed WebAssembly output is stale; these files differ:"
    printf '  %s\n' "${differ[@]}"
    # The toolchain and the fresh build, so a mismatch on another machine can be compared byte for byte.
    echo "  built with $(rustc --version) and $("$bin" --version); fresh sha256:"
    (cd "$stage" && find . -type f | LC_ALL=C sort | xargs sha256sum --) | sed 's/^/    /'
    if [ -n "${CHECK_LOG_DIR:-}" ]; then
      mkdir -p "$CHECK_LOG_DIR/wasm-fresh" && cp -r "$stage"/. "$CHECK_LOG_DIR/wasm-fresh/"
      echo "  the fresh build is in $CHECK_LOG_DIR/wasm-fresh"
    fi
    echo "Run scripts/gen-wasm.sh and commit the result."
    exit 1
  fi
  echo "gen-wasm: committed output is up to date"
else
  for output in "${outputs[@]}"; do
    out_dir="$generated/$output"
    mkdir -p "$out_dir"
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      mkdir -p "$out_dir/$(dirname "$rel")"
      cp "$stage/$output/$rel" "$out_dir/$rel"
    done < <(rel_files "$stage/$output")
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      [ -f "$stage/$output/$rel" ] || rm -f "$out_dir/$rel"
    done < <(rel_files "$out_dir")
    find "$out_dir" -mindepth 1 -type d -empty -delete
    echo "gen-wasm: wrote $out_dir"
  done
fi
