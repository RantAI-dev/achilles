#!/usr/bin/env bash
# Reads the feature map in docs/features/: one file per feature, saying where it is in the product,
# what must be true of it, and which flow drives it. An agent that verifies a change reads the map to
# know where to go and what to look at; a person reads it to know what "works" means. The map is the
# list a script reads, so there is no index file to fall out of date.
#
#   scripts/feature-map.sh list          one line per feature: name, where it is, its flow
#   scripts/feature-map.sh get <name>    that feature's file
#   scripts/feature-map.sh check         every feature says where it is and what must be true, and
#                                        every flow and spec it names is a file: a flow under
#                                        verify/ or e2e/, a spec under docs/specs/ (the gate runs this)
#
# A feature is docs/features/<name>.md, written from .agents/skills/spec/feature.md.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
dir="${FEATURE_DIR:-docs/features}"
spec_dir="${SPEC_DIR:-docs/specs}"
# A folder that cannot be read must not look like a map with no features.
if [ -e "$dir" ] && ! { [ -d "$dir" ] && [ -r "$dir" ] && [ -x "$dir" ]; }; then echo "feature-map: $dir is not a folder this script can read." >&2; exit 2; fi

names() {
  local f
  for f in "$dir"/*.md; do
    { [ -e "$f" ] || [ -L "$f" ]; } && [ "${f##*/}" != README.md ] && { f="${f##*/}"; echo "${f%.md}"; }
  done | sort
}
is_file() {  # a regular file at the path as written: no "..", and no link on the way to it
  local part path="" parts
  [[ "/$1/" != */../* ]] || return 1
  IFS=/ read -r -a parts <<<"$1"
  for part in "${parts[@]}"; do path="${path:+$path/}$part"; [ ! -L "$path" ] || return 1; done
  [ -f "$1" ]
}
field() {  # file, label -> the text after "- Label:", without code marks
  sed -nE "s/^[-*][[:space:]]+$2:[[:space:]]*//p" "$1" | head -1 | sed -E 's/`//g; s/[[:space:]]+$//'
}
bullets() {  # file, heading -> how many bullets under that "## heading"
  awk -v want="$2" '/^## / { h = $0; sub(/^## +/, "", h); sub(/[[:space:]]+$/, "", h); on = (tolower(h) == tolower(want)); next } on && /^[[:space:]]*[-*] +[^ ]/' "$1" | grep -c . || true
}

case "${1:-}" in
  list)
    for n in $(names); do
      f="$dir/$n.md"; flow="$(field "$f" Flow)"
      printf '%s\t%s\t%s\n' "$n" "$(field "$f" Where)" "${flow:-no flow named}"
    done
    [ -n "$(names)" ] || echo "feature-map: no features in $dir/. The spec skill writes the first one." ;;
  get)
    f="$dir/${2:?which feature? scripts/feature-map.sh list}.md"
    [ -f "$f" ] || { echo "feature-map: no $f. Run scripts/feature-map.sh list." >&2; exit 2; }
    cat "$f" ;;
  check)
    fail=0; n=0; unflowed=0
    no() { echo "feature-map: $1: $2"; fail=1; }
    for name in $(names); do
      f="$dir/$name.md"; n=$((n + 1))
      [[ "$name" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || no "$name" "the file name is the feature's name: lower-case words joined by hyphens."
      grep -q 'TODO(fill)' "$f" && no "$name" "it still has TODO(fill) lines."
      [ -n "$(field "$f" Where)" ] || no "$name" "no '- Where:' line. Say how a user gets there, step by step, so an agent can open it without reading code."
      [ "$(bullets "$f" "Must be true")" -gt 0 ] || no "$name" "nothing under '## Must be true'. Write what is checked when this feature is verified."
      spec="$(field "$f" Spec)"
      [ -z "$spec" ] || [ "$spec" = none ] || { [[ "$spec" == "$spec_dir"/*.md ]] && is_file "$spec"; } \
        || no "$name" "its spec, $spec, is not a file under $spec_dir/."
      flow="$(field "$f" Flow)"
      case "$flow" in
        "") no "$name" "no '- Flow:' line. Name the file that drives this feature in the running product, or write: none yet." ;;
        "none yet") unflowed=$((unflowed + 1)) ;;
        *) { [[ "$flow" =~ ^(verify|e2e)/ ]] && is_file "$flow"; } \
             || no "$name" "its flow, $flow, is not a file under verify/ or e2e/. The map and the flows move together: fix the path, or write: none yet." ;;
      esac
    done
    [ "$fail" -eq 0 ] && echo "feature-map: ok ($n feature(s), $unflowed with no flow yet)"
    exit "$fail" ;;
  *) sed -n '2,13p' scripts/feature-map.sh | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
