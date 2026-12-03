#!/usr/bin/env bash
# Reconciles iptables DOCKER-USER -> ACHILLES-STAGING rules for staging Caddy (plan W1-10, G2).
set -euo pipefail
. "$(dirname "$0")/lib.sh"

CHAIN="ACHILLES-STAGING"
CADDY_IP="10.203.71.10"
PORTS="8443,8444"

mode="apply"
opt_iface=""
opt_cidr=""

while [ $# -gt 0 ]; do
  case "$1" in
    --check) mode="check" ;;
    --remove) mode="remove" ;;
    --print) mode="print" ;;
    --iface)
      [ $# -ge 2 ] || stg_die "--iface requires a value"
      opt_iface="$2"; shift
      ;;
    --cidr)
      [ $# -ge 2 ] || stg_die "--cidr requires a value"
      opt_cidr="$2"; shift
      ;;
    -h|--help)
      cat >&2 <<'EOF'
usage: firewall.sh [--check | --remove | --print] [--iface IFACE] [--cidr CIDR]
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

lan_iface="${opt_iface:-${ACHILLES_LAN_IFACE:-$(env_get ACHILLES_LAN_IFACE)}}"
lan_cidr="${opt_cidr:-${ACHILLES_LAN_CIDR:-$(env_get ACHILLES_LAN_CIDR)}}"

require_iface_cidr() {
  [ -n "$lan_iface" ] || stg_die "ACHILLES_LAN_IFACE is unset (pass --iface or set in $STG_ENV_FILE)"
  [ -n "$lan_cidr" ] || stg_die "ACHILLES_LAN_CIDR is unset (pass --cidr or set in $STG_ENV_FILE)"
}

print_commands() {
  require_iface_cidr
  cat <<EOF
iptables -w -N ${CHAIN} || true
iptables -w -F ${CHAIN}
iptables -w -A ${CHAIN} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
iptables -w -A ${CHAIN} -s ${lan_cidr} -j RETURN
iptables -w -A ${CHAIN} -j DROP
# Remove any existing -j ${CHAIN} jumps from DOCKER-USER, then insert at position 1:
iptables -w -I DOCKER-USER 1 -i ${lan_iface} -d ${CADDY_IP} -p tcp -m multiport --dports ${PORTS} -j ${CHAIN}
EOF
}

docker_user_jump_ok() {
  local rules count first
  rules="$(iptables -w -S DOCKER-USER 2>/dev/null | grep -E '^-A DOCKER-USER ' || true)"
  count="$(printf '%s\n' "$rules" | grep -cE -- "-j ${CHAIN}(\$|[[:space:]])" || true)"
  [ "$count" -eq 1 ] || return 1
  first="$(printf '%s\n' "$rules" | head -n1)"
  printf '%s\n' "$first" | grep -qE -- "(^|[[:space:]])-i ${lan_iface}([[:space:]]|\$)" || return 1
  printf '%s\n' "$first" | grep -qE -- "(^|[[:space:]])-d ${CADDY_IP}(/32)?([[:space:]]|\$)" || return 1
  printf '%s\n' "$first" | grep -qE -- "(^|[[:space:]])-p tcp([[:space:]]|\$)" || return 1
  printf '%s\n' "$first" | grep -qE -- "(^|[[:space:]])-m multiport --dports ${PORTS}([[:space:]]|\$)" || return 1
  printf '%s\n' "$first" | grep -qE -- "(^|[[:space:]])-j ${CHAIN}([[:space:]]|\$)" || return 1
}

chain_rules_ok() {
  local expected actual
  expected="$(cat <<EOF
-N ${CHAIN}
-A ${CHAIN} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
-A ${CHAIN} -s ${lan_cidr} -j RETURN
-A ${CHAIN} -j DROP
EOF
)"
  actual="$(iptables -w -S "$CHAIN" 2>/dev/null || true)"
  [ "$actual" = "$expected" ]
}

delete_docker_user_jumps() {
  iptables -w -nL DOCKER-USER >/dev/null 2>&1 || return 0
  local indices idx
  indices="$(iptables -w -S DOCKER-USER | awk -v ch="$CHAIN" '
    /^-A DOCKER-USER / {
      n++
      if ($0 ~ ("-j " ch "([[:space:]]|$)")) print n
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
    require_iface_cidr
    iptables -w -S DOCKER-USER 2>/dev/null || true
    iptables -w -S "$CHAIN" 2>/dev/null || printf '<chain %s missing>\n' "$CHAIN"
    if chain_rules_ok && docker_user_jump_ok; then
      exit 0
    fi
    stg_log "firewall rules differ from expected (${CHAIN} on ${lan_iface}, ${lan_cidr})"
    exit 1
    ;;
  apply)
    require_iface_cidr
    iptables -w -nL DOCKER-USER >/dev/null 2>&1 || stg_die "DOCKER-USER chain missing; start docker first"
    if ! iptables -w -nL "$CHAIN" >/dev/null 2>&1; then
      iptables -w -N "$CHAIN"
    fi
    iptables -w -F "$CHAIN"
    iptables -w -A "$CHAIN" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
    iptables -w -A "$CHAIN" -s "$lan_cidr" -j RETURN
    iptables -w -A "$CHAIN" -j DROP
    if ! docker_user_jump_ok; then
      delete_docker_user_jumps
      iptables -w -I DOCKER-USER 1 -i "$lan_iface" -d "$CADDY_IP" -p tcp -m multiport --dports "$PORTS" -j "$CHAIN"
    fi
    stg_log "reconciled ${CHAIN} (${lan_iface}, ${lan_cidr})"
    ;;
esac
