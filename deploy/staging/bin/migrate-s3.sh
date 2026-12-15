#!/usr/bin/env bash
# Copies every object from the local SeaweedFS bucket to the external bucket (Cloudflare
# R2), keeping keys and content types. Prints counts only: never a key, never object
# contents, never a secret. Idempotent: an object already at the destination with the same
# size is skipped, so a failed run can simply be run again. Run it BEFORE
# use-external-s3.sh replaces the local keys in staging.env.
#
# The copy runs here, on the VM, with the host's python3 (standard library only, SigV4
# signed below). The source is reached through Caddy's public :8444 site, trusting the CA
# copied out of the caddy container, because SeaweedFS publishes no host port.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

usage() {
  cat >&2 <<'EOF'
usage: migrate-s3.sh <r2-keys-file>
  keys-file  root-only file with R2_ACCESS_KEY_ID=... and R2_SECRET_ACCESS_KEY=... lines
EOF
}

[ $# -eq 1 ] || { usage; exit 2; }
keys_file="$1"
case "$keys_file" in -h|--help) usage; exit 0 ;; esac

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE (run install.sh first)"
[ -f "$keys_file" ] && [ -r "$keys_file" ] \
  || stg_die "keys file is missing or unreadable: $keys_file"
command -v python3 >/dev/null 2>&1 || stg_die "python3 is required for migrate-s3.sh"

env_get() {
  sed -n "s/^${1}=//p" "$STG_ENV_FILE" | head -n1 | tr -d '\r'
}
key_get() {
  sed -n "s/^${1}=//p" "$keys_file" | head -n1 | tr -d '\r'
}

