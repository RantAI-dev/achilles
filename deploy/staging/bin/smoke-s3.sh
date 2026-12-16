#!/usr/bin/env bash
# End-to-end staging probe: checks /ready and S3 SigV4 PUT/GET/DELETE in both S3 modes
# (local SeaweedFS through Caddy :8444, or the external endpoint from staging.env), plus a
# CORS preflight for the app origin and a presigned GET's Content-Disposition.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE"
command -v python3 >/dev/null 2>&1 || stg_die "python3 is required for the presigned-GET probe"

host="$(env_get ACHILLES_STAGING_HOST)"
app_port="$(env_get ACHILLES_APP_PORT)"; app_port="${app_port:-8443}"
s3_port="$(env_get ACHILLES_S3_PORT)"; s3_port="${s3_port:-8444}"
bucket="$(env_get ACHILLES_S3_BUCKET)"; bucket="${bucket:-achilles-staging}"
region="$(env_get ACHILLES_S3_REGION)"; region="${region:-us-east-1}"
stg_xtrace_off
access_key="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"
secret_key="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"
endpoint_env="$(env_get ACHILLES_S3_ENDPOINT)"; endpoint_env="${endpoint_env%/}"
public_endpoint="$(env_get ACHILLES_S3_PUBLIC_ENDPOINT)"; public_endpoint="${public_endpoint%/}"

[ -n "$host" ] || stg_die "ACHILLES_STAGING_HOST is unset in $STG_ENV_FILE"
[ -n "$access_key" ] || stg_die "ACHILLES_S3_ACCESS_KEY_ID is unset in $STG_ENV_FILE"
[ -n "$secret_key" ] || stg_die "ACHILLES_S3_SECRET_ACCESS_KEY is unset in $STG_ENV_FILE"
stg_xtrace_restore

app_origin="https://${host}:${app_port}"
web_origin="$(env_get ACHILLES_WEB_ORIGIN)"
[ -n "$web_origin" ] && app_origin="${web_origin%/}"

# Local mode goes through Caddy's :8444 site (its CA signs the certificate); external mode
# talks to the public endpoint the server hands to browsers, with its public CA.
external_s3=0
s3_base="https://${host}:${s3_port}"
if [ -n "$endpoint_env" ] && [ "$endpoint_env" != "http://seaweedfs:8333" ]; then
  external_s3=1
  s3_base="${public_endpoint:-$endpoint_env}"
fi

tmpdir="$(mktemp -d)"
cert_file="$tmpdir/root.crt"
uploaded=0
deleted=0

curl_auth_config() {
  local esc_id esc_secret
  stg_xtrace_off
  esc_id="$(printf '%s' "$access_key" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  esc_secret="$(printf '%s' "$secret_key" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf 'user = "%s:%s"\n' "$esc_id" "$esc_secret"
  stg_xtrace_restore
}

cacert_args=()
if [ "$external_s3" -eq 0 ]; then
  cacert_args=(--cacert "$cert_file")
fi

cleanup() {
  if [ "$uploaded" -eq 1 ] && [ "$deleted" -eq 0 ]; then
    if [ "$external_s3" -eq 0 ] && [ ! -s "$cert_file" ]; then
      rm -rf "$tmpdir"
      return 0
    fi
    curl_auth_config | curl -fsS "${cacert_args[@]}" -K - \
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
s3_url="${s3_base}/${bucket}/${key}"
payload="achilles-staging-smoke-${ts}"

curl_auth_config | curl -fsS "${cacert_args[@]}" -K - \
  --aws-sigv4 "aws:amz:${region}:s3" \
  -X PUT --data-binary "$payload" "$s3_url" >/dev/null
uploaded=1

got="$(curl_auth_config | curl -fsS "${cacert_args[@]}" -K - \
  --aws-sigv4 "aws:amz:${region}:s3" \
  "$s3_url")"
[ "$got" = "$payload" ] || stg_die "S3 GET content mismatch for $key"

# CORS preflight, as a browser would send it (unsigned): the app origin must be allowed to
# PUT with every header the app sends (deploy/local/init-s3.sh sets the same list on
# SeaweedFS; docs/staging.md carries it for R2). On R2 this fails until the owner sets the
# bucket CORS; say so, and nothing else.
preflight_headers="$tmpdir/preflight.headers"
preflight_code="$(curl -sS -o /dev/null -w '%{http_code}' "${cacert_args[@]}" \
  -X OPTIONS "$s3_url" \
  -H "Origin: ${app_origin}" \
  -H "Access-Control-Request-Method: PUT" \
  -H "Access-Control-Request-Headers: content-type, content-disposition, x-amz-checksum-sha256" \
  -D "$preflight_headers" 2>/dev/null || true)"
preflight_code="${preflight_code:-000}"
allow_origin="$(tr -d '\r' <"$preflight_headers" | awk 'tolower($1) == "access-control-allow-origin:" { print $2; exit }')"
allow_methods="$(tr -d '\r' <"$preflight_headers" | awk 'tolower($1) == "access-control-allow-methods:" { $1=""; print }')"
allow_headers="$(tr -d '\r' <"$preflight_headers" | awk 'tolower($1) == "access-control-allow-headers:" { $1=""; print }')"
case "$preflight_code" in 200|204) : ;; *) allow_origin="" ;; esac
if [ "$allow_origin" != "$app_origin" ] && [ "$allow_origin" != "*" ]; then
  if [ "$external_s3" -eq 1 ]; then
    stg_die "CORS not set on the bucket: preflight from $app_origin answered HTTP $preflight_code without Access-Control-Allow-Origin; set the bucket CORS in the Cloudflare dashboard (docs/staging.md, External S3 (Cloudflare R2))"
  fi
  stg_die "CORS not set on the bucket: preflight from $app_origin answered HTTP $preflight_code without Access-Control-Allow-Origin; check the SeaweedFS bucket CORS (seaweedfs-init)"
