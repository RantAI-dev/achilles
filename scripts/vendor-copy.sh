#!/usr/bin/env bash
# Proves that every copy in vendor/ is upstream's code plus our patch files, and nothing else. It
# takes the patches off in a temporary folder and compares each file with the hash list of upstream.
# It needs no network. vendor/README.md describes the files it reads.
#
#   scripts/vendor-copy.sh                          check every copy
#   scripts/vendor-copy.sh --write COPY FOLDER      write vendor/sources/COPY.sha256 from FOLDER, a
#                                                   checkout of upstream at the described commit
#
# The files of a copy are the ones git would commit, so a file that .gitignore hides reads as missing
# here too, not only in CI.
set -uo pipefail
export LC_ALL=C
here="$(cd "$(dirname "$0")" && pwd)"
write="" from=""
if [ "$#" -eq 3 ] && [ "$1" = --write ] && [ -d "$3" ]; then write="$2"; from="$(cd "$3" && pwd)"
elif [ "$#" -ne 0 ]; then echo "usage: scripts/vendor-copy.sh [--write COPY UPSTREAM_FOLDER]" >&2; exit 2; fi
cd "$(git rev-parse --show-toplevel)" || exit 2
root="$PWD"

fail=0
bad() { echo "vendor: $*"; fail=1; }

records="$(bun "$here/lib/vendor-sources.mjs" vendor/sources)" || { printf '%s\n' "$records"; exit 1; }
# field <copy> <field>: its values, one per line
field() { awk -F '\t' -v c="$1" -v f="$2" '$1 == c && $2 == f { print $3 }' <<<"$records"; }
declare -A described=() present=() told=() broken=()
while IFS=$'\t' read -r copy _; do [ -n "$copy" ] && described["$copy"]=1; done <<<"$records"

work="$(mktemp -d)" || exit 2
trap 'rm -rf "$work"' EXIT

write_list() {
  local copy="$1" from="$2" out="vendor/sources/$1.sha256" f p skip
  local -a left_out=()
  [ -n "${described[$copy]:-}" ] || { bad "vendor/sources/$copy.toml is missing; describe the copy first"; return; }
  mapfile -t left_out < <(field "$copy" left_out)
  for p in "${left_out[@]}"; do
    [ -e "$from/$p" ] || bad "vendor/sources/$copy.toml leaves out $p, which upstream does not have"
  done
  : >"$work/upstream"
  while IFS= read -r -d '' f; do
    skip=0
    for p in "${left_out[@]}"; do case "$f" in "$p"|"$p"/*) skip=1; break ;; esac; done
    [ "$skip" = 1 ] && continue
    [ -L "$from/$f" ] && { bad "upstream's $f is a symbolic link; name it in left_out"; continue; }
    printf '%s\0' "$f" >>"$work/upstream"
  done < <(cd "$from" && find . -name .git -prune -o \( -type f -o -type l \) -printf '%P\0' | sort -z)
  [ -s "$work/upstream" ] || bad "$from has no file to copy"
  [ "$fail" = 0 ] || return
  (cd "$from" && xargs -0 sha256sum -- <"$work/upstream") >"$work/list" || { bad "cannot read $from"; return; }
  cp "$work/list" "$out" && echo "vendor: wrote $out ($(wc -l <"$out") files)"
}

take_off() ( # take_off <folder> <patch>: a hook's GIT_DIR or a user's git config must not change the result
  # shellcheck disable=SC2046 # one name per word is the point
  unset $(git rev-parse --local-env-vars)
  GIT_CEILING_DIRECTORIES="$work" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$1" apply -R --whitespace=nowarn "$root/$2" 2>&1
)

files_seen=0 patches_seen=0
check_copy() {
  local copy="$1" tree="$work/copies/$1" list="vendor/sources/$1.sha256" patch f err
  local -a patches=()
  [ -s "$list" ] || { bad "$list is missing; write it with scripts/vendor-copy.sh --write $copy UPSTREAM_FOLDER"; return; }
  mkdir -p "$tree"
  (cd "vendor/$copy" && xargs -0 cp --parents -t "$tree" --) <"$work/$copy.files" || { bad "cannot read vendor/$copy"; return; }
  mapfile -t patches < <(find "vendor/patches/$copy" -name '*.patch' 2>/dev/null | sort -r)
  for patch in "${patches[@]}"; do
    err="$(take_off "$tree" "$patch")" || { bad "$patch does not come off: $(head -n 1 <<<"$err")"; return; }
  done
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    [ -f "$tree/$f" ] || bad "vendor/$copy/$f is named in added, but it is not there"
    rm -f "$tree/$f"
  done < <(field "$copy" added)
  (cd "$tree" && find . -type f -printf '%P\0' | xargs -0 -r sha256sum --) >"$work/$copy.now"
  # A sha256sum line is 64 characters of hash, two of separator, and the path.
  awk -v dir="vendor/$copy/" '
    { hash = substr($0, 1, 64); path = substr($0, 67) }
    FILENAME == ARGV[1] { want[path] = hash; next }
    !(path in want) { print dir path " is not in the hash list of upstream, not in a patch and not named in added"; next }
    { if (want[path] != hash) print dir path " is not as upstream has it, and no patch explains the change"; delete want[path] }
    END { for (path in want) print dir path " is missing" }
  ' "$list" "$work/$copy.now" | sort >"$work/$copy.faults"
  while IFS= read -r f; do bad "$f"; done <"$work/$copy.faults"
  files_seen=$((files_seen + $(wc -l <"$work/$copy.now")))
  patches_seen=$((patches_seen + ${#patches[@]}))
}

if [ -n "$write" ]; then write_list "$write" "$from"; exit "$fail"; fi

git ls-files -z --cached --others --exclude-standard -- vendor | sort -zu >"$work/tracked" \
  || { echo "vendor: git cannot list vendor/"; exit 1; }
while IFS= read -r -d '' f; do
  [ -e "$f" ] || [ -L "$f" ] || continue # deleted, but still in the index
  rest="${f#vendor/}"; copy="${rest%%/*}"
  case "$rest" in
    README.md|rustfmt.toml|sources/*|patches/*) continue ;;
    */*) ;;
    *) bad "$f belongs to no copy"; continue ;;
  esac
  if [ -z "${described[$copy]:-}" ]; then
    [ -n "${told[$copy]:-}" ] || bad "vendor/$copy has no description; add vendor/sources/$copy.toml"
    told["$copy"]=1; continue
  fi
  present["$copy"]=1
  if [ -L "$f" ] || [ ! -f "$f" ]; then bad "$f is not a regular file"; broken["$copy"]=1; continue; fi
  printf '%s\0' "${rest#*/}" >>"$work/$copy.files"
done <"$work/tracked"

while IFS= read -r copy; do
  [ -n "$copy" ] || continue
  if [ -z "${present[$copy]:-}" ]; then bad "vendor/sources/$copy.toml describes vendor/$copy, which is not there"
  elif [ -z "${broken[$copy]:-}" ]; then check_copy "$copy"; fi
done < <(printf '%s\n' "${!described[@]}" | sort)

[ "$fail" = 0 ] || exit 1
if [ "${#described[@]}" -eq 0 ]; then echo "vendor: there is no copy in vendor/"
else echo "vendor: ok (${#described[@]} copies, $files_seen files, $patches_seen patches)"; fi
