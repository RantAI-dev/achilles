#!/usr/bin/env bash
# Acceptance tests for .githooks/commit-msg: the subject must not name a ticket, a wave or a
# delivery phase, except in a backlog commit. Each case writes a message to a temporary file and
# runs the hook on it.
#
#   tests/hooks/commit_msg_test.sh      exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
hook="$here/../../.githooks/commit-msg"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0; passed=0

# expect <accept|reject> <name> <message>: the message is written verbatim to a file and run through the hook.
expect() {
  local want="$1" name="$2" msg="$3" file="$work/msg" err="$work/err" got
  printf '%s\n' "$msg" > "$file"
  if bash "$hook" "$file" >/dev/null 2>"$err"; then got=accept; else got=reject; fi
  if [ "$got" != "$want" ]; then
    echo "FAIL [$name] expected $want, got $got"; cat "$err"; failures=$((failures + 1)); return
  fi
  if [ "$want" = reject ] && ! grep -q 'Refs:' "$err"; then
    echo "FAIL [$name] rejected, but the error does not say the code belongs in the body as Refs"
    failures=$((failures + 1)); return
  fi
  passed=$((passed + 1))
}

expect reject "ticket code in subject" "feat(chat): add w2-1 cards"
expect reject "wave word in subject" "fix: what Wave 2 QA found"
expect reject "phase in subject" "feat(chat): ship pr3a mentions"
expect reject "uppercase ticket code" "fix(web): finish W1-8b layout"
expect reject "ticket code with letter suffix" "feat(web): add w2-1pr3b groups"
expect reject "wave without a space" "docs(chat): plan the wave2 roadmap"
expect reject "plural waves" "fix: tidy the Waves page"
expect accept "w-prefixed css class" "fix(ui): keep the w-full layout"
expect accept "pr with a number sign" "docs: link PR #64"
expect accept "backlog commit may name tickets" "docs(backlog): mark w2-11 done"
expect accept "code in body as a trailer" "$(printf 'feat(chat): add cards\n\nRefs: W2-1')"
expect accept "numbers that are not codes" "fix(web): keep width at 390 px"
expect accept "plain subject" "feat(chat): add cards"
expect accept "merge commit is exempt" "Merge branch 'feat/w2-1' into main"

echo "commit_msg_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
