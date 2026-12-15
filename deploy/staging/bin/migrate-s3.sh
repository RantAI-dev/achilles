#!/usr/bin/env bash
# Copies every object from the local SeaweedFS bucket to the external bucket (Cloudflare
# R2), keeping keys, content types and content dispositions. Prints counts only: never a
# key, never object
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
# No default endpoint: the account-specific URL is the operator's to give this run, through
# ACHILLES_MIGRATE_DEST_ENDPOINT or R2_S3_ENDPOINT (either may carry the destination).
dest_endpoint="${ACHILLES_MIGRATE_DEST_ENDPOINT:-${R2_S3_ENDPOINT:-}}"
[ -n "$dest_endpoint" ] || stg_die "destination endpoint is required: set ACHILLES_MIGRATE_DEST_ENDPOINT or R2_S3_ENDPOINT (for example https://<account-id>.r2.cloudflarestorage.com)"
dest_bucket="${ACHILLES_MIGRATE_DEST_BUCKET:-${R2_S3_BUCKET:-achilles}}"
dest_region="${ACHILLES_MIGRATE_DEST_REGION:-${R2_S3_REGION:-auto}}"
while [ "${dest_endpoint%/}" != "$dest_endpoint" ]; do dest_endpoint="${dest_endpoint%/}"; done
while [ "${src_endpoint%/}" != "$src_endpoint" ]; do src_endpoint="${src_endpoint%/}"; done

# Spool copies under /var/tmp, beside the CA copy, never /tmp: recordings can be large.
tmpdir="$(mktemp -d "${ACHILLES_MIGRATE_TMPDIR:-/var/tmp}/achilles-migrate.XXXXXX")"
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
  MIGRATE_DEST_SECRET_ACCESS_KEY="$dest_secret" MIGRATE_TMPDIR="$tmpdir"

set +e
python3 -I - <<'PYEOF'
import hashlib
import hmac
import http.client
import os
import shutil
import ssl
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

S3_NS = "{http://s3.amazonaws.com/doc/2006-03-01/}"
TIMEOUT = 30
SPOOL_DIR = os.environ.get("MIGRATE_TMPDIR", "")


class Fail(Exception):
    """One phase failed; carries the phase name and HTTP status only, never a key."""

    def __init__(self, phase, status=None):
        super().__init__(phase)
        self.phase = phase
        self.status = status

    def line(self, what):
        text = f"migrate-s3: {what} phase={self.phase}"
        if self.status is not None:
            text += f" HTTP {self.status}"
        return text


class Abort(Fail):
    """The run cannot continue (destination unreachable or refusing, bad listing)."""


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
               content_type=None, content_length=None, content_disposition=None):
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
        lines = {
            "host": self.host,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amz_date,
        }
        if content_type:
            lines["content-type"] = content_type
        if content_disposition:
            lines["content-disposition"] = content_disposition
        signed = sorted(lines)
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
        if content_disposition:
            headers["Content-Disposition"] = content_disposition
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

    def put_file(self, key, body_path, payload_hash, content_type, total,
                 content_disposition=None):
        # http.client streams the file with the signed Content-Length; urllib sends a
        # file body without one (chunked), which SeaweedFS and R2 do not accept here.
        target, headers = self.signed(
            "PUT", key=key, payload_hash=payload_hash,
            content_type=content_type, content_length=total,
            content_disposition=content_disposition)
        parts = urllib.parse.urlsplit(f"{self.scheme}://{self.host}")
        if self.scheme == "https":
            conn = http.client.HTTPSConnection(
                parts.hostname, parts.port, context=self.context, timeout=TIMEOUT)
        else:
            conn = http.client.HTTPConnection(
                parts.hostname, parts.port, timeout=TIMEOUT)
        try:
            with open(body_path, "rb") as fh:
                conn.request("PUT", target, body=fh, headers=headers,
                             encode_chunked=False)
                resp = conn.getresponse()
                resp.read()
                return resp.status
        except Fail:
            raise
        except Exception:
            raise Fail("dest-put")
        finally:
            conn.close()

    def open(self, req):
        return urllib.request.urlopen(req, context=self.context, timeout=TIMEOUT)

    def status_of(self, req):
        try:
            with self.open(req) as resp:
                return resp.status, resp.headers
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers or {}


def empty_hash():
    return hashlib.sha256(b"").hexdigest()


