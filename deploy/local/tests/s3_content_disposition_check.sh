#!/usr/bin/env bash
# Live check for the S3 public origin download-name rule (deploy/staging/edge/Caddyfile).
#
# Starts a real SeaweedFS (image and arguments from docker-compose.yml) and a real Caddy (the
# image pinned in deploy/staging/compose.yaml, running the global block plus the S3 site block
# extracted from the real Caddyfile), uploads objects, and checks presigned-URL downloads through
# Caddy, including the content-type, cache-control and security-header rewrites and a raw
# multipart object. Every 200 below also proves Caddy forwarded path, query and Host unchanged,
# because the SigV4 signature covers all three. Needs docker, curl and python3. Not named
# *_test.sh: the gate runs those without a Docker daemon, and this check needs one.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
compose_file="$repo_root/docker-compose.yml"
staging_compose="$repo_root/deploy/staging/compose.yaml"
caddyfile_src="$repo_root/deploy/staging/edge/Caddyfile"
web_dockerfile="$repo_root/deploy/staging/web.Dockerfile"
init_s3="$repo_root/deploy/local/init-s3.sh"
s3_json="$repo_root/deploy/local/seaweedfs-s3.json"
# shellcheck source=../../staging/bin/lib.sh
. "$repo_root/deploy/staging/bin/lib.sh"

# The S3 credentials are read and exported with xtrace off, so bash -x prints none of them (lib.sh).
stg_xtrace_off
access_key="${ACHILLES_S3_ACCESS_KEY_ID:-achilles-local-access-key}"
secret_key="${ACHILLES_S3_SECRET_ACCESS_KEY:-achilles-local-secret-key}"
s3_region="${ACHILLES_S3_REGION:-us-east-1}"
bucket="${ACHILLES_S3_BUCKET:-achilles-local}"
web_origin="${ACHILLES_WEB_ORIGIN:-http://localhost:5173}"
export ACHILLES_S3_ACCESS_KEY_ID="$access_key"
export ACHILLES_S3_SECRET_ACCESS_KEY="$secret_key"
export ACHILLES_S3_REGION="$s3_region"
stg_xtrace_restore

# Image pins are read from the files that pin them; the SeaweedFS arguments are the compose ones.
sw_image="$(sed -n 's/^    image: \(chrislusf\/seaweedfs:[^ ]*\)$/\1/p' "$compose_file" | head -n 1)"
caddy_image="$(awk '
  /^services:/ { in_s = 1; next }
  /^[a-zA-Z0-9_-]+:/ { in_s = 0 }
  in_s && /^  caddy:[[:space:]]*$/ { in_c = 1; next }
  in_s && in_c && /^  [a-zA-Z0-9_-]+:[[:space:]]*$/ { in_c = 0 }
  in_s && in_c && $1 == "image:" { print $2; exit }
' "$staging_compose")"
if [ -z "$caddy_image" ]; then
  caddy_image="$(sed -n 's/^FROM \(caddy:[^ ]*\) AS runtime$/\1/p' "$web_dockerfile" | head -n 1)"
fi
sw_args=(server -s3 -s3.port=8333 -s3.config=/etc/seaweedfs/s3.json -dir=/data)

prefix="achilles-s3-disposition-check"
sw_name="$prefix-swfs"
caddy_name="$prefix-caddy"
network_name="$prefix-net"
sw_volume="$prefix-swdata"
caddy_data_volume="$prefix-caddy-data"
caddy_config_volume="$prefix-caddy-config"

free_port() {
  python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}
sw_port="${ACHILLES_S3_CHECK_SWFS_PORT:-$(free_port)}"
caddy_port="${ACHILLES_S3_CHECK_CADDY_PORT:-$(free_port)}"
sw_base="http://127.0.0.1:$sw_port"
public_host="127.0.0.1:$caddy_port"
public_base="https://$public_host"

tmpdir="$(mktemp -d)"
hdr_file="$tmpdir/headers.txt"
body_file="$tmpdir/body.bin"
failures=0
problems=""

