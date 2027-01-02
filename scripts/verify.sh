#!/usr/bin/env bash
# Runs the product and drives it the way a user would, and keeps what it saw. The gate
# (scripts/check.sh) says the code is well formed and its tests pass. This says the feature works
# when the product runs. Nobody reads the diff, so what this leaves behind is what a person looks at.
#
#   scripts/verify.sh [flow ...]   run every flow, or the named ones; what they saw goes to .evidence/
#   scripts/verify.sh --list       the flows this repository has
#   scripts/verify.sh --surface    what is configured: web, api, cli, none or TODO
#
# Exit 0: every flow passed and left evidence, or there is no flow yet and no feature on the map
# names one. 1: a flow failed, or passed and left nothing to look at (an empty file is nothing), or
# the map names a flow this script cannot find, or verify/findings.md lists something the verifier
# broke that nobody has settled. 2: the evidence folder is unsafe to empty, or it cannot be emptied,
# made or written. 3: nobody has configured this script yet. Once it is configured and
# runs in CI, CI keeps the evidence folder as an artifact of the pull request's run. Edit the
# CONFIGURE block for this repo and leave the rest alone.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

# ---- CONFIGURE ----------------------------------------------------------------------------------
# What a user of this product touches: web, api or cli. Write none for a library, whose tests are
# its proof: then this script has nothing to run and says so. TODO means nobody has decided yet.
SURFACE="TODO"
EVIDENCE_DIR="${EVIDENCE_DIR:-.evidence}"
BUDGET="${VERIFY_BUDGET:-600}"   # seconds, like the gate's; CI limits the job with timeout-minutes
TAIL_LINES="${VERIFY_TAIL:-60}"
# verify_flows prints this repository's flows, one path per line. verify_run gets the flows to run
# as its arguments. It starts the product if it has to, drives each flow, and writes what it saw
# under $EVIDENCE_DIR: a recording or a trace of the flow, a capture of each state the feature map
# lists, a transcript for a server or a command line. Examples (config snippets are in the
# guidelines repository under stacks/):
#   web       verify_flows() { ls verify/*.spec.ts 2>/dev/null; }
#             verify_run()   { bunx playwright test --config verify/playwright.config.ts "$@"; }
#   api, cli  verify_flows() { ls verify/*.sh 2>/dev/null; }
#             verify_run()   { local f; for f in "$@"; do bash "$f" >"$EVIDENCE_DIR/$(basename "$f" .sh).txt" 2>&1 || return 1; done; }
verify_flows() { :; }
verify_run()   { return 1; }
# -------------------------------------------------------------------------------------------------

if [ "${1:-}" = --surface ]; then echo "$SURFACE"; exit 0; fi
case "$SURFACE" in
  TODO) echo "verify: not configured. In the CONFIGURE block of scripts/verify.sh set SURFACE to web, api, cli or none, and define verify_flows and verify_run."; exit 3 ;;
  none) echo "verify: nothing to run (SURFACE=none: this repository has no running product; its tests are its proof)"; exit 0 ;;
  web|api|cli) ;;
  *) echo "verify: SURFACE is '$SURFACE'. Use web, api, cli or none." >&2; exit 2 ;;
