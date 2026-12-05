#!/usr/bin/env bash
# End-to-end staging probe: checks /ready and S3 SigV4 PUT/GET/DELETE through Caddy (plan W1-10, B5).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE"

env_get() {
  sed -n "s/^${1}=//p" "$STG_ENV_FILE" | head -n1
}

host="$(env_get ACHILLES_STAGING_HOST)"
app_port="$(env_get ACHILLES_APP_PORT)"; app_port="${app_port:-8443}"
s3_port="$(env_get ACHILLES_S3_PORT)"; s3_port="${s3_port:-8444}"
bucket="$(env_get ACHILLES_S3_BUCKET)"; bucket="${bucket:-achilles-staging}"
region="$(env_get ACHILLES_S3_REGION)"; region="${region:-us-east-1}"
access_key="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"
secret_key="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"

[ -n "$host" ] || stg_die "ACHILLES_STAGING_HOST is unset in $STG_ENV_FILE"
[ -n "$access_key" ] || stg_die "ACHILLES_S3_ACCESS_KEY_ID is unset in $STG_ENV_FILE"
[ -n "$secret_key" ] || stg_die "ACHILLES_S3_SECRET_ACCESS_KEY is unset in $STG_ENV_FILE"

tmpdir="$(mktemp -d)"
cert_file="$tmpdir/root.crt"
uploaded=0
deleted=0

curl_auth_config() {
  local esc_id esc_secret
  esc_id="$(printf '%s' "$access_key" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  esc_secret="$(printf '%s' "$secret_key" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf 'user = "%s:%s"\n' "$esc_id" "$esc_secret"
}

cleanup() {
  if [ "$uploaded" -eq 1 ] && [ "$deleted" -eq 0 ] && [ -s "$cert_file" ]; then
    curl_auth_config | curl -fsS --cacert "$cert_file" -K - \
      --aws-sigv4 "aws:amz:${region}:s3" \
      -X DELETE "$s3_url" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmpdir"
}
trap cleanup EXIT

caddy_cid="$(stg_compose ps -q caddy)"
[ -n "$caddy_cid" ] || stg_die "caddy container is not running"
docker cp "${caddy_cid}:${STG_CADDY_ROOT_IN_CONTAINER}" "$cert_file"

ready_url="https://${host}:${app_port}/ready"
ready_body="$(curl -fsS --cacert "$cert_file" "$ready_url")"
printf '%s\n' "$ready_body" | jq -e '.status == "ok"' >/dev/null \
  || stg_die "ready probe failed at $ready_url"
stg_log "ready probe ok: $ready_url"

ts="$(date -u +%Y%m%dT%H%M%SZ)"
key="_smoke/${ts}.txt"
s3_url="https://${host}:${s3_port}/${bucket}/${key}"
payload="achilles-staging-smoke-${ts}"

curl_auth_config | curl -fsS --cacert "$cert_file" -K - \
  --aws-sigv4 "aws:amz:${region}:s3" \
  -X PUT --data-binary "$payload" "$s3_url" >/dev/null
uploaded=1

got="$(curl_auth_config | curl -fsS --cacert "$cert_file" -K - \
  --aws-sigv4 "aws:amz:${region}:s3" \
  "$s3_url")"
[ "$got" = "$payload" ] || stg_die "S3 GET content mismatch for $key"

curl_auth_config | curl -fsS --cacert "$cert_file" -K - \
  --aws-sigv4 "aws:amz:${region}:s3" \
  -X DELETE "$s3_url" >/dev/null
deleted=1

stg_log "s3 SigV4 smoke ok: PUT/GET/DELETE $s3_url"