remove_own() {
  docker rm -fv "$sw_name" "$caddy_name" >/dev/null 2>&1 || true
  docker network rm "$network_name" >/dev/null 2>&1 || true
  docker volume rm "$sw_volume" "$caddy_data_volume" "$caddy_config_volume" >/dev/null 2>&1 || true
}
cleanup() {
  remove_own
  rm -rf "$tmpdir"
}
trap cleanup EXIT

die() {
  printf 'FAIL setup: %s\n' "$*" >&2
  exit 1
}

ok() {
  printf 'ok %s\n' "$1"
}

bad() {
  printf 'FAIL %s: %s\n' "$1" "$2" >&2
  failures=$((failures + 1))
}

expect_eq() {
  if [ "$2" != "$3" ]; then
    problems="${problems:+$problems; }$1 expected [$2] got [$3]"
  fi
}

finish_check() {
  if [ -z "$problems" ]; then
    ok "$1"
  else
    bad "$1" "$problems"
  fi
  problems=""
}

hdr_value() {
  hdr_count="$(grep -ci "^$1:" "$hdr_file" || true)"
  hdr_first="$(grep -i "^$1:" "$hdr_file" | head -n 1 | sed 's/^[^:]*:[[:space:]]*//' | tr -d '\r' || true)"
}

hdr_has() {
  local lines
  lines="$(grep -i "^$1:" "$hdr_file" || true)"
  grep -qiF -- "$2" <<<"$lines"
}

expect_cache_private() {
  hdr_value "Cache-Control"
  expect_eq "Cache-Control count" "1" "$hdr_count"
  expect_eq "Cache-Control" "private, no-store" "$hdr_first"
}

expect_no_cache_private() {
  local cc_lines
  cc_lines="$(grep -i '^Cache-Control:' "$hdr_file" || true)"
  if grep -qiF -- "private, no-store" <<<"$cc_lines"; then
    problems="${problems:+$problems; }Cache-Control is private, no-store"
  fi
}

expect_security_headers() {
  hdr_value "X-Content-Type-Options"
  expect_eq "X-Content-Type-Options count" "1" "$hdr_count"
  expect_eq "X-Content-Type-Options" "nosniff" "$hdr_first"
  hdr_value "Referrer-Policy"
  expect_eq "Referrer-Policy count" "1" "$hdr_count"
  expect_eq "Referrer-Policy" "no-referrer" "$hdr_first"
}

auth_config() {
  stg_xtrace_off
  printf 'user = "%s:%s"\n' "$access_key" "$secret_key"
  stg_xtrace_restore
}

presign() {
  local method="$1" path="$2"
  shift 2
  python3 "$tmpdir/presign.py" "$method" "$public_host" "$path" "$@"
}

command -v docker >/dev/null 2>&1 || die "docker not found"
command -v python3 >/dev/null 2>&1 || die "python3 not found"
command -v curl >/dev/null 2>&1 || die "curl not found"
[ -n "$sw_image" ] || die "no SeaweedFS image found in $compose_file"
[ -n "$caddy_image" ] || die "no Caddy image found in $staging_compose or $web_dockerfile"
grep -qF '"server", "-s3", "-s3.port=8333", "-s3.config=/etc/seaweedfs/s3.json", "-dir=/data"' "$compose_file" \
  || die "SeaweedFS arguments in $compose_file changed; update sw_args in this check"

