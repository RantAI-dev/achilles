#!/usr/bin/env bash
# Copies the staging bucket's blobs/ and egress/ prefixes to a second S3-compatible bucket (W4-11).
# backup.sh runs the copy after its PostgreSQL work when a line ACHILLES_BACKUP_S3_* with a value is set
# in staging.env (docs/staging.md, "Backups and the restore test").
#
#   object-backup.sh                              copy: new and changed objects, trash for deleted and
#                                                 replaced ones, then prune trash
#   object-backup.sh --allow-empty-prefix blobs   the same, and an empty source prefix may move the copy's
#   object-backup.sh --allow-empty-prefix egress  objects under it to trash for this run only
#   object-backup.sh --verify                     restore check: every blob and recording key named in a
#                                                 daily PostgreSQL dump from the last 14 days exists in the
#                                                 copy, live or in trash
#
# Layout in the destination bucket: a key under blobs/ or egress/ has the same name as in the source.
# An object that the source deletes or replaces moves to trash/<UTC date of the run>/<key> first, and
# a trash folder more than 15 days old is deleted. Output carries counts only: never a key, a URL or a
# secret. The S3 requests run through curl --aws-sigv4, as smoke-s3.sh does; credentials reach curl on
# stdin, never on its command line. The credentials are read with xtrace off, so bash -x prints none.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

usage() { echo "usage: object-backup.sh [--verify] [--allow-empty-prefix blobs|egress]..." >&2; }
mode="copy"
allow_empty=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --verify) mode="verify" ;;
    --allow-empty-prefix)
      case "${2:-}" in
        blobs|egress) allow_empty="$allow_empty ${2}" ;;
        *) usage; exit 2 ;;
      esac
      shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
  shift
done
if [ "$mode" = verify ] && [ -n "$allow_empty" ]; then usage; exit 2; fi

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE"
command -v python3 >/dev/null 2>&1 || stg_die "python3 is required for the object backup"
command -v curl >/dev/null 2>&1 || stg_die "curl is required for the object backup"

if [ "$mode" = copy ]; then
  # One copy at a time. backup.sh runs it daily, and an operator run must not overlap it. The copy runs
  # without the staging lock, so this lock is the guard against a second copy.
  mkdir -p "$(dirname "$STG_OBJECT_LOCK")"
  exec 8>"$STG_OBJECT_LOCK"
  flock -n 8 || stg_die "another object backup is running (it holds $STG_OBJECT_LOCK)"
fi

# The destination settings that are not credentials. The credentials are checked in the block below.
for name in ACHILLES_BACKUP_S3_ENDPOINT ACHILLES_BACKUP_S3_BUCKET ACHILLES_BACKUP_S3_REGION; do
  [ -n "$(env_get "$name")" ] \
    || stg_die "$name is unset in $STG_ENV_FILE: the S3 object backup needs all five ACHILLES_BACKUP_S3_* variables"
done
dst_endpoint="$(env_get ACHILLES_BACKUP_S3_ENDPOINT)"; dst_endpoint="${dst_endpoint%/}"
case "$dst_endpoint" in
  https://*|http://*) ;;
  *) stg_die "ACHILLES_BACKUP_S3_ENDPOINT must start with https:// (or http:// for a local test endpoint)" ;;
esac

src_endpoint=""
if [ "$mode" = copy ]; then
  for name in ACHILLES_S3_BUCKET ACHILLES_S3_REGION; do
    [ -n "$(env_get "$name")" ] || stg_die "$name is unset in $STG_ENV_FILE; the source bucket is read with it"
  done
  # External mode (R2) reaches the bucket at its endpoint. Local mode reaches SeaweedFS through Caddy's
  # :8444 site, which the CA copied out of the caddy container below trusts.
  if stg_external_s3_enabled; then
    src_endpoint="$(env_get ACHILLES_S3_ENDPOINT)"; src_endpoint="${src_endpoint%/}"
  else
    staging_host="$(env_get ACHILLES_STAGING_HOST)"
    [ -n "$staging_host" ] || stg_die "ACHILLES_STAGING_HOST is unset in $STG_ENV_FILE"
    s3_port="$(env_get ACHILLES_S3_PORT)"; s3_port="${s3_port:-8444}"
    src_endpoint="https://${staging_host}:${s3_port}"
  fi
