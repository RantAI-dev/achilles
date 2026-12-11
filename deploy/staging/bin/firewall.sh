#!/usr/bin/env bash
# Reconciles iptables DOCKER-USER -> ACHILLES-STAGING rules for staging Caddy and LiveKit (plan W1-10, G2).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

CHAIN="ACHILLES-STAGING"
# The compose network's own subnet (compose.yaml); containers reach Caddy's published ports
# through the host (the server dials the S3 public endpoint), so their traffic must RETURN too.
BRIDGE_CIDR="10.203.71.0/24"
# Ordered jump targets as "ip proto ports"; Caddy first, then LiveKit TCP and UDP. The addresses are
# the static ones in compose.yaml (address plan); deploy_test.sh fails when they drift apart.
TARGETS=(
  "10.203.71.10 tcp 8443,8444"
  "10.203.71.11 tcp 7881"
  "10.203.71.11 udp 7882"
)

mode="apply"
opt_cidr=""

while [ $# -gt 0 ]; do
  case "$1" in
    --check) mode="check" ;;
    --remove) mode="remove" ;;
    --print) mode="print" ;;
    --cidr)
      [ $# -ge 2 ] || stg_die "--cidr requires a value"
      opt_cidr="$2"; shift
      ;;
    -h|--help)
      cat >&2 <<'EOF'
usage: firewall.sh [--check | --remove | --print] [--cidr CIDR]
EOF
      exit 0
      ;;
    *)
      stg_die "unknown argument: $1"
      ;;
  esac
  shift
done

env_get() {
  [ -r "$STG_ENV_FILE" ] || return 0
  sed -n "s/^${1}=//p" "$STG_ENV_FILE" | head -n1
}

lan_cidr="${opt_cidr:-${ACHILLES_LAN_CIDR:-$(env_get ACHILLES_LAN_CIDR)}}"

require_cidr() {
  [ -n "$lan_cidr" ] || stg_die "ACHILLES_LAN_CIDR is unset (pass --cidr or set in $STG_ENV_FILE)"
}

print_commands() {
  require_cidr
  local i=0 target ip proto ports
  cat <<EOF
iptables -w -N ${CHAIN} || true
iptables -w -I ${CHAIN} 1 -j DROP
# Delete every older rule behind that DROP (iptables -w -D ${CHAIN} 2, repeated), then:
iptables -w -I ${CHAIN} 1 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
iptables -w -I ${CHAIN} 2 -s ${lan_cidr} -j RETURN
iptables -w -I ${CHAIN} 3 -s ${BRIDGE_CIDR} -j RETURN
# Insert the target jumps at positions 1..N, then remove any older -j ${CHAIN} jumps above N:
EOF
  for target in "${TARGETS[@]}"; do
    i=$((i + 1))
    read -r ip proto ports <<<"$target"
    printf 'iptables -w -I DOCKER-USER %d -d %s -p %s -m multiport --dports %s -j %s\n' \
      "$i" "$ip" "$proto" "$ports" "$CHAIN"
  done
}

docker_user_jump_ok() {
  local rules count i=0 target ip proto ports rule ip_re
  rules="$(iptables -w -S DOCKER-USER 2>/dev/null | grep -E '^-A DOCKER-USER ' || true)"
  count="$(printf '%s\n' "$rules" | grep -cE -- "-j ${CHAIN}(\$|[[:space:]])" || true)"
  [ "$count" -eq "${#TARGETS[@]}" ] || return 1
  for target in "${TARGETS[@]}"; do
    i=$((i + 1))
    read -r ip proto ports <<<"$target"
    rule="$(printf '%s\n' "$rules" | sed -n "${i}p")"
    # The jump must not be scoped with -i: a rule on one NIC would let every other interface
    # (a future VPN, Tailscale, a second NIC) bypass the chain entirely.
    grep -qE -- "(^|[[:space:]])-i " <<<"$rule" && return 1
    ip_re="${ip//./\\.}"
    grep -qE -- "(^|[[:space:]])-d ${ip_re}(/32)?([[:space:]]|\$)" <<<"$rule" || return 1
    grep -qE -- "(^|[[:space:]])-p ${proto}([[:space:]]|\$)" <<<"$rule" || return 1
    grep -qE -- "(^|[[:space:]])-m multiport --dports ${ports}([[:space:]]|\$)" <<<"$rule" || return 1
    grep -qE -- "(^|[[:space:]])-j ${CHAIN}([[:space:]]|\$)" <<<"$rule" || return 1
  done
}