# The Caddy config under test is the global block plus the S3 site block of the real Caddyfile.
extract_s3_block() {
  awk '
    BEGIN { depth = 0; printing = 0; found = 0 }
    /^https:\/\/[{]\$ACHILLES_STAGING_HOST[}]:8444 [{]/ { printing = 1; found = 1 }
    printing {
      print
      opens = gsub(/[{]/, "{")
      closes = gsub(/[}]/, "}")
      depth += opens - closes
      if (depth == 0) exit
    }
    END { if (!found) exit 1 }
  ' "$caddyfile_src"
}
extract_global_block() {
  awk '/^[{]$/ { printing = 1 } printing { print } printing && /^[}]$/ { exit }' "$caddyfile_src"
}
caddyfile_test="$tmpdir/Caddyfile.check"
{
  extract_global_block
  printf '\n'
  extract_s3_block
} >"$caddyfile_test" || die "could not extract the S3 site block from $caddyfile_src"
grep -qF 'reverse_proxy seaweedfs:8333' "$caddyfile_test" || die "extracted Caddyfile has no S3 reverse_proxy"

# Query signer mirroring crates/achilles-blobs/src/sigv4.rs presign_url (host-only signed headers,
# UNSIGNED-PAYLOAD, SigV4 unreserved encoding, pairs sorted after encoding).
cat >"$tmpdir/presign.py" <<'PYEOF'
import hashlib
import hmac
import os
import sys
from datetime import datetime, timezone
from urllib.parse import quote


def enc(value):
    return quote(value, safe="")


def main():
    method, host, path = sys.argv[1], sys.argv[2], sys.argv[3]
    pairs = []
    for arg in sys.argv[4:]:
        key, _, value = arg.partition("=")
        pairs.append((key, value))
    access = os.environ["ACHILLES_S3_ACCESS_KEY_ID"]
    secret = os.environ["ACHILLES_S3_SECRET_ACCESS_KEY"]
    region = os.environ.get("ACHILLES_S3_REGION", "us-east-1")
    now = datetime.now(timezone.utc)
    date_stamp = now.strftime("%Y%m%d")
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    scope = f"{date_stamp}/{region}/s3/aws4_request"
    extra = [
        ("X-Amz-Algorithm", "AWS4-HMAC-SHA256"),
        ("X-Amz-Credential", f"{access}/{scope}"),
        ("X-Amz-Date", amz_date),
        ("X-Amz-Expires", "300"),
        ("X-Amz-SignedHeaders", "host"),
    ]
    encoded_pairs = sorted((enc(k), enc(v)) for k, v in pairs + extra)
    canonical_query = "&".join(f"{k}={v}" for k, v in encoded_pairs)
    canonical_uri = "/".join(enc(seg) for seg in path.split("/"))
    canonical_request = "\n".join(
        [method, canonical_uri, canonical_query, f"host:{host}\n", "host", "UNSIGNED-PAYLOAD"]
    )

    def sign(key, msg):
        return hmac.new(key, msg.encode(), hashlib.sha256).digest()

    k = sign(("AWS4" + secret).encode(), date_stamp)
    k = sign(k, region)
    k = sign(k, "s3")
    k = sign(k, "aws4_request")
    string_to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical_request.encode()).hexdigest()]
    )
    signature = hmac.new(k, string_to_sign.encode(), hashlib.sha256).hexdigest()
    print(f"https://{host}{canonical_uri}?{canonical_query}&X-Amz-Signature={signature}")


if __name__ == "__main__":
    main()
PYEOF

docker run --rm -e ACHILLES_STAGING_HOST=127.0.0.1 \
  -v "$caddyfile_test:/etc/caddy/Caddyfile:ro" "$caddy_image" \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
  || die "extracted Caddyfile does not validate with $caddy_image"

remove_own
docker network create "$network_name" >/dev/null 2>&1 || die "docker network create failed"
docker run -d --name "$sw_name" --network "$network_name" --network-alias seaweedfs \
  -p "127.0.0.1:$sw_port:8333" \
  -v "$s3_json:/etc/seaweedfs/s3.json:ro" \
  -v "$sw_volume:/data" \
  "$sw_image" "${sw_args[@]}" >/dev/null || die "SeaweedFS container did not start"

sw_ready=0
for _ in $(seq 1 45); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$sw_base/" 2>/dev/null || true)"
  case "$code" in
    200 | 403) sw_ready=1; break ;;
  esac
  sleep 2
done
if [ "$sw_ready" != 1 ]; then
  docker logs "$sw_name" 2>&1 | tail -n 20 >&2
  die "SeaweedFS did not become ready on $sw_base"
fi