fi

# Spool files and the CA live under /var/tmp, not /tmp: recordings can be large (as migrate-s3.sh).
tmpdir="$(mktemp -d "${ACHILLES_BACKUP_TMPDIR:-/var/tmp}/achilles-object-backup.XXXXXX")"
trap 'rm -rf "$tmpdir"' EXIT

src_ca=""
if [ "$mode" = copy ] && ! stg_external_s3_enabled; then
  src_ca="$tmpdir/root.crt"
  caddy_cid="$(stg_compose ps -q caddy)" \
    || stg_die "caddy container is not running; cannot fetch its CA for the source endpoint"
  [ -n "$caddy_cid" ] || stg_die "caddy container is not running; cannot fetch its CA for the source endpoint"
  docker cp "${caddy_cid}:${STG_CADDY_ROOT_IN_CONTAINER}" "$src_ca" \
    || stg_die "could not copy the Caddy CA out of the caddy container"
fi

dump_count=0
if [ "$mode" = verify ]; then
  # The same 14 days the backup keeps daily dumps for (backup.sh prune_retention). Each dump's data
  # comes out of pg_restore as text; object-backup.sh reads the blob and recording keys from it.
  while IFS= read -r dump; do
    dump_count=$((dump_count + 1))
    stg_compose exec -T postgres pg_restore -a -f - <"$dump" >"$tmpdir/dump-$dump_count.sql" 2>/dev/null \
      || stg_die "pg_restore could not read daily dump $dump_count in $STG_BACKUPS (is the postgres container running? the check needs the stack up)"
  done < <(find "$STG_BACKUPS" -maxdepth 1 -type f -name 'achilles-*.dump' -mmin -20160 | sort)
fi

# Credentials. xtrace (bash -x) prints the arguments and values of every command, so it stays off from
# the first credential read to the end of the python call. The caller's trace state comes back after.
stg_xtrace_off
for name in ACHILLES_BACKUP_S3_ACCESS_KEY_ID ACHILLES_BACKUP_S3_SECRET_ACCESS_KEY; do
  [ -n "$(env_get "$name")" ] \
    || stg_die "$name is unset in $STG_ENV_FILE: the S3 object backup needs all five ACHILLES_BACKUP_S3_* variables"
done
if [ "$mode" = copy ]; then
  for name in ACHILLES_S3_ACCESS_KEY_ID ACHILLES_S3_SECRET_ACCESS_KEY; do
    [ -n "$(env_get "$name")" ] || stg_die "$name is unset in $STG_ENV_FILE; the source bucket is read with it"
  done
fi

set +e
OB_MODE="$mode" OB_TMP="$tmpdir" OB_DUMPS="$dump_count" OB_SRC_CA="$src_ca" \
  OB_ALLOW_EMPTY="$allow_empty" \
  OB_SRC_ENDPOINT="$src_endpoint" OB_SRC_BUCKET="$(env_get ACHILLES_S3_BUCKET)" \
  OB_SRC_REGION="$(env_get ACHILLES_S3_REGION)" OB_SRC_KEY_ID="$(env_get ACHILLES_S3_ACCESS_KEY_ID)" \
  OB_SRC_SECRET="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)" \
  OB_DST_ENDPOINT="$dst_endpoint" OB_DST_BUCKET="$(env_get ACHILLES_BACKUP_S3_BUCKET)" \
  OB_DST_REGION="$(env_get ACHILLES_BACKUP_S3_REGION)" OB_DST_KEY_ID="$(env_get ACHILLES_BACKUP_S3_ACCESS_KEY_ID)" \
  OB_DST_SECRET="$(env_get ACHILLES_BACKUP_S3_SECRET_ACCESS_KEY)" \
  OB_MULTIPART_THRESHOLD="${ACHILLES_BACKUP_MULTIPART_THRESHOLD:-}" \
  OB_MULTIPART_PART_SIZE="${ACHILLES_BACKUP_MULTIPART_PART_SIZE:-}" \
  python3 -I - <<'PYEOF'
import datetime
import hashlib
import os
import re
import shutil
import subprocess
import sys
import urllib.parse
import xml.etree.ElementTree as ET