# Same owner-only rule as use-external-s3.sh: a readable keys file would leak the bucket keys.
mode="$(stat -c %a "$keys_file" 2>/dev/null || true)"
if [ -n "$mode" ]; then
  case "$mode" in
    *[!0-9]*) ;;
    *)
      low8=$((8#$mode & 077))
      [ "$low8" -eq 0 ] || stg_die "keys file $keys_file must be owner-only (mode 600 or 400); refusing to read a group/world-readable keys file"
      ;;
  esac
fi

# The local keys must still be in staging.env; after the switch they are gone and the old
# objects are unreachable from the host, so refuse instead of copying from the wrong bucket.
if stg_external_s3_enabled; then
  stg_die "$STG_ENV_FILE already points at external S3, so the local SeaweedFS keys are gone; migrate-s3.sh must run before use-external-s3.sh"
fi

src_bucket="$(env_get ACHILLES_S3_BUCKET)"; src_bucket="${src_bucket:-achilles-staging}"
src_region="$(env_get ACHILLES_S3_REGION)"; src_region="${src_region:-us-east-1}"
src_key_id="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"
src_secret="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"
[ -n "$src_key_id" ] || stg_die "ACHILLES_S3_ACCESS_KEY_ID is unset in $STG_ENV_FILE"
[ -n "$src_secret" ] || stg_die "ACHILLES_S3_SECRET_ACCESS_KEY is unset in $STG_ENV_FILE"

dest_key_id="$(key_get R2_ACCESS_KEY_ID)"
dest_secret="$(key_get R2_SECRET_ACCESS_KEY)"
[ -n "$dest_key_id" ] || stg_die "R2_ACCESS_KEY_ID is missing in $keys_file"
[ -n "$dest_secret" ] || stg_die "R2_SECRET_ACCESS_KEY is missing in $keys_file"

staging_host="$(env_get ACHILLES_STAGING_HOST)"
s3_port="$(env_get ACHILLES_S3_PORT)"; s3_port="${s3_port:-8444}"
src_endpoint="${ACHILLES_MIGRATE_SRC_ENDPOINT:-}"
if [ -z "$src_endpoint" ]; then
  [ -n "$staging_host" ] || stg_die "ACHILLES_STAGING_HOST is unset in $STG_ENV_FILE"
  src_endpoint="https://${staging_host}:${s3_port}"
fi
src_bucket="${ACHILLES_MIGRATE_SRC_BUCKET:-$src_bucket}"
src_region="${ACHILLES_MIGRATE_SRC_REGION:-$src_region}"
dest_endpoint="${ACHILLES_MIGRATE_DEST_ENDPOINT:-https://d115d6185074ecbb7c6c07aaefa1fec4.r2.cloudflarestorage.com}"
dest_bucket="${ACHILLES_MIGRATE_DEST_BUCKET:-achilles}"
dest_region="${ACHILLES_MIGRATE_DEST_REGION:-auto}"

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
src_ca=""
case "$src_endpoint" in
  https://*)
    src_ca="${ACHILLES_MIGRATE_SRC_CA:-}"
    if [ -z "$src_ca" ]; then
      src_ca="$tmpdir/root.crt"
      caddy_cid="$(stg_compose ps -q caddy)" \
        || stg_die "caddy container is not running; cannot fetch its CA for the source endpoint"
      [ -n "$caddy_cid" ] || stg_die "caddy container is not running; cannot fetch its CA for the source endpoint"
      docker cp "${caddy_cid}:${STG_CADDY_ROOT_IN_CONTAINER}" "$src_ca" \
        || stg_die "could not copy the Caddy CA out of the caddy container"
    fi
    ;;
esac

export MIGRATE_SRC_ENDPOINT="$src_endpoint" MIGRATE_SRC_BUCKET="$src_bucket" \
  MIGRATE_SRC_REGION="$src_region" MIGRATE_SRC_ACCESS_KEY_ID="$src_key_id" \
  MIGRATE_SRC_SECRET_ACCESS_KEY="$src_secret" MIGRATE_SRC_CA="$src_ca" \
  MIGRATE_DEST_ENDPOINT="$dest_endpoint" MIGRATE_DEST_BUCKET="$dest_bucket" \
  MIGRATE_DEST_REGION="$dest_region" MIGRATE_DEST_ACCESS_KEY_ID="$dest_key_id" \
  MIGRATE_DEST_SECRET_ACCESS_KEY="$dest_secret"

set +e
python3 - <<'PYEOF'
import hashlib
import hmac
import http.client
import os
import ssl
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

S3_NS = "{http://s3.amazonaws.com/doc/2006-03-01/}"


def setting(name):
    return os.environ.get(name, "")


class Bucket:
    def __init__(self, prefix):
        self.endpoint = setting(f"MIGRATE_{prefix}_ENDPOINT").rstrip("/")
        self.bucket = setting(f"MIGRATE_{prefix}_BUCKET")
        self.region = setting(f"MIGRATE_{prefix}_REGION")
        self.access_key = setting(f"MIGRATE_{prefix}_ACCESS_KEY_ID")
        self.secret = setting(f"MIGRATE_{prefix}_SECRET_ACCESS_KEY")
        ca = setting(f"MIGRATE_{prefix}_CA") if prefix == "SRC" else ""
        self.context = ssl.create_default_context(cafile=ca) if ca else None
        parts = urllib.parse.urlsplit(self.endpoint)
        self.scheme = parts.scheme or "https"
        self.host = parts.netloc

    def path(self, key=None):
        p = "/" + urllib.parse.quote(self.bucket, safe="")
        if key is not None:
            p += "/" + urllib.parse.quote(key, safe="/")
        return p

    def signed(self, method, key=None, query=None, payload_hash=None,
               content_type=None, content_length=None):
        """Returns (target, headers): the signed path+query and request headers."""
        now = datetime.now(timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")
        path = self.path(key)
        query = query or {}
        canonical_query = "&".join(
            f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}"
            for k, v in sorted(query.items())
        )
        signed = ["host", "x-amz-content-sha256", "x-amz-date"]
        canonical_headers = (
            f"host:{self.host}\n"
            f"x-amz-content-sha256:{payload_hash}\n"
            f"x-amz-date:{amz_date}\n"
        )
        if content_type:
            signed.append("content-type")
            signed = sorted(signed)
            # Content-Type joins the signed set; rebuild in sorted order.
            lines = {
                "content-type": content_type,
                "host": self.host,
                "x-amz-content-sha256": payload_hash,
                "x-amz-date": amz_date,
            }
            canonical_headers = "".join(f"{name}:{lines[name]}\n" for name in signed)
        signed_headers = ";".join(signed)
        canonical_request = "\n".join([
            method, path, canonical_query, canonical_headers,
            signed_headers, payload_hash,
        ])
        scope = f"{date_stamp}/{self.region}/s3/aws4_request"
        string_to_sign = "\n".join([
            "AWS4-HMAC-SHA256", amz_date, scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ])

        def sign(key_bytes, msg):
            return hmac.new(key_bytes, msg.encode("utf-8"), hashlib.sha256).digest()

        k_signing = sign(
            sign(sign(sign(("AWS4" + self.secret).encode("utf-8"), date_stamp),
                        self.region), "s3"),
            "aws4_request")
        signature = hmac.new(
            k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
        authorization = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )
        target = path
        if canonical_query:
            target += "?" + canonical_query
        headers = {
            "Authorization": authorization,
            "X-Amz-Date": amz_date,
            "X-Amz-Content-Sha256": payload_hash,
        }
        if content_type:
            headers["Content-Type"] = content_type
        if content_length is not None:
            headers["Content-Length"] = str(content_length)
        return target, headers

    def request(self, method, key=None, query=None, payload_hash=None):
        target, headers = self.signed(method, key=key, query=query,
                                      payload_hash=payload_hash)
        req = urllib.request.Request(
            f"{self.scheme}://{self.host}{target}", method=method)
        for name, value in headers.items():
            req.add_header(name, value)
        return req

    def put_file(self, key, body_path, payload_hash, content_type, total):
        # http.client streams the file with the signed Content-Length; urllib sends a
        # file body without one (chunked), which SeaweedFS and R2 do not accept here.
        target, headers = self.signed(
            "PUT", key=key, payload_hash=payload_hash,
            content_type=content_type, content_length=total)
        parts = urllib.parse.urlsplit(f"{self.scheme}://{self.host}")
        if self.scheme == "https":
            conn = http.client.HTTPSConnection(
                parts.hostname, parts.port, context=self.context)
        else:
            conn = http.client.HTTPConnection(parts.hostname, parts.port)
        try:
            with open(body_path, "rb") as fh:
                conn.request("PUT", target, body=fh, headers=headers,
                             encode_chunked=False)
                resp = conn.getresponse()
                resp.read()
                return resp.status
        finally:
            conn.close()

    def open(self, req):
        return urllib.request.urlopen(req, context=self.context)

    def status_of(self, req):
        try:
            with self.open(req) as resp:
                return resp.status, resp.headers
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers or {}


def empty_hash():
    return hashlib.sha256(b"").hexdigest()


def list_objects(src):
    token = None
    while True:
        query = {"list-type": "2"}
        if token:
            query["continuation-token"] = token
        req = src.request("GET", query=query, payload_hash=empty_hash())
        with src.open(req) as resp:
            root = ET.fromstring(resp.read())
        for item in root.iter(S3_NS + "Contents"):
            key_el = item.find(S3_NS + "Key")
            size_el = item.find(S3_NS + "Size")
            if key_el is not None and size_el is not None:
                yield key_el.text, int(size_el.text)
        truncated = root.find(S3_NS + "IsTruncated")
        if truncated is None or (truncated.text or "").lower() != "true":
            return
        token_el = root.find(S3_NS + "NextContinuationToken")
        if token_el is None or not token_el.text:
            return
        token = token_el.text


def head_size(bucket, key):
    req = bucket.request("HEAD", key=key, payload_hash=empty_hash())
    status, headers = bucket.status_of(req)
    if status != 200:
        return None
    length = headers.get("Content-Length")
    return int(length) if length is not None else None


def copy_object(src, dest, key, size):
    req = src.request("GET", key=key, payload_hash=empty_hash())
    tmp = tempfile.NamedTemporaryFile(delete=False)
    content_type = "application/octet-stream"
    digest = hashlib.sha256()
    total = 0
    try:
        with src.open(req) as resp:
            content_type = resp.headers.get("Content-Type") or content_type
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                tmp.write(chunk)
                digest.update(chunk)
                total += len(chunk)
        tmp.close()
        if total != size:
            raise RuntimeError(f"size mismatch (HTTP, {total} != {size})")
        payload_hash = digest.hexdigest()
        status = dest.put_file(key, tmp.name, payload_hash, content_type, total)
        if status not in (200, 201, 204):
            raise RuntimeError(f"HTTP {status}")
        if head_size(dest, key) != total:
            raise RuntimeError("destination size mismatch after PUT")
    finally:
        if not tmp.closed:
            tmp.close()
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


def main():
    src = Bucket("SRC")
    dest = Bucket("DEST")
    copied = skipped = failed = total = 0
    try:
        pages = list_objects(src)
        for key, size in pages:
            total += 1
            try:
                if head_size(dest, key) == size:
                    skipped += 1
                else:
                    copy_object(src, dest, key, size)
                    copied += 1
            except Exception:
                # Counts only: an error's text can carry the object URL, hence the key.
                failed += 1
                print("migrate-s3: object failed", file=sys.stderr)
            if total % 100 == 0:
                print(f"migrate-s3: total={total} copied={copied} skipped={skipped} failed={failed}")
    except Exception:
        failed += 1
        print("migrate-s3: listing failed", file=sys.stderr)
    print(f"migrate-s3: total={total} copied={copied} skipped={skipped} failed={failed}")
    return 1 if failed else 0


sys.exit(main())
PYEOF
rc=$?
set -e
exit "$rc"
