#!/usr/bin/env bash
# Downloads the official VP8 and Opus test streams and checks each file against
# scripts/media-vectors.sha256. Does nothing when all of them are there and right. They are not in
# the repository because neither download carries a licence that lets us publish them.
#
#   scripts/media-vectors.sh       fill ~/.cache/achilles-media-vectors, or ACHILLES_MEDIA_VECTORS
#
#   vp8/<name>.ivf, <name>.ivf.md5       a stream, and the MD5 of each picture it shows
#   opus/testvectorNN.bit                a stream
#   opus/testvectorNN.dec, NNm.dec       its expected sound; a decoder may match either
#
# A download that fails after three tries, or a file with another hash, fails the script, and no such
# file is left in the folder. Tests set MEDIA_VECTORS_VP8_URL, MEDIA_VECTORS_OPUS_URL and
# MEDIA_VECTORS_WAIT (seconds between tries).
set -uo pipefail
export LC_ALL=C
list="$(cd "$(dirname "$0")" && pwd)/media-vectors.sha256"
dir="${ACHILLES_MEDIA_VECTORS:-$HOME/.cache/achilles-media-vectors}"
vp8_url="${MEDIA_VECTORS_VP8_URL:-https://storage.googleapis.com/downloads.webmproject.org/test_data/libvpx}"
opus_url="${MEDIA_VECTORS_OPUS_URL:-https://opus-codec.org/static/testvectors}"
archive=opus_testvectors-rfc8251.tar.gz
wait_secs="${MEDIA_VECTORS_WAIT:-5}"

mkdir -p "$dir" || { echo "media-vectors: cannot make $dir"; exit 1; }
dir="$(cd "$dir" && pwd)"
# Inside the folder, so that a checked file moves into place in one step.
stage="$(mktemp -d "$dir/.download.XXXXXX")" || exit 1
trap 'rm -rf "$stage"' EXIT
if ! grep "  $archive\$" "$list" >"$stage/archive.sha256" || ! grep -v "  $archive\$" "$list" >"$stage/files.sha256"; then
  echo "media-vectors: $list cannot be read, or does not list the streams and $archive"; exit 1
fi
# A path outside the two folders would be checked there and never downloaded.
if grep -qvE '^[0-9a-f]{64}  (vp8|opus)/[A-Za-z0-9_][A-Za-z0-9_.-]*$' "$stage/files.sha256"; then
  echo "media-vectors: $list names a file that is not directly in vp8/ or opus/"; exit 1
fi

# wrong_files <folder>: the listed files that are missing there or have another hash
wrong_files() { (cd "$1" && sha256sum -c --quiet "$stage/files.sha256" 2>/dev/null) | sed -n 's/: FAILED.*$//p'; }
fetch() { # fetch <curl args>: a stalled transfer ends after 30 seconds
  curl --fail --silent --show-error --location --connect-timeout 20 --speed-limit 1000 --speed-time 30 --max-time 300 "$@" 2>>"$stage/errors"
}

mapfile -t todo < <(wrong_files "$dir")
for try in 1 2 3; do
  [ "${#todo[@]}" -gt 0 ] || break
  [ "$try" -gt 1 ] && sleep "$wait_secs"
  rm -rf "$stage/new"; mkdir -p "$stage/new/vp8" "$stage/new/opus"
  : >"$stage/errors"; : >"$stage/curl"; faults=(); want_opus=0
  for f in "${todo[@]}"; do
    case "$f" in
      vp8/*) printf 'url = "%s/%s"\noutput = "%s/new/%s"\n' "$vp8_url" "${f#vp8/}" "$stage" "$f" >>"$stage/curl" ;;
      opus/*) want_opus=1 ;;
    esac
  done
  [ -s "$stage/curl" ] && fetch --parallel --parallel-max 8 --config "$stage/curl"
  if [ "$want_opus" = 1 ]; then
    if ! fetch --output "$stage/$archive" "$opus_url/$archive"; then faults+=("cannot download $opus_url/$archive")
    elif ! (cd "$stage" && sha256sum -c --quiet archive.sha256 >/dev/null 2>&1); then faults+=("$archive has the wrong hash")
    elif ! tar -xzf "$stage/$archive" --strip-components=1 -C "$stage/new/opus"; then faults+=("$archive cannot be unpacked"); fi
    rm -f "$stage/$archive"
  fi
  wrong_files "$stage/new" >"$stage/wrong"
  for f in "${todo[@]}"; do
    if ! grep -qxF -- "$f" "$stage/wrong"; then mkdir -p "$dir/${f%/*}" && mv -f "$stage/new/$f" "$dir/$f"
    elif [ -e "$stage/new/$f" ]; then faults+=("$f has the wrong hash")
    elif [ "${f%%/*}" = vp8 ]; then faults+=("cannot download $vp8_url/${f#vp8/}"); fi
  done
  mapfile -t todo < <(wrong_files "$dir")
done
if [ "${#todo[@]}" -gt 0 ]; then
  [ "${#faults[@]}" -eq 0 ] || printf 'media-vectors: %s\n' "${faults[@]}"
  sort -u "$stage/errors" | head -n 5
  for f in "${todo[@]}"; do rm -f "$dir/$f"; done
  echo "media-vectors: FAIL (${#todo[@]} files are missing in $dir)"
  exit 1
fi
# The last word is sha256sum's own exit status: an error it reports in another way must not pass.
(cd "$dir" && sha256sum -c --status "$stage/files.sha256") || { echo "media-vectors: cannot check $dir"; exit 1; }
echo "media-vectors: ok ($(wc -l <"$stage/files.sha256") files in $dir)"