docker run -d --name "$caddy_name" --network "$network_name" \
  -p "127.0.0.1:$caddy_port:8444" \
  -e ACHILLES_STAGING_HOST=127.0.0.1 \
  -v "$caddyfile_test:/etc/caddy/Caddyfile:ro" \
  -v "$caddy_data_volume:/var/lib/caddy/data" \
  -v "$caddy_config_volume:/var/lib/caddy/config" \
  "$caddy_image" >/dev/null || die "Caddy container did not start"

caddy_ready=0
for _ in $(seq 1 30); do
  code="$(curl -sk -o /dev/null -w '%{http_code}' "$public_base/" 2>/dev/null || true)"
  if [ "$code" != "000" ] && [ -n "$code" ]; then
    caddy_ready=1
    break
  fi
  sleep 2
done
if [ "$caddy_ready" != 1 ]; then
  docker logs "$caddy_name" 2>&1 | tail -n 20 >&2
  die "Caddy did not become ready on $public_base"
fi

# Bucket and CORS come from the real init script, so the preflight check sees its rules.
# The init script gets the S3 keys as environment prefixes, which bash -x would print, so xtrace is off.
stg_xtrace_off
init_out="$(S3_ENDPOINT="$sw_base" ACHILLES_S3_BUCKET="$bucket" ACHILLES_S3_REGION="$s3_region" \
  ACHILLES_S3_ACCESS_KEY_ID="$access_key" ACHILLES_S3_SECRET_ACCESS_KEY="$secret_key" \
  ACHILLES_WEB_ORIGIN="$web_origin" sh "$init_s3" 2>&1)"
init_rc=$?
stg_xtrace_restore
[ "$init_rc" -eq 0 ] || die "init-s3.sh failed: $init_out"

payload_file="$tmpdir/payload.bin"
printf 'hello-range-content-0123456789' >"$payload_file"
big_file="$tmpdir/big.bin"
python3 -c 'import sys; sys.stdout.buffer.write(bytes(range(256)) * 1024)' >"$big_file"
big_sha="$(sha256sum "$big_file" | cut -d ' ' -f 1)"

upload() {
  local src="$1" key="$2" status
  status="$(auth_config | curl -sS -K - --aws-sigv4 "aws:amz:$s3_region:s3" \
    -X PUT --data-binary @"$src" -o /dev/null -w '%{http_code}' "$sw_base/$bucket/$key")"
  [ "$status" = "200" ] || die "upload of $key failed with HTTP $status"
}
upload "$payload_file" "check/obj.mp4"
upload "$big_file" "check/big.mp4"

# Typed upload with known upstream headers, for the content-type rewrite cases below.
upload_typed() {
  local src="$1" key="$2" ctype="$3" cdisp="$4" status
  status="$(auth_config | curl -sS -K - --aws-sigv4 "aws:amz:$s3_region:s3" \
    -X PUT --data-binary @"$src" -H "Content-Type: $ctype" -H "Content-Disposition: $cdisp" \
    -o /dev/null -w '%{http_code}' "$sw_base/$bucket/$key")"
  [ "$status" = "200" ] || die "upload of $key failed with HTTP $status"
}
upload_typed "$payload_file" "check/typed.mp4" "video/mp4" 'inline; filename="typed.mp4"'

# Expected disposition strings, as content_disposition_for builds them (see its unit test).
fancy_attachment="attachment; filename=\"Q4 _Board_ r_sum_ _1_.mp4\"; filename*=UTF-8''Q4%20%22Board%22%20r%C3%A9sum%C3%A9%20%281%29.mp4"
fancy_inline="inline; filename=\"Q4 _Board_ r_sum_ _1_.mp4\"; filename*=UTF-8''Q4%20%22Board%22%20r%C3%A9sum%C3%A9%20%281%29.mp4"
simple_attachment="attachment; filename=\"a b.mp4\"; filename*=UTF-8''a%20b.mp4"
upstream_obj_cd="inline; filename=\"obj.mp4\""
obj_path="/$bucket/check/obj.mp4"
typed_path="/$bucket/check/typed.mp4"
upstream_typed_cd='inline; filename="typed.mp4"'