chain_rules_ok() {
  local expected actual
  expected="$(cat <<EOF
-N ${CHAIN}
-A ${CHAIN} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
-A ${CHAIN} -s ${lan_cidr} -j RETURN
-A ${CHAIN} -s ${BRIDGE_CIDR} -j RETURN
-A ${CHAIN} -j DROP
EOF
)"
  actual="$(iptables -w -S "$CHAIN" 2>/dev/null || true)"
  [ "$actual" = "$expected" ]
}

delete_docker_user_jumps() {
  iptables -w -nL DOCKER-USER >/dev/null 2>&1 || return 0
  local floor="${1:-0}" indices idx
  indices="$(iptables -w -S DOCKER-USER | awk -v ch="$CHAIN" -v floor="$floor" '
    /^-A DOCKER-USER / {
      n++
      if ($0 ~ ("-j " ch "([[:space:]]|$)") && n > floor) print n
    }' | sort -rn)"
  for idx in $indices; do
    iptables -w -D DOCKER-USER "$idx"
  done
}

if [ "$mode" = "print" ]; then
  print_commands
  exit 0
fi

[ "$(id -u)" -eq 0 ] || stg_die "firewall.sh must run as root (use --print for dry output)"

case "$mode" in
  remove)
    delete_docker_user_jumps
    if iptables -w -nL "$CHAIN" >/dev/null 2>&1; then
      iptables -w -F "$CHAIN"
      iptables -w -X "$CHAIN"
    fi
    stg_log "removed ${CHAIN} firewall rules"
    ;;
  check)
    require_cidr
    iptables -w -S DOCKER-USER 2>/dev/null || true
    iptables -w -S "$CHAIN" 2>/dev/null || printf '<chain %s missing>\n' "$CHAIN"
    if chain_rules_ok && docker_user_jump_ok; then
      exit 0
    fi
    stg_log "firewall rules differ from expected (${CHAIN} for every interface, ${lan_cidr})"
    exit 1
    ;;
  apply)
    require_cidr
    # At boot the unit runs before docker, so the chain is closed before any container publishes a
    # port. Docker keeps an existing DOCKER-USER and adds its FORWARD jump to it when it starts.
    iptables -w -nL DOCKER-USER >/dev/null 2>&1 || iptables -w -N DOCKER-USER
    if ! chain_rules_ok; then
      if ! iptables -w -nL "$CHAIN" >/dev/null 2>&1; then
        iptables -w -N "$CHAIN"
      fi
      # No flush: the jumps already point here, and an empty chain (or one whose DROP comes last)
      # lets every source through. DROP goes first, the old rules go from behind it, then the
      # RETURNs go in front, so a failure at any step leaves the chain closed, never open.
      iptables -w -I "$CHAIN" 1 -j DROP
      old_rules="$(iptables -w -S "$CHAIN" | grep -c '^-A ' || true)"
      while [ "$old_rules" -gt 1 ]; do
        iptables -w -D "$CHAIN" 2
        old_rules=$((old_rules - 1))
      done
      iptables -w -I "$CHAIN" 1 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
      iptables -w -I "$CHAIN" 2 -s "$lan_cidr" -j RETURN
      iptables -w -I "$CHAIN" 3 -s "$BRIDGE_CIDR" -j RETURN
    fi
    if ! docker_user_jump_ok; then
      i=0
      for target in "${TARGETS[@]}"; do
        i=$((i + 1))
        read -r ip proto ports <<<"$target"
        iptables -w -I DOCKER-USER "$i" -d "$ip" -p "$proto" -m multiport --dports "$ports" -j "$CHAIN"
      done
      # Delete stale jumps only after the new ones are in place so DOCKER-USER never has zero jumps.
      delete_docker_user_jumps "${#TARGETS[@]}"
    fi
    stg_log "reconciled ${CHAIN} (${lan_cidr})"
    ;;
esac
