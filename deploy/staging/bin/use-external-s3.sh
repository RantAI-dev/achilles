#!/usr/bin/env bash
# Switches staging.env to an external S3 endpoint (Cloudflare R2) using a root-only keys
# file. The keys file is never copied into staging.env's siblings, never printed, and the
# switch is idempotent: running it again with the same keys leaves one line per name.
# Before the first switch, keep a dated root-only backup of staging.env next to it.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

usage() {
  cat >&2 <<'EOF'
usage: use-external-s3.sh <keys-file>
  keys-file  root-only file with R2_ACCESS_KEY_ID=... and R2_SECRET_ACCESS_KEY=... lines
EOF
}

[ $# -eq 1 ] || { usage; exit 2; }
keys_file="$1"
case "$keys_file" in -h|--help) usage; exit 0 ;; esac

[ -f "$STG_ENV_FILE" ] && [ -r "$STG_ENV_FILE" ] \
  || stg_die "missing env file: $STG_ENV_FILE (run install.sh first)"
[ -f "$keys_file" ] && [ -r "$keys_file" ] \
  || stg_die "keys file is missing or unreadable: $keys_file"

# The real staging file lives under /etc and is root's alone; a redirected STG_ETC is the
# test and local-trial path lib.sh documents, so the root check follows the path.
if [ "$(id -u)" -ne 0 ] && [ "$STG_ETC" = "/etc/achilles-staging" ]; then
  stg_die "use-external-s3.sh must run as root (it writes $STG_ENV_FILE)"
fi

# A keys file anyone local can read would leak the bucket keys;
# require owner-only permission bits when stat can answer.
mode="$(stat -c %a "$keys_file" 2>/dev/null || true)"
if [ -n "$mode" ]; then
  case "$mode" in
    *[!0-9]*|"") ;;
    *)
      # %a drops a leading 0 (600 stays 600, 400 stays 400, 0640 becomes 640), so test the
      # numeric permission bits: group and other must both be 0.
      low8=$((8#$mode & 077))
      [ "$low8" -eq 0 ] || stg_die "keys file $keys_file must be owner-only (mode 600 or 400); refusing to read a group/world-readable keys file"
      ;;
  esac
fi

key_get() {
  sed -n "s/^${1}=//p" "$keys_file" | head -n1 | tr -d '\r'
}

r2_key_id="$(key_get R2_ACCESS_KEY_ID)"
r2_secret="$(key_get R2_SECRET_ACCESS_KEY)"
[ -n "$r2_key_id" ] || stg_die "R2_ACCESS_KEY_ID is missing in $keys_file"
[ -n "$r2_secret" ] || stg_die "R2_SECRET_ACCESS_KEY is missing in $keys_file"

endpoint="${R2_S3_ENDPOINT:-https://d115d6185074ecbb7c6c07aaefa1fec4.r2.cloudflarestorage.com}"
public_endpoint="${R2_S3_PUBLIC_ENDPOINT:-$endpoint}"
bucket="${R2_S3_BUCKET:-achilles}"
region="${R2_S3_REGION:-auto}"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_file="${STG_ENV_FILE}.bak-${stamp}"
(
  umask 077
  cp "$STG_ENV_FILE" "$backup_file"
  chmod 600 "$backup_file"
  [ "$(id -u)" -eq 0 ] && chown root:root "$backup_file" || true
)
stg_log "backed up $STG_ENV_FILE to $backup_file (600)"

# Upsert each name through awk with the values in the environment (never on awk's argv,
# where any local user could read them from /proc). The first line of a name is replaced
# and later duplicates dropped, so a re-run is idempotent.
upsert_env() {
  local tmp="$STG_ENV_FILE.tmp"
  (
    umask 077
    UPSERT_NAME="$1" UPSERT_VALUE="$2" awk '
      BEGIN { name = ENVIRON["UPSERT_NAME"]; value = ENVIRON["UPSERT_VALUE"]; done = 0; prefix = name "=" }
      index($0, prefix) == 1 {
        if (!done) { print name "=" value; done = 1 }
        next
      }
      { print }
      END { if (!done) print name "=" value }
    ' "$STG_ENV_FILE" >"$tmp"
    chmod 600 "$tmp"
    [ "$(id -u)" -eq 0 ] && chown root:root "$tmp" || true
    mv -f "$tmp" "$STG_ENV_FILE"
  )
}

upsert_env ACHILLES_S3_ENDPOINT "$endpoint"
upsert_env ACHILLES_S3_PUBLIC_ENDPOINT "$public_endpoint"
upsert_env ACHILLES_S3_BUCKET "$bucket"
upsert_env ACHILLES_S3_REGION "$region"
upsert_env ACHILLES_S3_ACCESS_KEY_ID "$r2_key_id"
upsert_env ACHILLES_S3_SECRET_ACCESS_KEY "$r2_secret"

# Egress has no scoped identity on R2, so when Egress keys already exist in staging.env
# (or Egress is on) point them at the same key pair; install.sh defaults them the same way
# for a file that has no Egress lines yet.
if stg_egress_enabled || grep -q '^ACHILLES_EGRESS_S3_ACCESS_KEY_ID=' "$STG_ENV_FILE"; then
  upsert_env ACHILLES_EGRESS_S3_ACCESS_KEY_ID "$r2_key_id"
  upsert_env ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY "$r2_secret"
fi

stg_log "external S3 configured in $STG_ENV_FILE (endpoint, public endpoint, bucket, region, key pair)"
stg_log "next: set the bucket CORS in the Cloudflare dashboard, run migrate-s3.sh if objects remain on SeaweedFS, then install.sh and smoke-s3.sh (docs/staging.md, External S3 (Cloudflare R2))"
