#!/usr/bin/env bash
# Live check of the local rules of staging's web server (`import *.local` in deploy/staging/edge/Caddyfile):
# a real Caddy, the image pinned in deploy/staging/compose.yaml, reads the real Caddyfile from a checkout, with a
# made-up server behind it. Not named *_test.sh: the gate runs those without a Docker daemon.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
work="$(mktemp -d)"
prefix="achilles-edge-rules-$$"
export ACHILLES_STAGING_HOME="$work/home" ACHILLES_STAGING_ETC="$work/etc" ACHILLES_COMPOSE_PROJECT="$prefix"
# shellcheck source=../../staging/bin/lib.sh
. "$repo_root/deploy/staging/bin/lib.sh"
# shellcheck source=../../staging/bin/media.sh
. "$repo_root/deploy/staging/bin/media.sh"
edge="$STG_REPO/deploy/staging/edge"
image="$(stg_compose_caddy_image "$repo_root/deploy/staging/compose.yaml")"
failures=0

cleanup() {
  docker rm -fv "$prefix-edge" "$prefix-server" >/dev/null 2>&1
  docker network rm "$prefix" >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT
die() { echo "FAIL setup: $*" >&2; exit 1; }
check() { if [ "$2" = "$3" ]; then echo "ok $1"; else echo "FAIL $1: got '$2', want '$3'"; failures=$((failures + 1)); fi; }
g() { git -C "$STG_REPO" -c user.name=check -c user.email=check@local.invalid -c core.hooksPath=/dev/null "$@"; }

chmod 755 "$work"
mkdir -p "$edge"
cp "$repo_root/.gitignore" "$STG_REPO/.gitignore"
cp "$repo_root/deploy/staging/compose.yaml" "$STG_REPO/deploy/staging/compose.yaml"
cp "$repo_root/deploy/staging/edge/Caddyfile" "$edge/Caddyfile"
chmod -R a+rX "$work"
{ g init -q && g add . && g commit -qm one; } || die "git"
printf '# the next release\n' >>"$edge/Caddyfile"
{ g commit -qam two && g checkout -q --detach HEAD~1; } || die "git"

printf '{\n\tadmin off\n}\nhttp://:8080 {\n\trespond "server" 200\n}\n' >"$work/server.Caddyfile"
chmod 644 "$work/server.Caddyfile"
docker network create "$prefix" >/dev/null || die "network"
docker run -d --name "$prefix-server" --network "$prefix" --network-alias server --network-alias web \
  --network-alias livekit --network-alias seaweedfs -v "$work/server.Caddyfile:/etc/caddy/Caddyfile:ro" "$image" >/dev/null || die "server"
docker run -d --name "$prefix-edge" --network "$prefix" --user 10001:10001 --cap-drop ALL --tmpfs /tmp:mode=1777 \
  -e ACHILLES_STAGING_HOST=127.0.0.1 -e XDG_DATA_HOME=/tmp/data -e XDG_CONFIG_HOME=/tmp/config \
  -p 127.0.0.1::8443 -v "$edge:/etc/caddy:ro" "$image" >/dev/null || die "edge"

# A restart can give another host port, so it is read each time.
ask() { curl -ks -m 5 "https://127.0.0.1:$(docker port "$prefix-edge" 8443/tcp | sed 's/.*://')/v1/local-rule"; }
answers() { local n; for n in $(seq 40); do [ -z "$(ask)" ] || break; sleep 0.25; done; [ "$n" -gt 0 ] && ask; }
reload() { if docker exec "$prefix-edge" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then echo taken; else echo refused; fi; }
valid() { if stg_validate_caddyfile 127.0.0.1; then echo valid; else echo invalid; fi; }
restart() { docker restart -t 2 "$prefix-edge" >/dev/null; }
rule() { printf 'handle /v1/local-rule {\n\trespond "local" 200\n}\n' >"$edge/site.local"; chmod 644 "$edge/site.local"; }

check "no local file: the deploy's check passes" "$(valid)" valid
check "no local file: the server answers" "$(answers)" server
rule
check "a local file: the deploy's check passes" "$(valid)" valid
check "a local file: the reload takes it" "$(reload) $(answers)" "taken local"
restart
check "after a restart of the web server" "$(answers)" "local"
g checkout -q --detach -
check "after the checkout, check and reload of a deploy" "$(tail -n 1 "$edge/Caddyfile") $(valid) $(reload) $(answers)" "# the next release valid taken local"
echo 'handle {' >"$edge/site.local"
check "a broken local file: the deploy's check fails" "$(valid)" invalid
check "a broken local file: the reload is refused, the rules that ran stay" "$(reload) $(answers)" "refused local"
rule
sed -i '/^\timport \*\.local$/d' "$edge/Caddyfile"
restart
check "without the import line a restart loses the rule" "$(answers)" server
g checkout -q -- .
check "with it the rule is there again" "$(reload) $(answers)" "taken local"
rm "$edge/site.local"
check "the local file is gone: the server answers" "$(reload) $(answers)" "taken server"

[ "$failures" -eq 0 ] || exit 1
echo "edge_local_rules_check: all checks passed"
