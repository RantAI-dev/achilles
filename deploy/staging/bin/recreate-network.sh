#!/usr/bin/env bash
# Compares the live staging network with the address plan in compose.yaml and, when they differ,
# takes the stack down so the next deploy creates the network from compose.yaml (docs/staging.md,
# "Changing the network"). Volumes stay. Compose cannot change the IPAM of a network in use: an `up`
# on the live stack leaves a container without an address, or a static address handed out again.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

usage() {
  cat >&2 <<'EOF'
usage: recreate-network.sh [--check | --dry-run]
  --check    compare only; exit 0 when the network and every running container match compose.yaml
  --dry-run  compare and print the steps a real run would take; change nothing
  (none)     when they differ: save the mail links, then `compose down` (volumes stay)
EOF
}

mode=run
case "${1:-}" in
  "") ;;
  --check) mode=check ;;
  --dry-run) mode=dry-run ;;
  -h|--help) usage; exit 0 ;;
  *) usage; exit 2 ;;
esac
[ $# -le 1 ] || { usage; exit 2; }

ip_int() {
  local a b c d
  IFS=. read -r a b c d <<<"$1"
  echo $(((a << 24) + (b << 16) + (c << 8) + d))
}
in_cidr() { # ip cidr
  local net="${2%/*}" bits="${2#*/}" mask
  mask=$(((0xffffffff << (32 - bits)) & 0xffffffff))
  [ $(($(ip_int "$1") & mask)) -eq $(($(ip_int "$net") & mask)) ]
}

stg_check_media_server || exit 1
config="$(stg_compose config --format json)" || stg_die "compose config failed"
net="$(jq -r '.networks.achilles.name' <<<"$config")"
# An unset or empty field prints as "-", so `read` keeps the three fields in place.
JQ_FIELD='def f(x): if (x // "") == "" then "-" else x end;'
want_ipam="$(jq -r "$JQ_FIELD"' .networks.achilles.ipam.config[0] | "\(f(.subnet)) \(f(.ip_range)) \(f(.gateway))"' <<<"$config")"
read -r want_subnet want_range want_gw <<<"$want_ipam"
for v in "$net" "$want_subnet"; do
  case "$v" in ""|-|null) stg_die "compose.yaml must name the achilles network and set its subnet" ;; esac
done
# Without an ip_range (a commit from before the address plan, during a rollback), Docker hands out
# dynamic addresses from the whole subnet.
pool="$want_range"
[ "$pool" != - ] || pool="$want_subnet"
# "service address" for every service with a static address.
statics="$(jq -r '.services | to_entries[] | select(.value.networks.achilles.ipv4_address? // empty)
  | "\(.key) \(.value.networks.achilles.ipv4_address)"' <<<"$config")"

problems=0
report() { printf '%s\n' "$*"; }
problem() { report "MISMATCH $*"; problems=$((problems + 1)); }

if live="$(docker network inspect "$net" 2>/dev/null)"; then
  live_ipam="$(jq -r "$JQ_FIELD"' .[0].IPAM.Config[0] | "\(f(.Subnet)) \(f(.IPRange)) \(f(.Gateway))"' <<<"$live")"
  read -r live_subnet live_range live_gw <<<"$live_ipam"
  # A compose.yaml with no gateway lets Docker pick one, so any live gateway matches it.
  cmp_gw="$want_gw"
  [ "$cmp_gw" != - ] || cmp_gw="$live_gw"
  if [ "$live_subnet $live_range $live_gw" = "$want_subnet $want_range $cmp_gw" ]; then
    report "ok       network $net: subnet $live_subnet, ip_range $live_range, gateway $live_gw"
  else
    problem "network $net: subnet $live_subnet, ip_range $live_range, gateway $live_gw;" \
      "compose.yaml wants $want_subnet, $want_range, $want_gw"
  fi
  # "container address" for every container attached to the network.
  attached="$(jq -r '.[0].Containers // {} | to_entries[] | "\(.value.Name) \(.value.IPv4Address | sub("/.*$"; ""))"' <<<"$live")"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    addr="$(awk -v n="$name" '$1 == n { print $2 }' <<<"$attached")"
    if [ -z "$addr" ]; then
      problem "$name is running but has no address on $net"
      continue
    fi
    # achilles-staging-caddy-1 and achilles-staging-server-run-0a1b2c are services caddy and server.
    svc="${name#"$STG_PROJECT"-}"
    svc="$(sed -E 's/-(run-[0-9a-f]+|[0-9]+)$//' <<<"$svc")"
    # A service container must answer to its service name: other containers reach it by that name.
    if [[ "$name" != *-run-* ]] && ! stg_container_has_dns_name "$svc" "$name"; then
      problem "$name does not answer to its service name $svc on $net"
    fi
    want="$(awk -v s="$svc" '$1 == s { print $2 }' <<<"$statics")"
    if [ -n "$want" ]; then
      if [ "$addr" = "$want" ]; then report "ok       $name $addr (static)"; else problem "$name has $addr, compose.yaml gives it $want"; fi
    elif in_cidr "$addr" "$pool"; then
      report "ok       $name $addr (dynamic, in $pool)"
    else
      problem "$name has $addr, outside the dynamic pool $pool"
    fi
  done < <(docker ps --filter "label=com.docker.compose.project=$STG_PROJECT" --format '{{.Names}}')
else
  problem "network $net does not exist (the stack is down)"
fi

if [ "$problems" -eq 0 ]; then
  report "the network and every running container match compose.yaml; nothing to do"
  exit 0
fi

case "$mode" in
  check) exit 1 ;;
  dry-run)
    report "would: save the server's mail links to $STG_MAIL_LINKS"
    report "would: docker compose -p $STG_PROJECT down --remove-orphans (volumes stay)"
    report "then: install.sh, then systemctl start achilles-staging-deploy.service (docs/staging.md)"
    exit 0
    ;;
esac

stg_lock
rec_rc=0
stg_recorder_has_containers || rec_rc=$?
if [ "$rec_rc" -eq 2 ]; then
  stg_die "refusing to recreate network $net: could not inspect recorder containers"
elif [ "$rec_rc" -eq 0 ]; then
  stg_die "refusing to recreate network $net while recorder project $STG_RECORDER_PROJECT has containers; run recorder.sh down first"
fi
stg_save_mail_links
stg_log "taking the stack down so the next deploy creates $net from compose.yaml (volumes stay)"
# Never -v: the volumes hold the database, the uploads and Caddy's CA. Include optional profiles
# so containers left behind after a feature flag was turned off are still torn down.
stg_compose_all_profiles down --remove-orphans >/dev/null 2>&1 || stg_die "compose down failed"
stg_log "stack is down; next: install.sh, then systemctl start achilles-staging-deploy.service"