fetch_url() {
  curl -sk -D "$hdr_file" -o "$body_file" -w '%{http_code}' "$1"
}

# Premise of the edge rewrite: SeaweedFS answers its stored type and disposition and ignores the
# signed overrides. If it ever honours them, this fails and the rewrite and docs need a review.
presign_sw() {
  local method="$1" path="$2"
  shift 2
  python3 "$tmpdir/presign.py" "$method" "127.0.0.1:$sw_port" "$path" "$@"
}
sw_url="$(presign_sw GET "$typed_path" "response-content-disposition=$simple_attachment" "response-content-type=image/png")"
sw_url="${sw_url/https:/http:}"
status="$(curl -s -D "$hdr_file" -o /dev/null -w '%{http_code}' "$sw_url")"
hdr_value "Content-Type"
expect_eq "SeaweedFS status" "200" "$status"
expect_eq "SeaweedFS Content-Type" "video/mp4" "$hdr_first"
hdr_value "Content-Disposition"
expect_eq "SeaweedFS Content-Disposition" "$upstream_typed_cd" "$hdr_first"
finish_check "SeaweedFS 3.97 ignores the signed content type and disposition overrides"

url="$(presign GET "$obj_path" "response-content-disposition=$fancy_attachment")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition count" "1" "$hdr_count"
expect_eq "Content-Disposition" "$fancy_attachment" "$hdr_first"
cmp -s "$body_file" "$payload_file" || problems="${problems:+$problems; }body differs from upload"
expect_cache_private
expect_security_headers
finish_check "attachment with quotes, spaces and non-ASCII filename"

url="$(presign GET "$obj_path" "response-content-disposition=$fancy_inline")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition count" "1" "$hdr_count"
expect_eq "Content-Disposition" "$fancy_inline" "$hdr_first"
cmp -s "$body_file" "$payload_file" || problems="${problems:+$problems; }body differs from upload"
finish_check "inline with quotes, spaces and non-ASCII filename"

url="$(presign GET "/$bucket/check/big.mp4" "response-content-disposition=$simple_attachment")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$simple_attachment" "$hdr_first"
expect_eq "body sha256" "$big_sha" "$(sha256sum "$body_file" | cut -d ' ' -f 1)"
finish_check "attachment body intact on a 256 KiB object"

url="$(presign GET "$obj_path" "response-content-disposition=$simple_attachment")"
status="$(curl -sk -D "$hdr_file" -o "$body_file" -w '%{http_code}' -H "Range: bytes=10-19" "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "206" "$status"
expect_eq "Content-Disposition" "$simple_attachment" "$hdr_first"
hdr_value "Content-Range"
expect_eq "Content-Range" "bytes 10-19/30" "$hdr_first"
dd if="$payload_file" of="$tmpdir/slice.bin" bs=1 skip=10 count=10 status=none 2>/dev/null
cmp -s "$body_file" "$tmpdir/slice.bin" || problems="${problems:+$problems; }range body differs from payload slice"
expect_cache_private
expect_security_headers
finish_check "range request streams 206 with Content-Range"

url="$(presign HEAD "$obj_path" "response-content-disposition=$fancy_attachment")"
status="$(curl -sk --head -D "$hdr_file" -o /dev/null -w '%{http_code}' "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$fancy_attachment" "$hdr_first"
hdr_value "ETag"
obj_etag="$hdr_first"
hdr_value "Content-Length"
expect_eq "Content-Length" "30" "$hdr_first"
expect_cache_private
finish_check "HEAD carries the disposition and length"

url="$(presign GET "$obj_path" "response-content-disposition=$simple_attachment")"
status="$(curl -sk -D "$hdr_file" -o "$body_file" -w '%{http_code}' -H "If-None-Match: $obj_etag" "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "304" "$status"
expect_eq "Content-Disposition count" "0" "$hdr_count"
finish_check "304 carries no disposition from the query value"

status="$(curl -sk -D "$hdr_file" -o "$body_file" -w '%{http_code}' -H 'If-Match: "achilles-no-such-etag"' "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "412" "$status"
expect_eq "Content-Disposition count" "0" "$hdr_count"
finish_check "412 carries no disposition from the query value"

