#!/usr/bin/env bash
# Bootstraps the initial staging organization and owner (plan W1-10, J1). Takes no lock.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

has_org=0
has_owner=0
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  case "${args[$i]}" in
    --org)
      i=$((i + 1))
      [ "$i" -lt "${#args[@]}" ] && [ -n "${args[$i]}" ] && has_org=1
      ;;
    --org=*)
      [ -n "${args[$i]#--org=}" ] && has_org=1
      ;;
    --owner)
      i=$((i + 1))
      [ "$i" -lt "${#args[@]}" ] && [ -n "${args[$i]}" ] && has_owner=1
      ;;
    --owner=*)
      [ -n "${args[$i]#--owner=}" ] && has_owner=1
      ;;
    -h|--help)
      printf 'usage: bootstrap.sh --org <name> --owner <email>\n' >&2
      exit 0
      ;;
  esac
  i=$((i + 1))
done

[ "$has_org" -eq 1 ] && [ "$has_owner" -eq 1 ] || stg_die "usage: bootstrap.sh --org <name> --owner <email>"

stg_compose up -d --wait postgres >/dev/null
# compose run reads stdin; nothing here needs it.
stg_compose run --rm --no-deps server bootstrap "$@" </dev/null
stg_log "treat the invite link above as a secret; it is shown only once."
