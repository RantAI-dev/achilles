#!/usr/bin/env bash
# The pull request body guard, shared by the plan job and by ci-required (.github/workflows/ci.yml)
# so the attribution regex exists once. Reads the body on stdin; exits 1 on a disallowed line.
#
#   scripts/pr-body-guard.sh <<<"$PR_BODY"
set -uo pipefail

body="$(cat)"
# A here-string, not a pipe: grep -q stops reading at the first match, and under pipefail the
# writer's SIGPIPE would turn that match into a pass.
if grep -Eiq '^([[:space:]]*(co-authored-by:|generated with[[:space:]])|.*🤖)' <<<"$body"; then
  echo "pr-body: pull request body contains a disallowed attribution line or robot emoji; remove it from the pull request description."
  exit 1
fi