status="$(curl -sk -D "$hdr_file" -o "$body_file" -w '%{http_code}' -H 'Range: bytes=9999-10000' "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "416" "$status"
expect_eq "Content-Disposition count" "0" "$hdr_count"
finish_check "416 carries no disposition from the query value"

url="$(presign GET "$obj_path" "response-content-disposition=$simple_attachment")"
case "${url: -1}" in
  0) tampered="${url%?}1" ;;
  *) tampered="${url%?}0" ;;
esac
status="$(fetch_url "$tampered")"
hdr_value "Content-Disposition"
expect_eq "status" "403" "$status"
expect_eq "Content-Disposition count" "0" "$hdr_count"
expect_no_cache_private
expect_security_headers
finish_check "tampered signature is 403 without the header"

url="$(presign GET "/$bucket/check/missing.mp4" "response-content-disposition=$simple_attachment")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "404" "$status"
expect_eq "Content-Disposition count" "0" "$hdr_count"
expect_no_cache_private
expect_security_headers
finish_check "missing object is 404 without the header"

url="$(presign GET "$obj_path")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$upstream_obj_cd" "$hdr_first"
expect_cache_private
expect_security_headers
finish_check "no disposition value keeps the upstream header"

evil=$'attachment; filename="a\r\nInjected: x.mp4"; filename*=UTF-8\'\'a.mp4'
url="$(presign GET "$obj_path" "response-content-disposition=$evil")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "500" "$status"
expect_eq "Content-Disposition count" "0" "$hdr_count"
grep -q '<Code>InternalError</Code>' "$body_file" \
  || problems="${problems:+$problems; }body is not SeaweedFS's own error answer"
if grep -qi '^Injected:' "$hdr_file"; then
  problems="${problems:+$problems; }injected header present"
fi
finish_check "CR LF value is ignored (SeaweedFS itself answers 500, no added header)"

url="$(presign GET "$obj_path" "response-content-disposition=$simple_attachment" "response-content-disposition=$simple_attachment")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$upstream_obj_cd" "$hdr_first"
finish_check "value given twice is ignored"

bad_form="attachment; filename=\"a.mp4\"; evil=\"x\""
url="$(presign GET "$obj_path" "response-content-disposition=$bad_form")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$upstream_obj_cd" "$hdr_first"
finish_check "value not matching the signed form is ignored"

url="$(presign PUT "/$bucket/check/put.bin" "response-content-disposition=$simple_attachment")"
status="$(curl -sk -X PUT --data-binary @"$payload_file" -D "$hdr_file" -o "$body_file" -w '%{http_code}' "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition count" "0" "$hdr_count"
expect_no_cache_private
expect_security_headers
finish_check "PUT gets no added header"

status="$(curl -sk -X OPTIONS -D "$hdr_file" -o /dev/null -w '%{http_code}' \
  -H "Origin: $web_origin" -H "Access-Control-Request-Method: GET" \
  -H "Access-Control-Request-Headers: range" "$public_base$obj_path")"
expect_eq "status" "200" "$status"
hdr_value "Access-Control-Allow-Origin"
expect_eq "Access-Control-Allow-Origin" "$web_origin" "$hdr_first"
hdr_has "Access-Control-Allow-Headers" "range" \
  || problems="${problems:+$problems; }Access-Control-Allow-Headers lacks range"
hdr_has "Access-Control-Allow-Methods" "GET" \
  || problems="${problems:+$problems; }Access-Control-Allow-Methods lacks GET"
for exposed in ETag Accept-Ranges Content-Range Content-Length; do
  hdr_has "Access-Control-Expose-Headers" "$exposed" \
    || problems="${problems:+$problems; }Access-Control-Expose-Headers lacks $exposed"
done
expect_no_cache_private
expect_security_headers
finish_check "CORS preflight allows range and exposes range headers"

