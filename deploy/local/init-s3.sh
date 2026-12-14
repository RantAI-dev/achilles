#!/bin/sh
# Idempotently creates the local S3 bucket and sets browser upload/download CORS rules on SeaweedFS.
set -eu

S3_ENDPOINT="${S3_ENDPOINT:-http://seaweedfs:8333}"
S3_BUCKET="${ACHILLES_S3_BUCKET:-achilles-local}"
S3_REGION="${ACHILLES_S3_REGION:-us-east-1}"
S3_ACCESS_KEY_ID="${ACHILLES_S3_ACCESS_KEY_ID:-achilles-local-access-key}"
S3_SECRET_ACCESS_KEY="${ACHILLES_S3_SECRET_ACCESS_KEY:-achilles-local-secret-key}"
WEB_ORIGIN="${ACHILLES_WEB_ORIGIN:-http://localhost:5173}"

body_file="$(mktemp)"
cors_file="$(mktemp)"
trap 'rm -f "$body_file" "$cors_file"' EXIT

# Pass credentials via stdin (-K -) so S3 keys never appear on curl's argv.
curl_auth_config() {
  esc_id="$(printf '%s' "$S3_ACCESS_KEY_ID" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  esc_secret="$(printf '%s' "$S3_SECRET_ACCESS_KEY" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf 'user = "%s:%s"\n' "$esc_id" "$esc_secret"
}

status="$(curl_auth_config | curl -sS -o "$body_file" -w '%{http_code}' -X PUT \
  --aws-sigv4 "aws:amz:${S3_REGION}:s3" \
  -K - \
  "${S3_ENDPOINT}/${S3_BUCKET}")"

case "$status" in
  200)
    echo "init-s3: created bucket ${S3_BUCKET}"
    ;;
  409)
    if grep -Eq 'BucketAlreadyOwnedByYou|BucketAlreadyExists' "$body_file"; then
      echo "init-s3: bucket ${S3_BUCKET} already exists"
    else
      echo "init-s3: unexpected 409 creating bucket ${S3_BUCKET}" >&2
      cat "$body_file" >&2
      exit 1
    fi
    ;;
  *)
    echo "init-s3: failed to create bucket ${S3_BUCKET} (HTTP ${status})" >&2
    cat "$body_file" >&2
    exit 1
    ;;
esac

cat >"$cors_file" <<EOF
<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>${WEB_ORIGIN}</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedMethod>HEAD</AllowedMethod>
    <AllowedHeader>content-type</AllowedHeader>
    <AllowedHeader>content-disposition</AllowedHeader>
    <AllowedHeader>range</AllowedHeader>
    <AllowedHeader>x-amz-checksum-sha256</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>Accept-Ranges</ExposeHeader>
    <ExposeHeader>Content-Range</ExposeHeader>
    <ExposeHeader>Content-Length</ExposeHeader>
  </CORSRule>
</CORSConfiguration>
EOF

cors_status="$(curl_auth_config | curl -sS -o "$body_file" -w '%{http_code}' -X PUT \
  --aws-sigv4 "aws:amz:${S3_REGION}:s3" \
  -K - \
  -H "Content-Type: application/xml" \
  --data-binary "@${cors_file}" \
  "${S3_ENDPOINT}/${S3_BUCKET}?cors")"

case "$cors_status" in
  200|204)
    echo "init-s3: configured CORS for ${S3_BUCKET} (${WEB_ORIGIN})"
    ;;
  *)
    echo "init-s3: failed to configure CORS for ${S3_BUCKET} (HTTP ${cors_status})" >&2
    cat "$body_file" >&2
    exit 1
    ;;
esac