S3_NS = "{http://s3.amazonaws.com/doc/2006-03-01/}"
PREFIXES = ("blobs/", "egress/")
ALLOW_EMPTY = {p + "/" for p in os.environ.get("OB_ALLOW_EMPTY", "").split()}
TRASH = "trash/"
RETAIN_DAYS = 15
TODAY = datetime.datetime.now(datetime.timezone.utc).date()
EMPTY_SHA = hashlib.sha256(b"").hexdigest()
CONTROL = re.compile(r"[\x00-\x1f\x7f]")
TRASH_RE = re.compile(r"^trash/(\d{4}-\d{2}-\d{2})/(.+)$")
# Recording states where no finished object has to exist yet (or after a failed run).
# Unknown states and missing status columns stay checked.
RECORDING_NO_OBJECT_STATUSES = frozenset({"starting", "recording", "stopping", "composing", "failed"})
DUMP_COPY_RE = re.compile(r"^COPY public\.(blobs|meeting_recordings) \((.*)\) FROM stdin;$")
TMP = os.environ["OB_TMP"]
# One PUT or CopyObject request holds at most 5 GiB (S3 and R2), so larger objects go through a
# multipart upload or copy. The threshold and part size are env-overridable only for tests, and the
# override is clamped: the threshold to the 5 GiB cap, the part size to S3's 5 MiB..5 GiB range.
SINGLE_LIMIT = 5 * 1024 ** 3
MAX_PARTS = 10000
MIB = 1024 ** 2
MIN_PART_SIZE = 5 * MIB
COPY_CHUNK = MIB  # a part is streamed to part.bin in reads of this size, never held whole in memory
# 64 MiB parts: a 50 GiB recording takes about 800 requests, not 10,240 at the 5 MiB minimum.
DEFAULT_PART_SIZE = 64 * MIB


def env_int_or_none(name):
    try:
        value = int(os.environ.get(name, ""))
        return value if value > 0 else None
    except ValueError:
        return None


MULTIPART_THRESHOLD = min(env_int_or_none("OB_MULTIPART_THRESHOLD") or SINGLE_LIMIT, SINGLE_LIMIT)
MULTIPART_PART_SIZE = env_int_or_none("OB_MULTIPART_PART_SIZE")