def dest_preflight(dest):
    # One signed list proves the destination keys work before anything is downloaded;
    # 401/403 or any other non-200 aborts the run instead of failing every object.
    req = dest.request("GET", query={"list-type": "2", "max-keys": "1"},
                       payload_hash=empty_hash())
    try:
        with dest.open(req) as resp:
            resp.read()
            if resp.status != 200:
                raise Abort("dest-preflight", resp.status)
    except urllib.error.HTTPError as exc:
        raise Abort("dest-preflight", exc.code)
    except Fail:
        raise
    except Exception:
        raise Abort("dest-preflight")


def list_objects(src):
    token = None
    while True:
        query = {"list-type": "2"}
        if token:
            query["continuation-token"] = token
        req = src.request("GET", query=query, payload_hash=empty_hash())
        try:
            with src.open(req) as resp:
                root = ET.fromstring(resp.read())
        except urllib.error.HTTPError as exc:
            raise Abort("src-list", exc.code)
        except Fail:
            raise
        except Exception:
            raise Abort("src-list")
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
            raise Abort("src-list")
        token = token_el.text


def head_object(bucket, key):
    req = bucket.request("HEAD", key=key, payload_hash=empty_hash())
    try:
        return bucket.status_of(req)
    except Fail:
        raise
    except Exception:
        raise Fail("dest-head")


def head_size(headers):
    length = headers.get("Content-Length")
    return int(length) if length is not None else None


def copy_object(src, dest, key, size):
    spool_dir = SPOOL_DIR or None
    try:
        free = shutil.disk_usage(spool_dir or "/").free
    except Exception:
        raise Fail("spool")
    if free < size:
        raise Fail("spool")
    req = src.request("GET", key=key, payload_hash=empty_hash())
    tmp = tempfile.NamedTemporaryFile(delete=False, dir=spool_dir)
    content_type = "application/octet-stream"
    content_disposition = None
    digest = hashlib.sha256()
    total = 0
    try:
        try:
            with src.open(req) as resp:
                content_type = resp.headers.get("Content-Type") or content_type
                content_disposition = resp.headers.get("Content-Disposition")
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    tmp.write(chunk)
                    digest.update(chunk)
                    total += len(chunk)
        except urllib.error.HTTPError as exc:
            raise Fail("src-get", exc.code)
        except Fail:
            raise
        except Exception:
            raise Fail("src-get")
        tmp.close()
        if total != size:
            raise Fail("src-size")
        payload_hash = digest.hexdigest()
        status = dest.put_file(key, tmp.name, payload_hash, content_type, total,
                               content_disposition=content_disposition)
        if status not in (200, 201, 204):
            raise Fail("dest-put", status)
        vstatus, vheaders = head_object(dest, key)
        if vstatus != 200:
            raise Fail("dest-verify", vstatus)
        if head_size(vheaders) != total:
            raise Fail("dest-verify")
        if content_disposition and vheaders.get("Content-Disposition") != content_disposition:
            raise Fail("dest-verify")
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
    if SPOOL_DIR:
        os.makedirs(SPOOL_DIR, exist_ok=True)
    copied = skipped = failed = total = 0
    try:
        dest_preflight(dest)
    except Fail as exc:
        print(exc.line("aborted"), file=sys.stderr)
        print(f"migrate-s3: total={total} copied={copied} skipped={skipped} failed=1")
        return 1
    try:
        for key, size in list_objects(src):
            total += 1
            try:
                status, headers = head_object(dest, key)
                # Blob keys are never rewritten after upload, so a same-size object at
                # the destination already holds the right bytes; size equality is enough
                # to skip (content type/disposition were set by that earlier PUT).
                if status == 200 and head_size(headers) == size:
                    skipped += 1
                    continue
                if status != 404:
                    # Only 404 means missing; anything else aborts instead of guessing.
                    raise Abort("dest-head", status)
                copy_object(src, dest, key, size)
                copied += 1
            except Abort as exc:
                failed += 1
                print(exc.line("aborted"), file=sys.stderr)
                break
            except Fail as exc:
                # Counts and phase/status only: an error's text can carry the object URL.
                failed += 1
                print(exc.line("object failed"), file=sys.stderr)
            except Exception:
                failed += 1
                print("migrate-s3: object failed phase=unknown", file=sys.stderr)
            if total % 100 == 0:
                print(f"migrate-s3: total={total} copied={copied} skipped={skipped} failed={failed}")
    except Abort as exc:
        failed += 1
        print(exc.line("listing failed"), file=sys.stderr)
    except Fail as exc:
        failed += 1
        print(exc.line("listing failed"), file=sys.stderr)
    print(f"migrate-s3: total={total} copied={copied} skipped={skipped} failed={failed}")
    return 1 if failed else 0


sys.exit(main())
PYEOF
rc=$?
set -e
exit "$rc"