esac
# The folder is emptied before every run, so it may hold nothing that cannot be made again.
refuse() { echo "verify: EVIDENCE_DIR $1. It is emptied before every run: use a folder like .evidence." >&2; exit 2; }
[[ "$EVIDENCE_DIR" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] && [[ "$EVIDENCE_DIR" != *..* ]] && [ "$EVIDENCE_DIR" != . ] \
  || refuse "must be a folder inside the repository"
[[ "/${EVIDENCE_DIR,,}/" != */.git/* ]] || refuse "is inside .git"
IFS=/ read -r -a parts <<<"$EVIDENCE_DIR"; part_path=""
for part in "${parts[@]}"; do
  part_path="${part_path:+$part_path/}$part"
  [ ! -L "$part_path" ] || refuse "goes through the symlink $part_path"
done
[ ! -e "$EVIDENCE_DIR" ] || [ -d "$EVIDENCE_DIR" ] || refuse "is a file, not a folder"
tracked="$(GIT_LITERAL_PATHSPECS=0 git ls-files -- ":(icase)$EVIDENCE_DIR")" || refuse "could not be checked for tracked files"
[ -z "$tracked" ] || refuse "holds files that git tracks"
gone="$(GIT_LITERAL_PATHSPECS=0 git diff --cached --no-renames --name-only --diff-filter=D -- ":(icase)$EVIDENCE_DIR")" \
  || refuse "could not be checked against the last commit"
[ -z "$gone" ] || refuse "holds files of the last commit"
# Every run leaves a MANIFEST.txt that starts with one of these two lines. A folder with other content
# and no such file was not made by this script.
if [ -d "$EVIDENCE_DIR" ]; then
  inside="$(ls -A "$EVIDENCE_DIR")" || refuse "cannot be read"
  made="$EVIDENCE_DIR/MANIFEST.txt"
  if [ -n "$inside" ]; then
    [ -f "$made" ] && [ ! -L "$made" ] \
      && head -n 1 "$made" | grep -qE '^(commit: ([0-9a-f]{4,64}|none)(\+uncommitted)?|result: not finished)$' \
      || refuse "is not empty and holds no MANIFEST.txt of this script"
  fi
fi

# What the verifier broke and no example decides: one "- " line each. It is not a flow, because nobody
# has said what the right outcome is, and a green run beside it would hide it.
findings="$(grep -E '^[-*] ' verify/findings.md 2>/dev/null || true)"
open="$(printf '%s' "$findings" | grep -c . || true)"
show_findings() {
  echo "verify: $open open finding(s) in verify/findings.md:"; printf '%s\n' "$findings" | sed 's/^/  /'
  echo "  The owner says what must happen. Then it becomes an example in the spec and a step in a flow, and its line goes."
}

all="$(verify_flows)"
if [ "${1:-}" = --list ]; then printf '%s\n' "$all" | grep . || echo "verify: no flows yet"; exit 0; fi
flows=("$@")
if [ "${#flows[@]}" -eq 0 ]; then mapfile -t flows < <(printf '%s\n' "$all" | grep . || true); fi
if [ "${#flows[@]}" -eq 0 ]; then
  named="$(scripts/feature-map.sh list 2>/dev/null | awk -F'\t' 'NF >= 3 && $3 != "none yet" && $3 != "no flow named"' | grep -c . || true)"
  [ "$named" -eq 0 ] || { echo "verify: FAIL (no flows found, but $named feature(s) on the map name one). verify_flows in scripts/verify.sh must list them: scripts/feature-map.sh list."; exit 1; }
  [ "$open" -eq 0 ] || { show_findings; echo "verify: FAIL (no flows yet, $open open finding(s))"; exit 1; }
  echo "verify: nothing to run yet (no flows, and no feature on the map names one). The verify skill writes the first."; exit 0
fi

# The manifest is there from the start, so a run that is cut off leaves a folder the next one may empty.
rm -rf "$EVIDENCE_DIR" && mkdir -p "$EVIDENCE_DIR" && echo "result: not finished" >"$EVIDENCE_DIR/MANIFEST.txt" \
  || { echo "verify: could not empty or make $EVIDENCE_DIR/, so no flow was run." >&2; exit 2; }
export EVIDENCE_DIR
log="$(mktemp)"; trap 'rm -f "$log"' EXIT
sha="$(git rev-parse --short HEAD 2>/dev/null || echo none)"
dirty=""; [ -z "$(git status --porcelain 2>/dev/null)" ] || dirty="+uncommitted"

start=$SECONDS; result=pass
if verify_run "${flows[@]}" >"$log" 2>&1; then
  echo "verify: ${#flows[@]} flow(s) ok ($((SECONDS - start))s)"
else
  result=fail
  echo "verify: a flow FAILED ($((SECONDS - start))s) — last $TAIL_LINES lines:"
  tail -n "$TAIL_LINES" "$log"
  [ -s "$log" ] || echo "  (the flows printed nothing here; what they wrote is in $EVIDENCE_DIR/)"
fi

files="$(find "$EVIDENCE_DIR" -type f -size +0 ! -name MANIFEST.txt | sort)"
count="$(printf '%s' "$files" | grep -c . || true)"
empty="$(find "$EVIDENCE_DIR" -type f -size 0 | grep -c . || true)"
# The manifest says what this script's exit code says, not only whether the flows ran through.
verdict="$result"; [ "$count" -gt 0 ] && [ "$open" -eq 0 ] || verdict=fail
manifest="$(
  echo "commit: $sha$dirty"
  echo "when: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "result: $verdict"
  echo "open findings: $open"
  echo "flows: ${flows[*]}"
  echo "files:"
  printf '%s\n' "$files" | grep . | while IFS= read -r f; do printf '  %s  %s  %s\n' "$(sha256sum "$f" | cut -c1-16)" "$(wc -c <"$f" | tr -d ' ')" "$f"; done
)"
printf '%s\n' "$manifest" >"$EVIDENCE_DIR/MANIFEST.txt" \
  || { echo "verify: could not write $EVIDENCE_DIR/MANIFEST.txt, so this run is not evidence." >&2; exit 2; }
printf '%s\n' "$files" | grep . | head -n 20 | sed 's/^/  /'
[ "$count" -le 20 ] || echo "  ... and $((count - 20)) more, listed in $EVIDENCE_DIR/MANIFEST.txt"

total=$((SECONDS - start))
[ "$total" -le "$BUDGET" ] || echo "verify: SLOW (${total}s; the budget is ${BUDGET}s). Run fewer flows per change or make the product start faster. Never drop a flow to save time without the owner."
[ "$empty" -eq 0 ] || echo "verify: NOTE $empty empty file(s) in $EVIDENCE_DIR/ are not evidence and were not counted."
[ -z "$dirty" ] || echo "verify: NOTE there are uncommitted changes, so this evidence is not about a commit. Commit, then run it again before handoff."
if [ "$result" = fail ]; then echo "verify: FAIL (${#flows[@]} flow(s), $count evidence file(s), commit $sha$dirty)"; exit 1; fi
if [ "$count" -eq 0 ]; then
  echo "verify: FAIL (${#flows[@]} flow(s) passed and left nothing in $EVIDENCE_DIR/). A flow that keeps no recording, capture or transcript shows nothing to the person who was not there."
  exit 1
fi
if [ "$open" -gt 0 ]; then show_findings; echo "verify: FAIL (${#flows[@]} flow(s) ok, $open open finding(s), $count evidence file(s), commit $sha$dirty)"; exit 1; fi
echo "verify: PASS (${#flows[@]} flow(s), $count evidence file(s), commit $sha$dirty; $EVIDENCE_DIR/MANIFEST.txt)"