def part_size_for(size):
    base = DEFAULT_PART_SIZE if MULTIPART_PART_SIZE is None else MULTIPART_PART_SIZE
    # Grow the part so the object fits the 10,000-part limit (ceil(size / 10000)), round up to a
    # whole MiB, then keep S3's part sizes. Even a 5 TiB object stays within 10,000 parts.
    part = max(base, -(-size // MAX_PARTS))
    part = -(-part // MIB) * MIB
    return min(max(part, MIN_PART_SIZE), SINGLE_LIMIT)


def log(text):
    print(f"achilles-staging: object-backup: {text}", file=sys.stderr)


class Fail(Exception):
    """One phase failed. It carries the phase and the HTTP status or curl exit code, never a key or URL."""

    def __init__(self, phase, detail=""):
        super().__init__(phase)
        self.phase = phase
        self.detail = detail

    def line(self):
        return f"phase={self.phase} {self.detail}".rstrip()


def cfg_escape(text):
    return text.replace("\\", "\\\\").replace('"', '\\"')


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class Limited:
    """Reads at most limit bytes of fh, so shutil.copyfileobj copies one part and not the rest of the object."""

    def __init__(self, fh, limit):
        self.fh = fh
        self.left = limit

    def read(self, size=-1):
        if size is None or size < 0 or size > self.left:
            size = self.left
        data = self.fh.read(size)
        self.left -= len(data)
        return data


def parse_headers(path):
    headers = {}
    with open(path, "rb") as fh:
        for raw in fh.read().decode("latin-1").splitlines():
            if raw.startswith("HTTP/"):
                headers = {}
            elif ":" in raw:
                name, _, value = raw.partition(":")
                headers[name.strip().lower()] = value.strip()
    return headers


class Bucket:
    def __init__(self, side):
        self.endpoint = os.environ[f"OB_{side}_ENDPOINT"].rstrip("/")
        self.bucket = os.environ[f"OB_{side}_BUCKET"]
        self.region = os.environ[f"OB_{side}_REGION"]
        self.key_id = os.environ[f"OB_{side}_KEY_ID"]
        self.secret = os.environ[f"OB_{side}_SECRET"]
        self.cacert = os.environ.get("OB_SRC_CA", "") if side == "SRC" else ""
        self.empty = os.path.join(TMP, "empty")
        open(self.empty, "wb").close()

    def request(self, method, key=None, query=None, payload=EMPTY_SHA, out=None, upload=None,
                extra=(), phase="request"):
        """One SigV4-signed request. Returns (status, response headers, body path)."""
        out = out or os.path.join(TMP, "response.bin")
        head = os.path.join(TMP, "response.hdr")
        url = self.endpoint + "/" + urllib.parse.quote(self.bucket, safe="")
        if key is not None:
            url += "/" + urllib.parse.quote(key, safe="/")
        if query:
            url += "?" + "&".join(
                f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}"
                for k, v in sorted(query.items()))
        config = f'user = "{cfg_escape(self.key_id)}:{cfg_escape(self.secret)}"\n'.encode("utf-8")
        cmd = ["curl", "--silent", "--show-error", "--connect-timeout", "30", "--max-time", "3600",
               "-K", "-", "--aws-sigv4", f"aws:amz:{self.region}:s3",
               "-H", f"x-amz-content-sha256: {payload}",
               "-o", out, "-D", head, "-w", "%{http_code}"]
        if method == "HEAD":
            cmd.append("-I")
        elif method == "DELETE":
            cmd += ["-X", "DELETE"]
        elif method == "POST":
            cmd += ["-X", "POST"]
            if upload is not None:
                cmd += ["--data-binary", "@" + upload]
            else:
                # curl sends no Content-Length without a body, and S3 and R2 answer 411 to that.
                cmd += ["-H", "Content-Length: 0"]
        elif upload is not None:
            cmd += ["-T", upload]
        if self.cacert:
            cmd += ["--cacert", self.cacert]
        for header in extra:
            cmd += ["-H", header]
        cmd.append(url)
        # stderr is dropped: curl's messages could name the URL.
        proc = subprocess.run(cmd, input=config, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        if proc.returncode != 0:
            raise Fail(phase, f"curl-exit={proc.returncode}")
        code = proc.stdout.decode("ascii", "replace").strip()
        status = int(code) if code.isdigit() else 0
        return status, parse_headers(head), out

    def list_prefix(self, prefix):
        """Every key under prefix, with its size. Any failure raises before a caller changes anything."""
        found = {}
        token = None
        while True:
            query = {"list-type": "2", "prefix": prefix}
            if token:
                query["continuation-token"] = token
            status, _, body = self.request("GET", query=query, phase="list")
            if status != 200:
                raise Fail("list", f"HTTP {status}")
            try:
                root = ET.parse(body).getroot()
            except ET.ParseError:
                raise Fail("list", "unreadable listing")
            for item in root.iter(S3_NS + "Contents"):
                key = item.findtext(S3_NS + "Key")
                size = item.findtext(S3_NS + "Size")
                if key is None or size is None or not size.isdigit() or CONTROL.search(key):
                    raise Fail("list", "unexpected listing entry")
                found[key] = int(size)
            if (root.findtext(S3_NS + "IsTruncated") or "").lower() != "true":
                return found
            token = root.findtext(S3_NS + "NextContinuationToken")
            if not token:
                raise Fail("list", "truncated listing without a continuation token")

    def get_to(self, key, path):
        status, headers, _ = self.request("GET", key=key, out=path, phase="src-get")
        if status != 200:
            raise Fail("src-get", f"HTTP {status}")
        return headers

    def head_size(self, key):
        status, headers, _ = self.request("HEAD", key=key, phase="dst-head")
        if status == 404:
            return None
        if status != 200:
            raise Fail("dst-head", f"HTTP {status}")
        length = headers.get("content-length", "")
        return int(length) if length.isdigit() else None

    def object_meta(self, key):
        """Content-Type and Content-Disposition of an object, as headers for a request that creates a copy."""
        # Only these two: the backup writes only these two headers on upload (put_file), so a copy has no others.
        status, headers, _ = self.request("HEAD", key=key, phase="dst-head")
        if status != 200:
            raise Fail("dst-head", f"HTTP {status}")
        extra = []
        if headers.get("content-type"):
            extra.append(f"Content-Type: {headers['content-type']}")
        if headers.get("content-disposition"):
            extra.append(f"Content-Disposition: {headers['content-disposition']}")
        return extra

    def _mp_create(self, key, extra, phase):
        status, _, body = self.request("POST", key=key, query={"uploads": ""}, extra=extra, phase=phase)
        if status != 200: raise Fail(phase, f"HTTP {status}")
        with open(body, "rb") as fh:
            match = re.search(r"<UploadId>([^<]+)</UploadId>", fh.read().decode("utf-8", "replace"))
        if not match:
            raise Fail(phase, "unreadable response")
        return match.group(1)

    def _mp_complete(self, key, upload_id, parts, phase):
        listing = "".join(f"<Part><PartNumber>{n}</PartNumber><ETag>{etag}</ETag></Part>" for n, etag in parts)
        path = os.path.join(TMP, "complete.xml")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(f'<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>{listing}</CompleteMultipartUpload>')
        status, _, body = self.request("POST", key=key, query={"uploadId": upload_id},
                                       payload=sha256_file(path), upload=path,
                                       extra=["Content-Type: application/xml"], phase=phase)
        with open(body, "rb") as fh:
            answer = fh.read()
        if status != 200 or b"<Error>" in answer:
            raise Fail(phase, f"HTTP {status}")

    def _mp_abort(self, key, upload_id):
        # Best effort: the part failure is the one reported; a failed abort leaves the upload
        # to the bucket's incomplete-multipart lifecycle, not the copy.
        try:
            self.request("DELETE", key=key, query={"uploadId": upload_id}, phase="dst-mp-abort")
        except Fail:
            pass

    def put_file(self, key, path, content_type, content_disposition):
        extra = [f"Content-Type: {content_type}"]
        if content_disposition:
            extra.append(f"Content-Disposition: {content_disposition}")
        size = os.path.getsize(path)
        if size > MULTIPART_THRESHOLD:
            self._put_multipart(key, path, size, extra)
            return
        status, _, _ = self.request("PUT", key=key, payload=sha256_file(path), upload=path,
                                    extra=extra, phase="dst-put")
        if status not in (200, 201, 204):
            raise Fail("dst-put", f"HTTP {status}")

    def _put_multipart(self, key, path, size, extra):
        part_size = part_size_for(size)
        upload_id = self._mp_create(key, extra, "dst-mp-create")
        parts = []
        part_path = os.path.join(TMP, "part.bin")
        try:
            number, offset = 0, 0
            with open(path, "rb") as fh:
                while offset < size:
                    number += 1
                    length = min(part_size, size - offset)
                    etag = self._upload_part(key, upload_id, number, fh, length, part_path)
                    parts.append((number, etag))
                    offset += length
            self._mp_complete(key, upload_id, parts, "dst-mp-complete")
        except BaseException:
            # Any failure, not only an HTTP one, aborts the upload so no unfinished parts stay behind.
            self._mp_abort(key, upload_id)
            raise

    def _upload_part(self, key, upload_id, number, source, length, part_path):
        """Streams the next length bytes of source into part_path, uploads them, and returns the ETag."""
        try:
            with open(part_path, "wb") as out:
                shutil.copyfileobj(Limited(source, length), out, COPY_CHUNK)
            if os.path.getsize(part_path) != length:
                raise Fail("dst-mp-part", "short read of the spooled object")
            status, headers, _ = self.request(
                "PUT", key=key, query={"partNumber": str(number), "uploadId": upload_id},
                payload=sha256_file(part_path), upload=part_path, phase="dst-mp-part")
        except OSError as exc:
            # A local error fails this object only: the caller aborts the upload and the run goes on.
            raise Fail("dst-mp-part", f"io-error errno={exc.errno}")
        if status != 200:
            raise Fail("dst-mp-part", f"HTTP {status}")
        etag = headers.get("etag", "")
        if not etag: raise Fail("dst-mp-part", "missing ETag")
        return etag

    def copy_source(self, src_key):
        return "/" + urllib.parse.quote(self.bucket, safe="") + "/" + urllib.parse.quote(src_key, safe="/")

    def copy_within(self, src_key, dst_key, size=None):
        """Server-side copy inside this bucket: the bytes never pass through the VM."""
        if size is None:
            size = self.head_size(src_key)
        if size is not None and size > MULTIPART_THRESHOLD:
            self._copy_multipart(src_key, dst_key, size)
            return
        status, _, body = self.request("PUT", key=dst_key, upload=self.empty,
                                       extra=[f"x-amz-copy-source: {self.copy_source(src_key)}"], phase="copy")
        with open(body, "rb") as fh:
            answer = fh.read()
        if status != 200 or b"<Error>" in answer:
            raise Fail("copy", f"HTTP {status}")

    def _copy_multipart(self, src_key, dst_key, size):
        source = self.copy_source(src_key)
        # CopyObject keeps the source's metadata by default; a multipart copy takes it from the create request.
        upload_id = self._mp_create(dst_key, self.object_meta(src_key), "copy-mp-create")
        parts = []
        try:
            part_size = part_size_for(size)
            number, offset = 0, 0
            while offset < size:
                number += 1
                end = min(offset + part_size, size) - 1
                try:
                    status, _, body = self.request(
                        "PUT", key=dst_key, query={"partNumber": str(number), "uploadId": upload_id},
                        upload=self.empty, phase="copy-part",
                        extra=[f"x-amz-copy-source: {source}",
                               f"x-amz-copy-source-range: bytes={offset}-{end}"])
                    with open(body, "rb") as fh:
                        answer = fh.read()
                except OSError as exc:
                    raise Fail("copy-part", f"io-error errno={exc.errno}")
                if status != 200 or b"<Error>" in answer:
                    raise Fail("copy-part", f"HTTP {status}")
                match = re.search(r"<ETag>([^<]+)</ETag>", answer.decode("utf-8", "replace"))
                if not match: raise Fail("copy-part", "unreadable response")
                parts.append((number, match.group(1)))
                offset = end + 1
            self._mp_complete(dst_key, upload_id, parts, "copy-mp-complete")
        except BaseException:
            self._mp_abort(dst_key, upload_id)
            raise

    def delete(self, key, phase):
        status, _, _ = self.request("DELETE", key=key, phase=phase)
        if status not in (200, 204):
            raise Fail(phase, f"HTTP {status}")


def trash_key(key):
    return f"{TRASH}{TODAY.isoformat()}/{key}"


def prefix_of(key):
    return next((p for p in PREFIXES if key.startswith(p)), "")


def spool_bytes(size):
    """The object is spooled whole, and a multipart upload also writes one part beside it."""
    return size + (part_size_for(size) if size > MULTIPART_THRESHOLD else 0)


def copy_one(src, dst, key, size, old_size, spool):
    """Copies one object. A replaced object's old version goes to trash first. Returns True if trashed."""
    trashed = False
    if old_size is not None:
        dst.copy_within(key, trash_key(key), old_size)
        trashed = True
    if shutil.disk_usage(TMP).free < spool_bytes(size):
        raise Fail("spool", "not enough free space in the spool directory")
    headers = src.get_to(key, spool)
    if os.path.getsize(spool) != size:
        raise Fail("src-size")
    dst.put_file(key, spool, headers.get("content-type", "application/octet-stream"),
                 headers.get("content-disposition", ""))
    if dst.head_size(key) != size:
        raise Fail("dst-verify")
    return trashed


def run_copy(src, dst):
    counts = {"copied": 0, "skipped": 0, "trashed": 0, "pruned": 0, "failed": 0}
    src_keys, dst_keys = {}, {}
    try:
        for prefix in PREFIXES:
            src_keys.update(src.list_prefix(prefix))
            dst_keys.update(dst.list_prefix(prefix))
    except Fail as exc:
        log(f"listing failed, nothing changed: {exc.line()}")
        counts["failed"] += 1
        return counts

    # An empty source prefix under a non-empty copy means a wrong bucket or a lost listing: the copy
    # keeps its objects, and the run fails so the operator sees it. --allow-empty-prefix lets one run
    # move that prefix to trash, for a source the operator has checked on purpose.
    blocked = set()
    for prefix in PREFIXES:
        if any(k.startswith(prefix) for k in src_keys):
            continue
        if not any(k.startswith(prefix) for k in dst_keys):
            continue
        if prefix in ALLOW_EMPTY:
            log(f"source has no keys under {prefix}: allowed for this run, the copy's {prefix} objects go to trash")
            continue
        blocked.add(prefix)
        counts["failed"] += 1
        log(f"source has no keys under {prefix} while the copy has some: nothing under {prefix} was moved")

    spool = os.path.join(TMP, "spool.bin")
    for key in sorted(src_keys):
        size = src_keys[key]
        if dst_keys.get(key) == size:
            counts["skipped"] += 1
            continue
        try:
            if copy_one(src, dst, key, size, dst_keys.get(key), spool):
                counts["trashed"] += 1
            counts["copied"] += 1
        except Fail as exc:
            counts["failed"] += 1
            log(f"object not copied: {exc.line()}")

    for key in sorted(dst_keys):
        if key in src_keys or prefix_of(key) in blocked:
            continue
        try:
            dst.copy_within(key, trash_key(key), dst_keys[key])
            dst.delete(key, "dst-delete")
            counts["trashed"] += 1
        except Fail as exc:
            counts["failed"] += 1
            log(f"deleted object not moved to trash: {exc.line()}")

    try:
        for key in sorted(dst.list_prefix(TRASH)):
            match = TRASH_RE.match(key)
            if not match:
                continue
            try:
                folder = datetime.date.fromisoformat(match.group(1))
            except ValueError:
                continue
            if (TODAY - folder).days > RETAIN_DAYS:
                dst.delete(key, "dst-prune")
                counts["pruned"] += 1
    except Fail as exc:
        counts["failed"] += 1
        log(f"trash pruning failed: {exc.line()}")
    return counts


def keys_in_dump(path):
    """Blob and recording keys named in one dump's data (pg_restore -a -f -, as text)."""
    found = set()
    table = None
    index = None
    status_index = None
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.rstrip("\n")
            if table is not None:
                if line == "\\.":
                    table = None
                elif index is not None:
                    fields = line.split("\t")
                    if table == "meeting_recordings" and status_index is not None and status_index < len(fields):
                        if fields[status_index] in RECORDING_NO_OBJECT_STATUSES:
                            continue
                    if index < len(fields):
                        value = fields[index]
                        if value.startswith(PREFIXES):
                            found.add(value)
                continue
            match = DUMP_COPY_RE.match(line)
            if match:
                table = match.group(1)
                names = [c.strip().strip('"') for c in match.group(2).split(",")]
                index = names.index("storage_key") if "storage_key" in names else None
                status_index = names.index("status") if table == "meeting_recordings" and "status" in names else None
    return found


def run_verify(dst):
    dumps = int(os.environ["OB_DUMPS"])
    if dumps == 0:
        log("no daily dump from the last 14 days: nothing to check")
        return 1
    needed = set()
    for name in sorted(os.listdir(TMP)):
        if name.startswith("dump-") and name.endswith(".sql"):
            needed |= keys_in_dump(os.path.join(TMP, name))
    present = set()
    try:
        for prefix in PREFIXES:
            present |= set(dst.list_prefix(prefix))
        for key in dst.list_prefix(TRASH):
            match = TRASH_RE.match(key)
            if match:
                present.add(match.group(2))
    except Fail as exc:
        log(f"copy listing failed: {exc.line()}")
        return 1
    missing = len(needed - present)
    log(f"verify dumps={dumps} keys={len(needed)} missing={missing}")
    return 1 if missing else 0


def main():
    mode = os.environ["OB_MODE"]
    if mode == "verify":
        return run_verify(Bucket("DST"))
    counts = run_copy(Bucket("SRC"), Bucket("DST"))
    log("copied={copied} skipped={skipped} trashed={trashed} pruned={pruned} failed={failed}".format(**counts))
    return 1 if counts["failed"] else 0


sys.exit(main())
PYEOF
rc=$?
stg_xtrace_restore
set -e
[ "$rc" -eq 0 ] || exit "$rc"
