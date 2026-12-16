#!/usr/bin/env bash
# Prints the unused invite and password-reset links with the email each belongs to
# (docs/staging.md, "Invite links"). Wave 1 has no email delivery: the LogOnly transport
# (crates/achilles-auth/src/log_only.rs) writes one JSON log line per message with the kind and the
# link but never the address, so the address comes from the database. The deploy, rollback and
# restore scripts save those lines to $STG_MAIL_LINKS before the server container is recreated
# (stg_save_mail_links in lib.sh), so this script reads that file together with the live log.
# Read-only: takes no lock and changes no state, and it prints links to stdout only, never to the
# journal.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

case "${1:-}" in
  "") ;;
  -h|--help) printf 'usage: invite-links.sh\n' >&2; exit 0 ;;
  *) stg_die "usage: invite-links.sh" ;;
esac

[ "$(id -u)" -eq 0 ] || stg_die "invite-links.sh must run as root (container logs and the database are root only)"

# Saved lines precede the live log; the pairs below are deduplicated, so a delivery still present
# in both sources stays one link.
# The links are secrets: they reach stdout only, and xtrace stays off from here to the last print.
# The script ends there, so the caller's trace state needs no restore.
stg_xtrace_off
server_log="$(
  cat "$STG_MAIL_LINKS" 2>/dev/null || true
  stg_compose logs server
)"
# The kind and the link are untrusted log content: each pair is validated below before it can
# reach SQL. The link never becomes a psql argument: a command line sits on the process argv,
# readable by any local user from /proc/<pid>/cmdline, so only the kind and the hash (which cannot
# be reversed to the token) go to the database and the shell attaches the link to the row itself.
pairs="$(printf '%s\n' "$server_log" |
  sed -n '/"msg":"mail delivered to log"/{s/.*"mail_kind":"\([a-z_]*\)".*"link":"\([^"]*\)".*/\1 \2/p;}' |
  LC_ALL=C sort -u)"

rows=""
while IFS= read -r pair; do
  [ -n "$pair" ] || continue
  kind="${pair%% *}"
  link="${pair#* }"
  case "$kind" in
    invite|password_reset) ;;
    *) continue ;;
  esac
  case "$link" in
    */invite/*) path_kind=invite ;;
    */reset-password/*) path_kind=password_reset ;;
    *) continue ;;
  esac
  [ "$path_kind" = "$kind" ] || continue
  token="${link##*/}"
  # The token must be the base64url shape the token generator writes; anything else is log noise
  # and is dropped before a lookup, so a crafted log line cannot reach the database.
  [[ "$token" =~ ^[A-Za-z0-9_-]+$ ]] || continue
  hash="$(printf '%s' "$token" | sha256sum)"
  # stderr is discarded so no error context carrying a link can reach the journal; the die message
  # stays generic.
  row="$(
    stg_compose exec -T postgres psql -U achilles -d achilles -Atq -v ON_ERROR_STOP=1 \
      -v "kind=$kind" -v "hash=${hash%% *}" 2>/dev/null <<'SQL'
SELECT to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       || ' ' || t.kind || ' ' || e.email
FROM auth_tokens t
-- A user can hold several emails; the fake does not evaluate SQL, so this pick-one rule is not covered by the tests (checked against the real schema).
CROSS JOIN LATERAL (
  SELECT ue.email FROM user_emails ue WHERE ue.user_id = t.user_id
  ORDER BY ue.is_primary DESC, ue.created_at ASC LIMIT 1
) e
WHERE t.kind = :'kind' AND encode(t.token_hash, 'hex') = :'hash'
  AND t.consumed_at IS NULL AND t.expires_at > now();
SQL
  )" || stg_die "could not query auth_tokens"
  if [ -n "$row" ]; then rows+="$row $link"$'\n'; fi
done <<<"$pairs"

if [ -z "$rows" ]; then
  stg_log "no unused invite or reset links found"
  exit 0
fi
printf '%s' "$rows" | LC_ALL=C sort
