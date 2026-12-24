#!/usr/bin/env bash
# Tests for scripts/media-vectors.sh against a local folder in place of the servers, with a hash list
# of its own. It never asks the real servers. MEDIA_VECTORS names another script to test, for the
# mutation check.
#
#   tests/scripts/media_vectors_test.sh      exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="${MEDIA_VECTORS:-$here/../../scripts/media-vectors.sh}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}

# The script reads the list beside it, so a copy of it in a folder of its own reads ours.
cp "$script" "$work/media-vectors.sh"
archive=opus_testvectors-rfc8251.tar.gz
mkdir -p "$work/server/vp8" "$work/server/opus" "$work/want/vp8" "$work/want/opus" "$work/pack/opus_newvectors" "$work/bin"
for f in a.ivf a.ivf.md5 b.ivf; do echo "vp8 $f" | tee "$work/server/vp8/$f" >"$work/want/vp8/$f"; done
for f in testvector01.bit testvector01.dec; do echo "opus $f" | tee "$work/pack/opus_newvectors/$f" >"$work/want/opus/$f"; done
echo "a note nobody listed" >"$work/pack/opus_newvectors/README"
tar -czf "$work/server/opus/$archive" -C "$work/pack" opus_newvectors
(cd "$work/want" && sha256sum vp8/* opus/*) >"$work/media-vectors.sha256"
(cd "$work/server/opus" && sha256sum "$archive") >>"$work/media-vectors.sha256"

# A curl that counts its calls and fails the first CURL_FAILS of them.
real_curl="$(command -v curl)"
cat >"$work/bin/curl" <<SH
#!/usr/bin/env bash
echo call >>"$work/calls"
[ "\$(wc -l <"$work/calls")" -gt "\${CURL_FAILS:-0}" ] || { echo "curl: the server is away" >&2; exit 7; }
exec "$real_curl" "\$@"
SH
chmod +x "$work/bin/curl"
run() { # run <folder> <server folder>
  : >"$work/calls"
  PATH="$work/bin:$PATH" ACHILLES_MEDIA_VECTORS="$1" MEDIA_VECTORS_VP8_URL="file://$2/vp8" \
    MEDIA_VECTORS_OPUS_URL="file://$2/opus" MEDIA_VECTORS_WAIT=0 bash "$work/media-vectors.sh" 2>&1
}
calls() { wc -l <"$work/calls" | tr -d ' '; }

out="$(run "$work/v" "$work/server")"; rc=$?
check "an empty folder is filled" 0 "$rc"
check "an empty folder is filled: ok line" "media-vectors: ok (5 files in $work/v)" "$out"
check "the folder holds the listed files and nothing else" "" "$(diff -r "$work/want" "$work/v" 2>&1)"
run "$work/v" "$work/nowhere" >/dev/null; rc=$?
check "a full folder passes without a server" 0 "$rc"
check "a full folder asks for nothing" 0 "$(calls)"

echo changed >"$work/v/vp8/a.ivf"
run "$work/v" "$work/server" >/dev/null; rc=$?
check "a changed file is downloaded again" 0 "$rc"
check "a changed file is right again" "vp8 a.ivf" "$(cat "$work/v/vp8/a.ivf")"
check "a changed VP8 file alone does not download the Opus archive" 1 "$(calls)"

CURL_FAILS=4 run "$work/retry" "$work/server" >/dev/null; rc=$?
check "a server that is away twice is asked a third time" 0 "$rc"

out="$(run "$work/away" "$work/nowhere")"; rc=$?
check "no server: fails" 1 "$rc"
check "no server: names a stream" 1 "$(grep -c "^media-vectors: cannot download file://$work/nowhere/vp8/a.ivf$" <<<"$out")"
check "no server: names the archive" 1 "$(grep -c "^media-vectors: cannot download file://$work/nowhere/opus/$archive$" <<<"$out")"
check "no server: two downloads in each of three tries" 6 "$(calls)"

cp -R "$work/server" "$work/bad"; echo other >"$work/bad/vp8/b.ivf"
echo stale >"$work/v/vp8/b.ivf"
out="$(run "$work/v" "$work/bad")"; rc=$?
check "a stream with another hash: fails" 1 "$rc"
check "a stream with another hash: names it" 1 "$(grep -c '^media-vectors: vp8/b.ivf has the wrong hash$' <<<"$out")"
check "a stream with another hash is not left in the folder" 0 "$(find "$work/v" -name b.ivf | grep -c .)"

cp -R "$work/server" "$work/badtar"; echo more >>"$work/pack/opus_newvectors/README"
tar -czf "$work/badtar/opus/$archive" -C "$work/pack" opus_newvectors
out="$(run "$work/tar" "$work/badtar")"; rc=$?
check "an archive with another hash: fails, although the streams in it are right" 1 "$rc"
check "an archive with another hash: names it" 1 "$(grep -c "^media-vectors: $archive has the wrong hash$" <<<"$out")"
check "an archive with another hash is not unpacked" 0 "$(find "$work/tar" -name '*.bit' | grep -c .)"

cp "$work/media-vectors.sha256" "$work/good.sha256"; echo outside >"$work/outside"
for path in ../outside vp8/../../outside other/x; do
  { cat "$work/good.sha256"; (cd "$work" && sha256sum outside | sed "s|outside|$path|"); } >"$work/media-vectors.sha256"
  out="$(run "$work/v" "$work/server")"; rc=$?
  check "the hash list names $path: fails" 1 "$rc"
  check "the hash list names $path: says so" 1 "$(grep -c 'not directly in vp8/ or opus/$' <<<"$out")"
done
: >"$work/media-vectors.sha256"
run "$work/v" "$work/server" >/dev/null; check "an empty hash list fails" 1 "$?"

# The real list: every stream has its expected result.
real="$here/../../scripts/media-vectors.sha256"
check "the list names 59 VP8 streams" 59 "$(grep -c '  vp8/.*\.ivf$' "$real")"
check "the list names the pictures of each" 59 "$(grep -c '  vp8/.*\.ivf\.md5$' "$real")"
check "the list names 12 Opus streams" 12 "$(grep -c '  opus/.*\.bit$' "$real")"
check "the list names both expected sounds of each" 24 "$(grep -c '  opus/.*\.dec$' "$real")"

if [ "$failures" -gt 0 ]; then echo "media_vectors_test: $failures failed, $passed passed"; exit 1; fi
echo "media_vectors_test: $passed passed"