fi
case "$(printf '%s' "$allow_methods" | tr '[:lower:]' '[:upper:]')" in
  *PUT*) : ;;
  *) stg_die "CORS not set on the bucket: preflight from $app_origin does not allow PUT; set the bucket CORS (docs/staging.md, External S3 (Cloudflare R2))" ;;
esac
allow_headers_norm=",$(printf '%s' "$allow_headers" | tr -d ' \r' | tr '[:upper:]' '[:lower:]'),"
for required_header in content-type content-disposition x-amz-checksum-sha256; do
  case "$allow_headers_norm" in
    *",$required_header,"*) : ;;
    *) stg_die "CORS not set on the bucket: preflight from $app_origin does not allow the $required_header header; set the bucket CORS (docs/staging.md, External S3 (Cloudflare R2))" ;;
  esac
done
stg_log "cors preflight ok: PUT from $app_origin"

# Presigned GET: the server signs response-content-disposition, and the answer must carry
# exactly that Content-Disposition (Caddy sets it for SeaweedFS, which ignores the signed
# value; R2 honours it itself).
disposition="attachment; filename=\"smoke.txt\"; filename*=UTF-8''smoke.txt"
stg_xtrace_off
presigned_url="$(SMOKE_S3_BASE="$s3_base" SMOKE_BUCKET="$bucket" SMOKE_KEY="$key" \
  SMOKE_REGION="$region" SMOKE_ACCESS_KEY_ID="$access_key" \
  SMOKE_SECRET_ACCESS_KEY="$secret_key" SMOKE_DISPOSITION="$disposition" \
  python3 -I - <<'PY' 2>/dev/null
import hashlib, hmac, os, urllib.parse
from datetime import datetime, timezone

base = os.environ["SMOKE_S3_BASE"].rstrip("/")
bucket = os.environ["SMOKE_BUCKET"]
key = os.environ["SMOKE_KEY"]
region = os.environ["SMOKE_REGION"]
access = os.environ["SMOKE_ACCESS_KEY_ID"]
secret = os.environ["SMOKE_SECRET_ACCESS_KEY"]
disposition = os.environ["SMOKE_DISPOSITION"]

parts = urllib.parse.urlsplit(base)
host = parts.netloc
now = datetime.now(timezone.utc)
amz_date = now.strftime("%Y%m%dT%H%M%SZ")
date_stamp = now.strftime("%Y%m%d")
scope = f"{date_stamp}/{region}/s3/aws4_request"
canonical_uri = "/" + urllib.parse.quote(bucket, safe="") + "/" + urllib.parse.quote(key, safe="/")
params = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": f"{access}/{scope}",
    "X-Amz-Date": amz_date,
    "X-Amz-Expires": "300",
    "X-Amz-SignedHeaders": "host",
    "response-content-disposition": disposition,
}
canonical_query = "&".join(
    f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(params[k], safe='')}"
    for k in sorted(params)
)
canonical_request = "\n".join([
    "GET", canonical_uri, canonical_query,
    f"host:{host}\n", "host", "UNSIGNED-PAYLOAD",
])
string_to_sign = "\n".join([
    "AWS4-HMAC-SHA256", amz_date, scope,
    hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
])

def sign(key_bytes, msg):
    return hmac.new(key_bytes, msg.encode("utf-8"), hashlib.sha256).digest()

k_date = sign(("AWS4" + secret).encode("utf-8"), date_stamp)
k_region = sign(k_date, region)
k_service = sign(k_region, "s3")
k_signing = sign(k_service, "aws4_request")
signature = hmac.new(
    k_signing, string_to_sign.encode("utf-8"), hashlib.sha256
).hexdigest()
print(f"{parts.scheme}://{host}{canonical_uri}?{canonical_query}&X-Amz-Signature={signature}")
PY
)" || stg_die "could not build the presigned GET probe URL"
[ -n "$presigned_url" ] || stg_die "could not build the presigned GET probe URL"

disp_headers="$tmpdir/disposition.headers"
# The presigned URL carries a signature, so it reaches curl through a config on stdin,
# never on its argv (readable by any local user from /proc/<pid>/cmdline).
presigned_esc="$(printf '%s' "$presigned_url" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf 'url = "%s"\n' "$presigned_esc" | curl -fsS "${cacert_args[@]}" -D "$disp_headers" -o /dev/null -K - \
  || stg_die "presigned GET failed"
stg_xtrace_restore
got_disposition="$(tr -d '\r' <"$disp_headers" | awk 'tolower($1) == "content-disposition:" { sub(/^[^:]*:[[:space:]]*/, ""); print; exit }')"
[ "$got_disposition" = "$disposition" ] \
  || stg_die "presigned GET Content-Disposition mismatch: got '$got_disposition', want signed value"
stg_log "presigned GET Content-Disposition ok"

curl_auth_config | curl -fsS "${cacert_args[@]}" -K - \
  --aws-sigv4 "aws:amz:${region}:s3" \
  -X DELETE "$s3_url" >/dev/null
deleted=1

stg_log "s3 SigV4 smoke ok: PUT/GET/DELETE $s3_url"
