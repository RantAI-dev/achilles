#!/usr/bin/env bash
# Tests for scripts/vendor-copy.sh, run against throwaway git repositories: a copy that is upstream
# plus its patches passes, and each way a copy can drift from that fails with one line that names the
# file. VENDOR_COPY names another script to test, which is how the mutation check shows that a
# loosened rule fails these cases.
#
#   tests/scripts/vendor_copy_test.sh      exit 0 when every case passes
set -uo pipefail
# A pre-commit hook exports GIT_DIR; the scratch repositories below must not inherit it.
# shellcheck disable=SC2046 # each name is its own argument to unset
unset $(git rev-parse --local-env-vars) GIT_PREFIX
here="$(cd "$(dirname "$0")" && pwd)"
script="${VENDOR_COPY:-$here/../../scripts/vendor-copy.sh}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}

# Upstream: two source files, a manifest, and a folder we leave out.
up="$work/upstream"
mkdir -p "$up/src" "$up/fuzz" "$up/.git"
printf '[package]\nname = "codec"\n' >"$up/Cargo.toml"
printf 'one\ntwo\nthree\n' >"$up/src/lib.rs"
printf 'table\n' >"$up/src/a table.rs"
printf 'fuzz\n' >"$up/fuzz/main.rs"
printf 'ref\n' >"$up/.git/HEAD"

describe() { # describe <repo> <copy> [sed expression]: a valid description, then the edit
  sed -e "${3:-}" >"$1/vendor/sources/$2.toml" <<'TOML'
upstream = "https://example.invalid/codec"
commit = "0123456789abcdef0123456789abcdef01234567"
version = "1.2.3"
licence = "MIT"
left_out = ["fuzz"]
added = ["Cargo.lock"]
tests = true
security = "https://example.invalid/codec/security"
TOML
}
run() { (cd "$1" && shift && bash "$script" "$@" 2>&1); }

none="$work/none"
mkdir -p "$none/vendor"
git -C "$none" init -q
printf 'readme\n' >"$none/vendor/README.md"
printf 'x = 1\n' >"$none/vendor/rustfmt.toml"
out="$(run "$none")"; rc=$?
check "no copy at all passes" 0 "$rc"
check "no copy at all says so" "vendor: there is no copy in vendor/" "$out"

# The good case: the copy, a file of ours, and two patches on the same lines, so that the order in
# which they come off matters. They are made with the command in vendor/README.md.
base="$work/base"
cp -a "$none" "$base"
git -C "$base" config user.name t; git -C "$base" config user.email t@example.invalid
git -C "$base" config commit.gpgsign false; git -C "$base" config core.hooksPath /dev/null
mkdir -p "$base/vendor/sources" "$base/vendor/patches/codec" "$base/vendor/codec"
cp -R "$up/src" "$up/Cargo.toml" "$base/vendor/codec/"
printf 'lock\n' >"$base/vendor/codec/Cargo.lock"
describe "$base" codec
out="$(run "$base" --write codec "$up")"; rc=$?
check "--write passes" 0 "$rc"
check "--write lists the three copied files, not .git and not what is left out" \
  "Cargo.toml src/a table.rs src/lib.rs" "$(cut -c 67- "$base/vendor/sources/codec.sha256" | paste -sd' ')"
git -C "$base" add -A; git -C "$base" commit -qm copy
patch_copy() { # patch_copy <name>
  git -C "$base" diff --relative=vendor/codec/ -- vendor/codec >"$base/vendor/patches/codec/$1"
  git -C "$base" add -A; git -C "$base" commit -qm "$1"
}
sed -i 's/two/2/' "$base/vendor/codec/src/lib.rs"; patch_copy 0001-number.patch
sed -i 's/^2$/2.0/' "$base/vendor/codec/src/lib.rs"
printf 'new\n' >"$base/vendor/codec/src/new.rs"; git -C "$base" add -N vendor/codec/src/new.rs
patch_copy 0002-float.patch
out="$(run "$base")"; rc=$?
check "upstream plus patches passes" 0 "$rc"
check "upstream plus patches is counted" "vendor: ok (1 copies, 3 files, 2 patches)" "$out"
# A hook sets the git variables of the repository, and a user's git config may rewrite line ends.
# Neither may reach the patches, which come off in another folder.
printf '[core]\n\tautocrlf = true\n' >"$work/gitconfig"
out="$(cd "$base" && GIT_DIR="$base/.git" GIT_WORK_TREE="$base" GIT_INDEX_FILE="$base/.git/index" bash "$script" 2>&1)"; rc=$?
check "it passes under a hook's git variables" "0 " "$rc $(grep -v '^vendor: ok' <<<"$out")"
out="$(cd "$base" && GIT_CONFIG_GLOBAL="$work/gitconfig" bash "$script" 2>&1)"; rc=$?
check "it passes under a git config that changes line ends" "0 " "$rc $(grep -v '^vendor: ok' <<<"$out")"