url="$(presign GET "$typed_path" "response-content-disposition=$simple_attachment" "response-content-type=image/png")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition count" "1" "$hdr_count"
expect_eq "Content-Disposition" "$simple_attachment" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type count" "1" "$hdr_count"
expect_eq "Content-Type" "image/png" "$hdr_first"
expect_cache_private
expect_security_headers
cmp -s "$body_file" "$payload_file" || problems="${problems:+$problems; }body differs from upload"
finish_check "allowlisted content type and disposition rewrite together"

url="$(presign GET "$typed_path" "response-content-disposition=$simple_attachment")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$simple_attachment" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type" "video/mp4" "$hdr_first"
expect_cache_private
finish_check "disposition rewrite leaves the upstream content type"

url="$(presign GET "$typed_path" "response-content-type=image/png")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$upstream_typed_cd" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type" "image/png" "$hdr_first"
expect_cache_private
finish_check "content type rewrite leaves the upstream disposition"

url="$(presign GET "$typed_path" "response-content-disposition=$simple_attachment" "response-content-type=text/html")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$simple_attachment" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type" "video/mp4" "$hdr_first"
expect_cache_private
finish_check "non-allowlisted content type is not applied"

url="$(presign GET "$typed_path" "response-content-disposition=$simple_attachment" "response-content-type=image/png" "response-content-type=image/png")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$simple_attachment" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type" "video/mp4" "$hdr_first"
finish_check "repeated content type is rejected, disposition still rewrites"

url="$(presign GET "$typed_path" "response-content-disposition=$simple_attachment" "response-content-disposition=$simple_attachment" "response-content-type=image/png")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$upstream_typed_cd" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type" "image/png" "$hdr_first"
finish_check "repeated disposition is rejected, content type still rewrites"

# Raw S3 multipart object, signed by this script with header auth direct to SeaweedFS (like the
# single PUTs above); the assertions below read it back through Caddy like every other case.
multi_key="check/multi.mp4"
multi_path="/$bucket/$multi_key"
create_out="$(auth_config | curl -sS -K - --aws-sigv4 "aws:amz:$s3_region:s3" -X POST \
  -H "Content-Type: video/mp4" -H 'Content-Disposition: inline; filename="multi.mp4"' \
  "$sw_base/$bucket/$multi_key?uploads")" || die "CreateMultipartUpload failed"
upload_id="$(printf '%s' "$create_out" | sed -n 's/.*<UploadId>\([^<]*\)<\/UploadId>.*/\1/p')"
[ -n "$upload_id" ] || die "CreateMultipartUpload gave no UploadId: $create_out"
# S3 requires every part but the last to be at least 5 MiB, so part 1 is exactly 5 MiB.
part1_file="$tmpdir/part1.bin"
python3 -c 'import sys; sys.stdout.buffer.write(bytes(range(256)) * 20480)' >"$part1_file"
part_etag() {
  local n="$1" src="$2" etag status
  status="$(auth_config | curl -sS -K - --aws-sigv4 "aws:amz:$s3_region:s3" -X PUT \
    --data-binary @"$src" -D "$hdr_file" -o /dev/null -w '%{http_code}' \
    "$sw_base/$bucket/$multi_key?partNumber=$n&uploadId=$upload_id")"
  [ "$status" = "200" ] || die "UploadPart $n failed with HTTP $status"
  hdr_value "ETag"
  etag="$hdr_first"
  [ -n "$etag" ] || die "UploadPart $n gave no ETag"
  printf '%s' "$etag"
}
etag1="$(part_etag 1 "$part1_file")"
etag2="$(part_etag 2 "$payload_file")"
printf '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>%s</ETag></Part><Part><PartNumber>2</PartNumber><ETag>%s</ETag></Part></CompleteMultipartUpload>' "$etag1" "$etag2" >"$tmpdir/complete.xml"
complete_out="$(auth_config | curl -sS -K - --aws-sigv4 "aws:amz:$s3_region:s3" -X POST \
  --data-binary @"$tmpdir/complete.xml" -H "Content-Type: application/xml" \
  "$sw_base/$bucket/$multi_key?uploadId=$upload_id")" || die "CompleteMultipartUpload failed"
