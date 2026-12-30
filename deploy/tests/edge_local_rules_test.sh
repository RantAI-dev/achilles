#!/usr/bin/env bash
# The web server of staging reads local rules from *.local files beside its Caddyfile, and a deploy
# keeps them. Runs without Docker; deploy/local/tests/edge_local_rules_check.sh asks a real Caddy.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
edge="deploy/staging/edge"
failures=0
check() { if [ "$2" = "$3" ]; then echo "ok $1"; else echo "FAIL $1: got '$2', want '$3'"; failures=$((failures + 1)); fi; }

app_site="$(awk '/^https:.*:8443 \{$/ { on = 1 } on { print } on && /^}$/ { exit }' "$REPO_ROOT/$edge/Caddyfile")"
first="$(grep -nE '^[[:space:]]*(import|@|handle)' <<<"$app_site" | head -n 1 | sed 's/^[0-9]*:[[:space:]]*//')"
check "the app site reads the local rules before its own" "$first" "import *.local"
check "no other site reads them" "$(grep -cE '^[[:space:]]*import' "$REPO_ROOT/$edge/Caddyfile")" 1
tracked="$(git -C "$REPO_ROOT" ls-files -- "$edge/Caddyfile" "$edge/*.local")" || tracked="git failed"
check "the repository holds the Caddyfile and no local rules" "$tracked" "$edge/Caddyfile"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
g() { git -C "$T" -c user.name=test -c user.email=test@local.invalid -c core.hooksPath=/dev/null "$@"; }
mkdir -p "$T/$edge"
cp "$REPO_ROOT/.gitignore" "$T/.gitignore"
cp "$REPO_ROOT/$edge/Caddyfile" "$T/$edge/Caddyfile"
g init -q && g add . && g commit -qm one
echo "# two" >>"$T/$edge/Caddyfile"
g commit -qam two
g checkout -q --detach HEAD~1
echo "# local" >"$T/$edge/site.local"
check "git does not see the file" "$(g status --porcelain)" ""
g checkout -q --detach -
check "a deploy's checkout moves on" "$(tail -n 1 "$T/$edge/Caddyfile")" "# two"
check "a deploy's checkout keeps the file" "$(cat "$T/$edge/site.local")" "# local"

[ "$failures" -eq 0 ] || exit 1
echo "edge_local_rules_test: all checks passed"
