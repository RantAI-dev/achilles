#!/usr/bin/env bash
# Switches staging.env to an external S3 endpoint (Cloudflare R2) using a root-only keys
# file. The keys file is never copied into staging.env's siblings, never printed, and the
# switch is idempotent: running it again with the same keys leaves one line per name.
# Takes the staging lock and writes staging.env in one atomic pass (one temp file, one mv),
# so a deploy rolling at the same moment cannot read a half-switched env file.
#
# The first switch (staging.env not yet external) keeps a root-only pre-switch copy at
# staging.env.pre-external beside the env file; that copy is never overwritten, and it is
# what "Go back to SeaweedFS" in docs/staging.md restores. The endpoint has no default:
# R2_S3_ENDPOINT (and optionally R2_S3_PUBLIC_ENDPOINT, R2_S3_BUCKET, R2_S3_REGION) come
# from the caller's environment.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

usage() {
  cat >&2 <<'EOF'
usage: R2_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com use-external-s3.sh <keys-file>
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

stg_lock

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

# Rotating keys on an already-external env must not silently reset bucket, region or the
# public endpoint to defaults: an unset override keeps the value staging.env already has.
# Only the first switch (not yet external) falls back to the documented defaults, and only
# the endpoint is ever required, because no default exists for it anywhere.
env_get() {
  sed -n "s/^${1}=//p" "$STG_ENV_FILE" | head -n1 | tr -d '\r'
}
already_external=0
stg_external_s3_enabled && already_external=1
endpoint="${R2_S3_ENDPOINT:-}"
if [ -z "$endpoint" ] && [ "$already_external" -eq 1 ]; then
  endpoint="$(env_get ACHILLES_S3_ENDPOINT)"
fi
[ -n "$endpoint" ] \
  || stg_die "R2_S3_ENDPOINT is required in the environment (for example https://<account-id>.r2.cloudflarestorage.com); there is no default endpoint"
public_endpoint="${R2_S3_PUBLIC_ENDPOINT:-}"
if [ -z "$public_endpoint" ] && [ "$already_external" -eq 1 ]; then
  public_endpoint="$(env_get ACHILLES_S3_PUBLIC_ENDPOINT)"
fi
public_endpoint="${public_endpoint:-$endpoint}"
bucket="${R2_S3_BUCKET:-}"
if [ -z "$bucket" ] && [ "$already_external" -eq 1 ]; then
  bucket="$(env_get ACHILLES_S3_BUCKET)"
fi
bucket="${bucket:-achilles}"
region="${R2_S3_REGION:-}"
if [ -z "$region" ] && [ "$already_external" -eq 1 ]; then
  region="$(env_get ACHILLES_S3_REGION)"
fi
region="${region:-auto}"
while [ "${endpoint%/}" != "$endpoint" ]; do endpoint="${endpoint%/}"; done
while [ "${public_endpoint%/}" != "$public_endpoint" ]; do public_endpoint="${public_endpoint%/}"; done

# Keep the pre-switch env exactly once: only the first switch (not already external) takes
# the copy, and an existing copy is never overwritten, so going back stays possible.
pre_external_file="${STG_ENV_FILE}.pre-external"
if stg_external_s3_enabled; then
  stg_log "staging.env already points at external S3; keeping $pre_external_file as it is"
elif [ -e "$pre_external_file" ]; then
  stg_log "keeping existing $pre_external_file (never overwritten)"
else
  (
    umask 077
    cp "$STG_ENV_FILE" "$pre_external_file"
    chmod 600 "$pre_external_file"
    [ "$(id -u)" -eq 0 ] && chown root:root "$pre_external_file" || true
  )
  stg_log "backed up $STG_ENV_FILE to $pre_external_file (600); restore it to go back to SeaweedFS"
fi

# Egress has no scoped identity on R2, so when Egress is on (or its keys already exist in
# staging.env) point them at the same key pair in the same pass; install.sh defaults them
# the same way for a file that has no Egress lines yet.
update_egress=0
if stg_egress_enabled || grep -q '^ACHILLES_EGRESS_S3_ACCESS_KEY_ID=' "$STG_ENV_FILE"; then
  update_egress=1
fi

# One awk pass writes every value (through the environment, never awk's argv, where any
# local user could read them from /proc) into one temp file, then a single mv switches
# staging.env. The first line of a name is replaced and later duplicates dropped.
tmp_file="$STG_ENV_FILE.tmp"
(
  umask 077
  V_ENDPOINT="$endpoint" V_PUBLIC="$public_endpoint" V_BUCKET="$bucket" \
  V_REGION="$region" V_KEY="$r2_key_id" V_SECRET="$r2_secret" \
  UPDATE_EGRESS="$update_egress" \
  awk '
    BEGIN {
      n = 6
      names[1] = "ACHILLES_S3_ENDPOINT";             vals[1] = ENVIRON["V_ENDPOINT"]
      names[2] = "ACHILLES_S3_PUBLIC_ENDPOINT";      vals[2] = ENVIRON["V_PUBLIC"]
      names[3] = "ACHILLES_S3_BUCKET";               vals[3] = ENVIRON["V_BUCKET"]
      names[4] = "ACHILLES_S3_REGION";               vals[4] = ENVIRON["V_REGION"]
      names[5] = "ACHILLES_S3_ACCESS_KEY_ID";        vals[5] = ENVIRON["V_KEY"]
      names[6] = "ACHILLES_S3_SECRET_ACCESS_KEY";    vals[6] = ENVIRON["V_SECRET"]
      if (ENVIRON["UPDATE_EGRESS"] == "1") {
        n = 8
        names[7] = "ACHILLES_EGRESS_S3_ACCESS_KEY_ID";     vals[7] = ENVIRON["V_KEY"]
        names[8] = "ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY"; vals[8] = ENVIRON["V_SECRET"]
      }
      for (i = 1; i <= n; i++) prefix[i] = names[i] "="
    }
    {
      replaced = 0
      for (i = 1; i <= n; i++) {
        if (index($0, prefix[i]) == 1) {
          if (!seen[i]) { print names[i] "=" vals[i]; seen[i] = 1 }
          replaced = 1
          break
        }
      }
      if (!replaced) print
    }
    END { for (i = 1; i <= n; i++) if (!seen[i]) print names[i] "=" vals[i] }
  ' "$STG_ENV_FILE" >"$tmp_file"
  chmod 600 "$tmp_file"
  [ "$(id -u)" -eq 0 ] && chown root:root "$tmp_file" || true
  mv -f "$tmp_file" "$STG_ENV_FILE"
)

stg_log "external S3 configured in $STG_ENV_FILE (endpoint, public endpoint, bucket, region, key pair)"
stg_log "next: run install.sh, then deploy.sh --reconcile, verify ACHILLES_S3_ENDPOINT on the server (and egress) containers, start achilles-staging-deploy.timer, then smoke-s3.sh (docs/staging.md, External S3 (Cloudflare R2))"