grep -q '<Error>' <<<"$complete_out" && die "CompleteMultipartUpload answered an error: $complete_out"
grep -q '<CompleteMultipartUploadResult' <<<"$complete_out" || die "CompleteMultipartUpload gave no result: $complete_out"
cat "$part1_file" "$payload_file" >"$tmpdir/multi-expected.bin"

url="$(presign GET "$multi_path" "response-content-disposition=$fancy_attachment" "response-content-type=image/png")"
status="$(fetch_url "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition count" "1" "$hdr_count"
expect_eq "Content-Disposition" "$fancy_attachment" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type count" "1" "$hdr_count"
expect_eq "Content-Type" "image/png" "$hdr_first"
expect_cache_private
expect_security_headers
cmp -s "$body_file" "$tmpdir/multi-expected.bin" || problems="${problems:+$problems; }multipart body differs from its parts"
finish_check "multipart object rewrites disposition and content type through Caddy"

url="$(presign HEAD "$multi_path" "response-content-disposition=$simple_attachment")"
status="$(curl -sk --head -D "$hdr_file" -o /dev/null -w '%{http_code}' "$url")"
hdr_value "Content-Disposition"
expect_eq "status" "200" "$status"
expect_eq "Content-Disposition" "$simple_attachment" "$hdr_first"
hdr_value "Content-Type"
expect_eq "Content-Type" "video/mp4" "$hdr_first"
expect_cache_private
finish_check "multipart HEAD keeps upstream type with rewritten disposition"

# Error log case: with SeaweedFS stopped, Caddy answers 502 and http.log.error writes the
# request URI. The signature and credential query values must not reach the log, while the
# rest of the error line (path and other query values) stays.
docker stop "$sw_name" >/dev/null 2>&1 || die "could not stop SeaweedFS for the log case"
log_sigs=()
for method in GET HEAD PUT; do
  url="$(presign "$method" "$obj_path" "response-content-disposition=$simple_attachment")"
  log_sigs+=("${url##*X-Amz-Signature=}")
  if [ "$method" = "HEAD" ]; then
    status="$(curl -sk --head -D "$hdr_file" -o /dev/null -w '%{http_code}' "$url")"
  elif [ "$method" = "PUT" ]; then
    status="$(curl -sk -X PUT --data-binary @"$payload_file" -D "$hdr_file" -o "$body_file" -w '%{http_code}' "$url")"
  else
    status="$(fetch_url "$url")"
  fi
  expect_eq "$method status with SeaweedFS stopped" "502" "$status"
done
sleep 2
docker logs "$caddy_name" >"$tmpdir/caddy-log.txt" 2>&1
for sig in "${log_sigs[@]}"; do
  grep -qF -- "$sig" "$tmpdir/caddy-log.txt" \
    && problems="${problems:+$problems; }error log holds a signature value"
done
grep -q 'X-Amz-Credential=' "$tmpdir/caddy-log.txt" \
  && problems="${problems:+$problems; }error log holds the credential parameter"
# The key ID is a secret for this check's trace: the grep reads it with xtrace off (lib.sh).
stg_xtrace_off
grep -qF -- "$access_key" "$tmpdir/caddy-log.txt" \
  && problems="${problems:+$problems; }error log holds the credential value"
stg_xtrace_restore
grep -q 'http\.log\.error' "$tmpdir/caddy-log.txt" \
  || problems="${problems:+$problems; }error log line is missing"
grep -qF -- '/check/obj.mp4' "$tmpdir/caddy-log.txt" \
  || problems="${problems:+$problems; }error log lost the request path"
grep -q 'X-Amz-Algorithm=AWS4-HMAC-SHA256' "$tmpdir/caddy-log.txt" \
  || problems="${problems:+$problems; }error log lost the other query values"
finish_check "error log keeps the URI without signature or credential"

if [ "$failures" -gt 0 ]; then
  printf 's3_content_disposition_check: %d check(s) failed\n' "$failures" >&2
  exit 1
fi
printf 's3_content_disposition_check: all checks passed\n'