i=0
fails() { # fails <name> <text the output must hold> <shell code, run in a copy of the good repository>
  local fix out rc
  i=$((i + 1)); fix="$work/case-$i"
  cp -a "$base" "$fix"
  (cd "$fix" && eval "$3") || { echo "FAIL [$1] the case could not be set up"; failures=$((failures + 1)); }
  out="$(run "$fix")"; rc=$?
  check "$1: fails" 1 "$rc"
  check "$1: one line" 1 "$(grep -c . <<<"$out")"
  if grep -qF -- "$2" <<<"$out"; then passed=$((passed + 1))
  else echo "FAIL [$1] the output does not say '$2':"; echo "    $out"; failures=$((failures + 1)); fi
}
fails "a changed byte" "vendor/codec/src/a table.rs is not as upstream has it" \
  "printf 'tablE\n' >'vendor/codec/src/a table.rs'"
fails "a missing file" "vendor/codec/Cargo.toml is missing" "rm vendor/codec/Cargo.toml"
fails "a file .gitignore hides" "vendor/codec/Cargo.toml is missing" \
  "git rm -q --cached vendor/codec/Cargo.toml && echo Cargo.toml >.gitignore"
fails "an extra file" "vendor/codec/src/extra.rs is not in the hash list" "echo x >vendor/codec/src/extra.rs"
fails "an added file that is gone" "vendor/codec/Cargo.lock is named in added" "rm vendor/codec/Cargo.lock"
fails "a patch that does not come off" "vendor/patches/codec/0002-float.patch does not come off" \
  "sed -i 's/2.0/3.0/' vendor/codec/src/lib.rs"
fails "a patch file that is gone" "vendor/patches/codec/0001-number.patch does not come off" \
  "rm vendor/patches/codec/0002-float.patch"
fails "a symbolic link" "vendor/codec/Cargo.toml is not a regular file" \
  "mv vendor/codec/Cargo.toml m && ln -s ../../m vendor/codec/Cargo.toml"
fails "a folder without a description" "vendor/other has no description" \
  "mkdir vendor/other && echo x >vendor/other/a.rs && echo x >vendor/other/b.rs"
fails "a file outside every copy" "vendor/loose.rs belongs to no copy" "echo x >vendor/loose.rs"
fails "a description without a folder" "vendor/sources/gone.toml describes vendor/gone" "describe . gone"
fails "a copy without a hash list" "vendor/sources/codec.sha256 is missing" "rm vendor/sources/codec.sha256"
fails "tests off without a reason" "vendor/sources/codec.toml: tests are off without a reason" \
  "describe . codec 's/^tests = true/tests = false/'"
fails "an unknown field" "vendor/sources/codec.toml: unknown field 'test'" \
  "describe . codec '1i test = false'"
fails "a missing field" "vendor/sources/codec.toml: security must be" "describe . codec '/^security/d'"
fails "a short commit" "vendor/sources/codec.toml: commit must be the full" \
  "describe . codec 's/^commit.*/commit = \"0123456\"/'"
fails "a description that is not TOML" "vendor/sources/codec.toml is not valid TOML" \
  "echo 'upstream =' >vendor/sources/codec.toml"

fix="$work/off"; cp -a "$base" "$fix"
describe "$fix" codec 's/^tests = true/tests = false\nreason = "needs a network"/'
run "$fix" >/dev/null; check "tests off with a reason passes" 0 "$?"

# --write: what it cannot copy faithfully it refuses, and the old list stays.
sum="$(sha256sum <"$base/vendor/sources/codec.sha256")"
describe "$fix" codec 's/"fuzz"/"fuzz", "docs"/'
out="$(run "$fix" --write codec "$up")"; rc=$?
check "--write with a left out path upstream lacks: fails" 1 "$rc"
check "--write with a left out path upstream lacks: names it" 1 "$(grep -c 'leaves out docs, which upstream does not have' <<<"$out")"
describe "$fix" codec; ln -s lib.rs "$up/src/link.rs"
out="$(run "$fix" --write codec "$up")"; rc=$?
check "--write with a link upstream: fails" 1 "$rc"
check "--write with a link upstream: names it" 1 "$(grep -c "upstream's src/link.rs is a symbolic link" <<<"$out")"
check "--write that failed leaves the old list" "$sum" "$(sha256sum <"$fix/vendor/sources/codec.sha256")"
run "$fix" --write nobody "$up" >/dev/null; check "--write for a copy without a description fails" 1 "$?"
run "$fix" --write codec >/dev/null; check "--write without a folder is a usage error" 2 "$?"

if [ "$failures" -gt 0 ]; then echo "vendor_copy_test: $failures failed, $passed passed"; exit 1; fi
echo "vendor_copy_test: $passed passed"
