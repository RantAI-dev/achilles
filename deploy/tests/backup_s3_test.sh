#!/usr/bin/env bash
# Acceptance tests for the S3 object backup (W4-11): the zstd PostgreSQL dump, the opt-in copy of
# blobs/ and egress/ that backup.sh runs after pg_dump, and the restore check
# (object-backup.sh --verify). Two stub S3 servers on 127.0.0.1 check every request's SigV4
# signature and payload hash. The PostgreSQL steps use the protected fake docker in
# deploy/staging/tests/fakebin, read-only. No real network.
#
#   deploy/tests/backup_s3_test.sh             exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
BIN="$REPO_ROOT/deploy/staging/bin"
FAKE_DOCKER="$REPO_ROOT/deploy/staging/tests/fakebin/fake"
REAL_CURL="$(command -v curl)"
B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
SRC_KEY="SRCKEY0000000000000000"
SRC_SECRET="SRCSECRET000000000000000000000000000000000"
DST_KEY="DSTKEY0000000000000000"
DST_SECRET="DSTSECRET000000000000000000000000000000000"
today="$(date -u +%F)"

failures=0; passed=0; case_name=""; case_ok=1
STUB_PIDS=""
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1; TLS_SRC=0; LOCAL=0; SRC_DELAY=0
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_OBJECT_LOCK="$T/object-lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/deploy/staging" "$T/home/state" "$T/spool"
  : >"$FAKE_DIR/log"; : >"$T/objs.tsv"; : >"$T/fails.txt"
  : >"$T/etc/staging.env"; : >"$T/home/repo/deploy/staging/compose.yaml"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$B" >"$T/home/state/release.env"
  echo FAKEDUMP >"$T/dump"
  write_wrappers
}
teardown() {
  local pid
  for pid in $STUB_PIDS; do kill "$pid" 2>/dev/null || true; done
  STUB_PIDS=""
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  rm -rf "$T"
}
expect_rc() { [ "$(cat "$T/rc")" = "$1" ] || fail "exit $(cat "$T/rc"), want $1; output: $(tail -4 "$T/out")"; }
expect_nonzero() { [ "$(cat "$T/rc")" != 0 ] || fail "exit 0, want non-zero; output: $(tail -4 "$T/out")"; }
out_has() { grep -qF -- "$1" "$T/out" || fail "output lacks '$1': $(tail -4 "$T/out")"; }
out_lacks() { ! grep -qF -- "$1" "$T/out" || fail "output contains '$1'"; }
secret_nowhere() {
  local secret="$1" f
  for f in "$T/out" "$T/curl-argv" "$T/docker-argv" "$T/src.log" "$T/dst.log"; do
    [ -f "$f" ] || continue
    grep -qF -- "$secret" "$f" && fail "secret leaked into ${f##*/}"
  done
}

# Wrappers in front of the fake docker and the real curl: they log argv (never a secret, because
# curl reads its credentials from stdin) and answer the caddy CA and restore-data calls.
write_wrappers() {
  # The fake answers to the name it is run by, so it is reached through a link named docker.
  mkdir -p "$T/real" && ln -sf "$FAKE_DOCKER" "$T/real/docker"
  cat >"$T/fakebin/docker" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$T/docker-argv"
case "\$*" in
  *" ps -q caddy")
    echo caddy-cid; exit 0 ;;
  cp\ *)
    cp "$T/caddy-root.crt" "\${*: -1}"; exit 0 ;;
  *" pg_restore "*" -f -")
    input="\$(cat)"
    case "\$input" in
      *FAKEDUMP-OLD*) cat "$T/restore-old.sql" ;;
      *) cat "$T/restore-recent.sql" ;;
    esac
    exit 0 ;;
esac
exec "$T/real/docker" "\$@"
EOF
  cat >"$T/fakebin/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$T/curl-argv"
exec "$REAL_CURL" "\$@"
EOF
  chmod +x "$T/fakebin/docker" "$T/fakebin/curl"
  cat >"$T/restore-recent.sql" <<'SQL'
--
-- fixture: PostgreSQL data for a dump from the last 14 days
--
COPY public.blobs (id, org_id, status, storage_key) FROM stdin;
b1	o1	ready	blobs/o/a
b2	o1	pending	\N
b3	o1	ready	blobs/o/b
\.

COPY public.meeting_recordings (id, org_id, storage_key) FROM stdin;
r1	o1	egress/o/r.mp4
\.
SQL
  cat >"$T/restore-old.sql" <<'SQL'
COPY public.blobs (id, org_id, status, storage_key) FROM stdin;
b9	o1	ready	blobs/o/zz
\.
SQL
}

run_bk() { PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/backup.sh" >"$T/out" 2>&1; echo $? >"$T/rc"; }
run_obj() { PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" ACHILLES_BACKUP_MULTIPART_THRESHOLD="${ACHILLES_BACKUP_MULTIPART_THRESHOLD:-}" ACHILLES_BACKUP_MULTIPART_PART_SIZE="${ACHILLES_BACKUP_MULTIPART_PART_SIZE:-}" bash "$BIN/object-backup.sh" "$@" >"$T/out" 2>&1; echo $? >"$T/rc"; }
# The same runs under bash -x: the trace goes to the same output file the secret checks read.
run_obj_x() { PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" ACHILLES_BACKUP_MULTIPART_THRESHOLD="${ACHILLES_BACKUP_MULTIPART_THRESHOLD:-}" ACHILLES_BACKUP_MULTIPART_PART_SIZE="${ACHILLES_BACKUP_MULTIPART_PART_SIZE:-}" bash -x "$BIN/object-backup.sh" >"$T/out" 2>&1; echo $? >"$T/rc"; }
run_bk_x() { PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash -x "$BIN/backup.sh" >"$T/out" 2>&1; echo $? >"$T/rc"; }

# One object in the source ("src") or destination ("dst") stub: side key body [content-type] [cd].
obj() {
  printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$(printf '%s' "$3" | base64 -w0)" "${4:-application/octet-stream}" "${5:-}" >>"$T/objs.tsv"
}
# Makes the stub on one side answer HTTP 500 to METHOD on key ("*" for any key; LIST for a listing).
fail_on() { printf '%s %s %s\n' "$1" "$2" "$3" >>"$T/fails.txt"; }

write_stub() {
  cat >"$T/s3stub.py" <<'PYEOF'
import base64, hashlib, hmac, json, os, re, sys, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.sax.saxutils import escape

work, name, seed_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(seed_path, encoding="utf-8") as fh:
    seed = json.load(fh)
creds = seed["creds"]
bucket = seed["bucket"]
page = int(seed.get("page_size", 2))
delay_get = float(seed.get("delay_get", 0))
objects = {k: dict(v) for k, v in seed["objects"].items()}
fails = [tuple(line.split(" ", 2)) for line in seed.get("fails", [])]
LOG = os.path.join(work, name + ".log")
STATE = os.path.join(work, name + ".state.json")
uploads = {}
upload_seq = [0]


def save_state():
    out = {k: {"size": len(base64.b64decode(v["body"])), "body": v["body"],
               "ct": v["ct"], "cd": v["cd"]} for k, v in objects.items()}
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(out, fh)
    os.replace(tmp, STATE)


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def hmac_sha256(key, msg):
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def signature_ok(method, raw_path, raw_query, headers):
    auth = headers.get("authorization", "")
    prefix = "AWS4-HMAC-SHA256 "
    if not auth.startswith(prefix):
        return False
    fields = {}
    for part in auth[len(prefix):].split(","):
        k, _, v = part.strip().partition("=")
        fields[k] = v
    try:
        access, date, region, service, term = fields["Credential"].split("/")
    except (KeyError, ValueError):
        return False
    if access not in creds:
        return False
    signed = fields.get("SignedHeaders", "").split(";")
    canon_headers = "".join(f"{h}:{' '.join(headers.get(h, '').split())}\n" for h in signed)
    query = "&".join(sorted(raw_query.split("&"))) if raw_query else ""
    payload = headers.get("x-amz-content-sha256", "")
    canonical = "\n".join([method, raw_path, query, canon_headers, ";".join(signed), payload])
    scope = f"{date}/{region}/{service}/{term}"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", headers.get("x-amz-date", ""), scope,
                         sha256_hex(canonical.encode("utf-8"))])
    k = hmac_sha256(("AWS4" + creds[access]).encode("utf-8"), date)
    for part in (region, service, term):
        k = hmac_sha256(k, part)
    expected = hmac.new(k, to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, fields.get("Signature", ""))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def log_op(self, op, key):
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(f"{op} {key or '-'}\n")

    def reply(self, status, body=b"", headers=None):
        self.send_response(status)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body and self.command != "HEAD":
            self.wfile.write(body)

    def error(self, status, code):
        body = f'<?xml version="1.0"?><Error><Code>{code}</Code></Error>'.encode()
        self.reply(status, body, {"Content-Type": "application/xml"})

    def list_objects(self, query):
        prefix = query.get("prefix", [""])[0]
        start = int(query.get("continuation-token", ["0"])[0])
        keys = sorted(k for k in objects if k.startswith(prefix))
        chunk = keys[start:start + page]
        more = start + page < len(keys)
        items = "".join(
            f"<Contents><Key>{escape(k)}</Key><Size>{len(base64.b64decode(objects[k]['body']))}</Size></Contents>"
            for k in chunk)
        tail = f"<NextContinuationToken>{start + page}</NextContinuationToken>" if more else ""
        xml = ('<?xml version="1.0" encoding="UTF-8"?>'
               '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
               f"<Name>{bucket}</Name><Prefix>{escape(prefix)}</Prefix>"
               f"<KeyCount>{len(chunk)}</KeyCount>"
               f"<IsTruncated>{'true' if more else 'false'}</IsTruncated>{tail}{items}"
               "</ListBucketResult>")
        self.reply(200, xml.encode(), {"Content-Type": "application/xml"})

    def handle_request(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        parts = urllib.parse.urlsplit(self.path)
        headers = {k.lower(): v for k, v in self.headers.items()}
        if not signature_ok(self.command, parts.path, parts.query, headers):
            self.log_op("AUTHFAIL", "")
            self.error(403, "SignatureDoesNotMatch")
            return
        if self.command in ("POST", "PUT") and "Content-Length" not in self.headers:
            # S3 and R2 answer 411 to a POST or PUT that names no length, even an empty one.
            self.log_op("MISSINGLENGTH", parts.path)
            self.error(411, "MissingContentLength")
            return
        segs = parts.path.split("/")[1:]
        req_bucket = urllib.parse.unquote(segs[0]) if segs else ""
        key = urllib.parse.unquote("/".join(segs[1:])) if len(segs) > 1 else ""
        query = urllib.parse.parse_qs(parts.query, keep_blank_values=True)
        if req_bucket != bucket:
            self.error(404, "NoSuchBucket")
            return
        if self.command == "GET" and not key:
            op = "LIST"
        elif self.command == "POST" and "uploads" in query:
            op = "CREATE"
        elif self.command == "POST" and "uploadId" in query:
            op = "COMPLETE"
        elif self.command == "DELETE" and "uploadId" in query:
            op = "ABORT"
        elif self.command == "PUT" and "partNumber" in query and "x-amz-copy-source" in headers:
            op = "UPLOADPARTCOPY"
        elif self.command == "PUT" and "partNumber" in query:
            op = "UPLOADPART"
        elif self.command == "PUT" and "x-amz-copy-source" in headers:
            op = "COPY"
        else:
            op = self.command
        self.log_op(op, key)
        if op == "GET" and delay_get:
            time.sleep(delay_get)
        if any(m == op and k in ("*", key) for m, k in fails):
            self.error(500, "InternalError")
            return
        if op == "LIST":
            self.list_objects(query)
            return
        if op in ("GET", "HEAD"):
            if key not in objects:
                self.reply(404) if op == "HEAD" else self.error(404, "NoSuchKey")
                return
            obj = objects[key]
            hdrs = {"Content-Type": obj["ct"]}
            if obj["cd"]:
                hdrs["Content-Disposition"] = obj["cd"]
            self.reply(200, base64.b64decode(obj["body"]), hdrs)
            return
        if op == "PUT":
            payload = headers.get("x-amz-content-sha256", "")
            if payload != "UNSIGNED-PAYLOAD" and payload != sha256_hex(body):
                self.error(400, "XAmzContentSHA256Mismatch")
                return
            objects[key] = {"body": base64.b64encode(body).decode(),
                            "ct": headers.get("content-type", "application/octet-stream"),
                            "cd": headers.get("content-disposition", "")}
            save_state()
            self.reply(200)
            return
        if op == "COPY":
            src = urllib.parse.unquote(headers["x-amz-copy-source"]).lstrip("/")
            src_bucket, _, src_key = src.partition("/")
            if src_bucket != bucket or src_key not in objects:
                self.error(404, "NoSuchKey")
                return
            objects[key] = dict(objects[src_key])
            save_state()
            self.reply(200, b'<?xml version="1.0"?><CopyObjectResult><ETag>"c"</ETag></CopyObjectResult>',
                       {"Content-Type": "application/xml"})
            return
        if op == "DELETE":
            objects.pop(key, None)
            save_state()
            self.reply(204)
            return
        if op == "CREATE":
            upload_seq[0] += 1
            upload_id = f"upload-{upload_seq[0]}"
            uploads[upload_id] = {"key": key, "parts": {},
                                  "ct": headers.get("content-type", "application/octet-stream"),
                                  "cd": headers.get("content-disposition", "")}
            xml = ('<?xml version="1.0" encoding="UTF-8"?>'
                   '<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                   f"<Bucket>{bucket}</Bucket><Key>{escape(key)}</Key><UploadId>{upload_id}</UploadId>"
                   "</InitiateMultipartUploadResult>")
            self.reply(200, xml.encode(), {"Content-Type": "application/xml"})
            return
        if op in ("UPLOADPART", "UPLOADPARTCOPY"):
            upload_id = query.get("uploadId", [""])[0]
            number = int(query.get("partNumber", ["0"])[0])
            pending = uploads.get(upload_id)
            if pending is None or pending["key"] != key:
                self.error(404, "NoSuchUpload")
                return
            if op == "UPLOADPART":
                payload = headers.get("x-amz-content-sha256", "")
                if payload != "UNSIGNED-PAYLOAD" and payload != sha256_hex(body):
                    self.error(400, "XAmzContentSHA256Mismatch")
                    return
                data = body
            else:
                src = urllib.parse.unquote(headers["x-amz-copy-source"]).lstrip("/")
                src_bucket, _, src_key = src.partition("/")
                if src_bucket != bucket or src_key not in objects:
                    self.error(404, "NoSuchKey")
                    return
                match = re.fullmatch(r"bytes=(\d+)-(\d+)", headers.get("x-amz-copy-source-range", ""))
                if not match:
                    self.error(400, "InvalidArgument")
                    return
                data = base64.b64decode(objects[src_key]["body"])[int(match.group(1)):int(match.group(2)) + 1]
            etag = '"' + hashlib.md5(data).hexdigest() + '"'
            pending["parts"][number] = {"etag": etag, "body": bytes(data)}
            if op == "UPLOADPART":
                self.reply(200, b"", {"ETag": etag})
            else:
                xml = ('<?xml version="1.0" encoding="UTF-8"?>'
                       '<CopyPartResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                       f"<ETag>{escape(etag)}</ETag></CopyPartResult>")
                self.reply(200, xml.encode(), {"Content-Type": "application/xml"})
            return
        if op == "COMPLETE":
            upload_id = query.get("uploadId", [""])[0]
            pending = uploads.get(upload_id)
            if pending is None or pending["key"] != key:
                self.error(404, "NoSuchUpload")
                return
            listed = [(int(n), e) for n, e in re.findall(r"<PartNumber>(\d+)</PartNumber><ETag>([^<]+)</ETag>", body.decode("utf-8", "replace"))]
            if [n for n, _ in listed] != sorted(pending["parts"]) or any(pending["parts"][n]["etag"] != e for n, e in listed):
                self.error(400, "InvalidPart")
                return
            objects[key] = {"body": base64.b64encode(b"".join(pending["parts"][n]["body"] for n, _ in listed)).decode(),
                            "ct": pending["ct"], "cd": pending["cd"]}
            del uploads[upload_id]
            save_state()
            xml = ('<?xml version="1.0" encoding="UTF-8"?>'
                   '<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                   f"<Bucket>{bucket}</Bucket><Key>{escape(key)}</Key><ETag>\"m\"</ETag>"
                   "</CompleteMultipartUploadResult>")
            self.reply(200, xml.encode(), {"Content-Type": "application/xml"})
            return
        if op == "ABORT":
            uploads.pop(query.get("uploadId", [""])[0], None)
            self.reply(204)
            return
        self.error(405, "MethodNotAllowed")

    do_GET = do_HEAD = do_PUT = do_DELETE = do_POST = handle_request


save_state()
server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server.daemon_threads = True
if seed.get("tls"):
    import ssl
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(seed["tls"]["cert"], seed["tls"]["key"])
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
with open(os.path.join(work, name + ".port"), "w", encoding="utf-8") as fh:
    fh.write(str(server.server_address[1]))
server.serve_forever()
PYEOF
  cat >"$T/mkseed.py" <<'PYEOF'
import json, os, sys
work = sys.argv[1]
src_key, src_secret = os.environ["SRC_KEY"], os.environ["SRC_SECRET"]
dst_key, dst_secret = os.environ["DST_KEY"], os.environ["DST_SECRET"]
objects = {"src": {}, "dst": {}}
with open(os.path.join(work, "objs.tsv"), encoding="utf-8") as fh:
    for line in fh:
        side, key, body, ct, cd = line.rstrip("\n").split("\t")
        objects[side][key] = {"body": body, "ct": ct, "cd": cd}
fails = {"src": [], "dst": []}
with open(os.path.join(work, "fails.txt"), encoding="utf-8") as fh:
    for line in fh:
        if line.strip():
            side, rest = line.split(" ", 1)
            fails[side].append(rest.strip())
tls = os.environ.get("TLS_SRC") == "1"
seeds = {
    "src": {"bucket": "achilles-staging", "creds": {src_key: src_secret},
            "objects": objects["src"], "fails": fails["src"],
            "delay_get": float(os.environ.get("SRC_DELAY", "0")),
            "tls": {"cert": os.path.join(work, "caddy-root.crt"), "key": os.path.join(work, "key.pem")} if tls else None},
    "dst": {"bucket": "achilles-backup", "creds": {dst_key: dst_secret},
            "objects": objects["dst"], "fails": fails["dst"], "tls": None},
}
for side, seed in seeds.items():
    with open(os.path.join(work, f"seed-{side}.json"), "w", encoding="utf-8") as fh:
        json.dump(seed, fh)
PYEOF
}

# Starts the source and destination stubs from objs.tsv and fails.txt, and records their ports.
start_stubs() {
  write_stub
  SRC_KEY="$SRC_KEY" SRC_SECRET="$SRC_SECRET" DST_KEY="$DST_KEY" DST_SECRET="$DST_SECRET" \
    TLS_SRC="${TLS_SRC:-0}" SRC_DELAY="${SRC_DELAY:-0}" python3 -I "$T/mkseed.py" "$T" || { fail "could not build stub seeds"; return 1; }
  python3 -I "$T/s3stub.py" "$T" src "$T/seed-src.json" &
  STUB_PIDS="$STUB_PIDS $!"
  python3 -I "$T/s3stub.py" "$T" dst "$T/seed-dst.json" &
  STUB_PIDS="$STUB_PIDS $!"
  local p
  for p in "$T/src.port" "$T/dst.port"; do
    for _ in $(seq 1 150); do [ -s "$p" ] && break; sleep 0.1; done
    [ -s "$p" ] || { fail "stub did not start ($p)"; return 1; }
  done
  SRC_PORT="$(cat "$T/src.port")"; DST_PORT="$(cat "$T/dst.port")"
}

# staging.env with the source (external mode unless LOCAL=1) and the destination configured.
s3_env() {
  local src_endpoint="http://127.0.0.1:${SRC_PORT}"
  if [ "${LOCAL:-0}" = 1 ]; then src_endpoint="http://seaweedfs:8333"; fi
  cat >"$T/etc/staging.env" <<EOF
ACHILLES_STAGING_HOST=127.0.0.1
ACHILLES_S3_PORT=${SRC_PORT}
ACHILLES_S3_ENDPOINT=${src_endpoint}
ACHILLES_S3_BUCKET=achilles-staging
ACHILLES_S3_REGION=us-east-1
ACHILLES_S3_ACCESS_KEY_ID=${SRC_KEY}
ACHILLES_S3_SECRET_ACCESS_KEY=${SRC_SECRET}
ACHILLES_BACKUP_S3_ENDPOINT=http://127.0.0.1:${DST_PORT}
ACHILLES_BACKUP_S3_BUCKET=achilles-backup
ACHILLES_BACKUP_S3_REGION=us-east-1
ACHILLES_BACKUP_S3_ACCESS_KEY_ID=${DST_KEY}
ACHILLES_BACKUP_S3_SECRET_ACCESS_KEY=${DST_SECRET}
EOF
}

# Stub state: the size of a key in a side's bucket ("" when absent), its body, and its key list.
side_size() { python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); print(s[sys.argv[2]]["size"] if sys.argv[2] in s else "")' "$T/$1.state.json" "$2"; }
side_body() { python3 -I -c 'import json,sys,base64; s=json.load(open(sys.argv[1])); print(base64.b64decode(s[sys.argv[2]]["body"]).decode() if sys.argv[2] in s else "")' "$T/$1.state.json" "$2"; }
side_ct() { python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); print(s[sys.argv[2]]["ct"] if sys.argv[2] in s else "")' "$T/$1.state.json" "$2"; }
side_cd() { python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); print(s[sys.argv[2]]["cd"] if sys.argv[2] in s else "")' "$T/$1.state.json" "$2"; }
side_keys() { python3 -I -c 'import json,sys; [print(k) for k in sorted(json.load(open(sys.argv[1])))]' "$T/$1.state.json"; }
side_sha() { python3 -I -c 'import json,sys,base64,hashlib; s=json.load(open(sys.argv[1])); print(hashlib.sha256(base64.b64decode(s[sys.argv[2]]["body"])).hexdigest() if sys.argv[2] in s else "")' "$T/$1.state.json" "$2"; }
# Lines of the stub's request log, one per request: "OP key".
log_count() { local n; n="$(grep -c -E -- "$1" "$T/$2.log" 2>/dev/null)"; echo "${n:-0}"; }

# --- PostgreSQL dump -------------------------------------------------------------------------

setup "the daily PostgreSQL dump is written with zstd compression"
run_bk; expect_rc 0
grep -qF 'pg_dump -Fc --compress=zstd:1' "$T/docker-argv" \
  || fail "pg_dump is not run with -Fc --compress=zstd:1: $(grep pg_dump "$T/docker-argv" | tail -1)"
grep -q 'gzip' "$T/docker-argv" && fail "a gzip option reached docker"
[ -n "$(ls "$T/backups"/achilles-*.dump 2>/dev/null)" ] || fail "no daily dump in $T/backups"
teardown

# --- opt-in ----------------------------------------------------------------------------------

setup "without the S3 backup variables the object copy is skipped and the backup passes"
run_bk; expect_rc 0
[ ! -e "$T/curl-argv" ] || fail "curl ran while the S3 backup variables are unset"
[ ! -e "$T/home/state/last-object-backup" ] || fail "object backup state written while unset"
teardown

setup "a partly set destination fails the run, names the missing variable and prints no secret"
printf 'ACHILLES_BACKUP_S3_ENDPOINT=http://127.0.0.1:9\nACHILLES_BACKUP_S3_ACCESS_KEY_ID=%s\nACHILLES_BACKUP_S3_SECRET_ACCESS_KEY=%s\n' \
  "$DST_KEY" "$DST_SECRET" >"$T/etc/staging.env"
run_bk; expect_nonzero
out_has ACHILLES_BACKUP_S3_BUCKET
secret_nowhere "$DST_SECRET"
teardown

# --- copy ------------------------------------------------------------------------------------

setup "a first run copies blobs/ and egress/, keeps content types, and skips uploads/ and exports/"
obj src blobs/o/a "AAAA" image/webp
obj src blobs/o/b "BBBBBBBB" image/png
obj src egress/o/r.mp4 "MOVIE" video/mp4 'attachment; filename="r.mp4"'
obj src uploads/o/u "UPLOAD"
obj src exports/o/x "EXPORT"
obj dst blobs/o/gone "GONE" image/webp
obj dst blobs/o/b "old" image/png
start_stubs
s3_env
run_obj; expect_rc 0
[ "$(side_size dst blobs/o/a)" = 4 ] || fail "blobs/o/a not copied (size '$(side_size dst blobs/o/a)')"
[ "$(side_body dst blobs/o/a)" = AAAA ] || fail "blobs/o/a body differs"
[ "$(side_size dst blobs/o/b)" = 8 ] || fail "changed blobs/o/b not replaced (size '$(side_size dst blobs/o/b)')"
[ "$(side_size dst egress/o/r.mp4)" = 5 ] || fail "egress/o/r.mp4 not copied"
[ "$(side_ct dst egress/o/r.mp4)" = video/mp4 ] || fail "egress content type lost: '$(side_ct dst egress/o/r.mp4)'"
[ "$(side_cd dst egress/o/r.mp4)" = 'attachment; filename="r.mp4"' ] || fail "egress content disposition lost"
[ -z "$(side_size dst blobs/o/gone)" ] || fail "deleted blobs/o/gone is still in the live copy"
side_keys dst >"$T/dst-keys.txt"
grep -Eq '^(uploads|exports)/' "$T/dst-keys.txt" && fail "uploads/ or exports/ reached the copy"
out_has "object-backup: copied=3"
teardown

setup "a deleted object moves to a dated trash folder, and a changed object keeps its old version there"
obj src blobs/o/a "AAAA" image/webp
obj dst blobs/o/gone "GONE" image/webp
obj dst blobs/o/b "old" image/png
obj src blobs/o/b "BBBBBBBB" image/png
start_stubs
s3_env
run_obj; expect_rc 0
[ "$(side_size dst "trash/$today/blobs/o/gone")" = 4 ] || fail "deleted object not in today's trash folder"
[ "$(side_body dst "trash/$today/blobs/o/gone")" = GONE ] || fail "trashed body differs"
[ "$(side_size dst "trash/$today/blobs/o/b")" = 3 ] || fail "old version of a changed object not kept in trash"
teardown

setup "a second run copies nothing it already has"
obj src blobs/o/a "AAAA" image/webp
obj src egress/o/r.mp4 "MOVIE" video/mp4
start_stubs
s3_env
run_obj; expect_rc 0
: >"$T/src.log"; : >"$T/dst.log"
run_obj; expect_rc 0
[ "$(log_count '^GET ' src)" = 0 ] || fail "second run downloaded objects it already had"
[ "$(log_count '^(PUT|COPY|DELETE) ' dst)" = 0 ] || fail "second run wrote to the copy"
out_has "copied=0"
teardown

setup "trash folders more than 15 days old are pruned and newer ones are kept"
old16="$(date -u -d '16 days ago' +%F)"; old15="$(date -u -d '15 days ago' +%F)"; old1="$(date -u -d '1 day ago' +%F)"
obj src blobs/o/a "AAAA" image/webp
obj dst blobs/o/a "AAAA" image/webp
obj dst "trash/$old16/blobs/o/expired" "x" image/webp
obj dst "trash/$old15/blobs/o/kept15" "x" image/webp
obj dst "trash/$old1/blobs/o/kept1" "x" image/webp
obj dst "trash/notes.txt" "x" text/plain
start_stubs
s3_env
run_obj; expect_rc 0
[ -z "$(side_size dst "trash/$old16/blobs/o/expired")" ] || fail "a trash folder 16 days old was not pruned"
[ -n "$(side_size dst "trash/$old15/blobs/o/kept15")" ] || fail "a trash folder 15 days old was pruned too early"
[ -n "$(side_size dst "trash/$old1/blobs/o/kept1")" ] || fail "a recent trash folder was pruned"
[ -n "$(side_size dst trash/notes.txt)" ] || fail "a trash key outside the dated layout was deleted"
teardown

setup "a failed source listing deletes nothing from the copy"
obj src blobs/o/a "AAAA" image/webp
obj dst blobs/o/a "AAAA" image/webp
obj dst blobs/o/gone "GONE" image/webp
fail_on src LIST '*'
start_stubs
s3_env
run_obj; expect_nonzero
[ -n "$(side_size dst blobs/o/gone)" ] || fail "the copy lost a key after the source listing failed"
[ "$(log_count '^(DELETE|COPY) ' dst)" = 0 ] || fail "the copy was changed after the source listing failed"
teardown

setup "one object that fails to copy fails the run and the rest still copy and trash"
obj src blobs/o/a "AAAA" image/webp
obj src blobs/o/b "BBBBBBBB" image/png
obj dst blobs/o/gone "GONE" image/webp
fail_on src GET blobs/o/a
start_stubs
s3_env
run_obj; expect_nonzero
out_has "failed=1"
[ "$(side_size dst blobs/o/b)" = 8 ] || fail "the other object was not copied after one failed"
[ -n "$(side_size dst "trash/$today/blobs/o/gone")" ] || fail "the deleted object was not trashed after one failed"
teardown

# --- multipart: objects above the single-request cap -------------------------------------------
# The threshold is lowered to 8 MiB and the part size is S3's 5 MiB minimum, so no case needs an
# object near the real 5 GiB cap. A 12 MiB object has three parts (5, 5 and 2 MiB).
big() { yes 0123456789 | tr -d '\n' | head -c "$1"; }
big_sha() { big "$1" | sha256sum | cut -d' ' -f1; }

setup "an object above the multipart threshold is uploaded in parts and completed"
export ACHILLES_BACKUP_MULTIPART_THRESHOLD=8388608 ACHILLES_BACKUP_MULTIPART_PART_SIZE=5242880
obj src egress/o/big.mp4 "$(big 12582912)" video/mp4
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
run_obj; expect_rc 0
unset ACHILLES_BACKUP_MULTIPART_THRESHOLD ACHILLES_BACKUP_MULTIPART_PART_SIZE
[ "$(side_size dst egress/o/big.mp4)" = 12582912 ] || fail "the large object was not copied (size '$(side_size dst egress/o/big.mp4)')"
[ "$(side_sha dst egress/o/big.mp4)" = "$(big_sha 12582912)" ] || fail "the large object's parts did not assemble to its body"
[ "$(side_ct dst egress/o/big.mp4)" = video/mp4 ] || fail "the large object's content type was lost"
[ "$(log_count '^CREATE ' dst)" = 1 ] || fail "expected one multipart create, log: $(cat "$T/dst.log")"
[ "$(log_count '^UPLOADPART ' dst)" = 3 ] || fail "expected three uploaded parts for 12 MiB at a 5 MiB part size, log: $(cat "$T/dst.log")"
[ "$(log_count '^COMPLETE ' dst)" = 1 ] || fail "the multipart upload was not completed"
[ "$(log_count '^ABORT ' dst)" = 0 ] || fail "a completed upload was aborted"
grep -qxF 'PUT egress/o/big.mp4' "$T/dst.log" && fail "the large object took the single PUT path"
teardown

setup "an object exactly at the multipart threshold takes the single-request path"
export ACHILLES_BACKUP_MULTIPART_THRESHOLD=8388608 ACHILLES_BACKUP_MULTIPART_PART_SIZE=5242880
obj src egress/o/cap.mp4 "$(big 8388608)" video/mp4
start_stubs
s3_env
run_obj; expect_rc 0
unset ACHILLES_BACKUP_MULTIPART_THRESHOLD ACHILLES_BACKUP_MULTIPART_PART_SIZE
[ "$(side_sha dst egress/o/cap.mp4)" = "$(big_sha 8388608)" ] || fail "the at-cap object was not copied"
grep -qxF 'PUT egress/o/cap.mp4' "$T/dst.log" || fail "the at-cap object did not take the single PUT path"
[ "$(log_count '^CREATE ' dst)" = 0 ] || fail "the at-cap object started a multipart upload"
[ "$(log_count '^UPLOADPART ' dst)" = 0 ] || fail "the at-cap object uploaded a part"
teardown

setup "a failed multipart part aborts the upload, fails the run, and the other objects still copy"
export ACHILLES_BACKUP_MULTIPART_THRESHOLD=8388608 ACHILLES_BACKUP_MULTIPART_PART_SIZE=5242880
obj src egress/o/big.mp4 "$(big 12582912)" video/mp4
obj src blobs/o/a "AAAA" image/webp
fail_on dst UPLOADPART egress/o/big.mp4
start_stubs
s3_env
run_obj; expect_nonzero
unset ACHILLES_BACKUP_MULTIPART_THRESHOLD ACHILLES_BACKUP_MULTIPART_PART_SIZE
out_has "failed=1"
out_has "copied=1"
[ -z "$(side_size dst egress/o/big.mp4)" ] || fail "the failed large object landed in the copy"
[ "$(log_count '^ABORT ' dst)" = 1 ] || fail "the failed upload was not aborted, log: $(cat "$T/dst.log")"
[ "$(log_count '^COMPLETE ' dst)" = 0 ] || fail "a failed upload was completed"
[ "$(side_size dst blobs/o/a)" = 4 ] || fail "the other object was not copied after the failed part"
teardown

setup "a large replaced object is kept in trash with a multipart copy"
export ACHILLES_BACKUP_MULTIPART_THRESHOLD=8388608 ACHILLES_BACKUP_MULTIPART_PART_SIZE=5242880
obj src blobs/o/b "NEW!" image/png
obj dst blobs/o/b "$(big 12582912)" image/png 'inline; filename="b.png"'
start_stubs
s3_env
run_obj; expect_rc 0
unset ACHILLES_BACKUP_MULTIPART_THRESHOLD ACHILLES_BACKUP_MULTIPART_PART_SIZE
[ "$(side_size dst "trash/$today/blobs/o/b")" = 12582912 ] || fail "the old large version is not in today's trash folder"
[ "$(side_sha dst "trash/$today/blobs/o/b")" = "$(big_sha 12582912)" ] || fail "the trashed large object's parts did not assemble to its body"
[ "$(side_ct dst "trash/$today/blobs/o/b")" = image/png ] || fail "the trashed large object lost its content type: '$(side_ct dst "trash/$today/blobs/o/b")'"
[ "$(side_cd dst "trash/$today/blobs/o/b")" = 'inline; filename="b.png"' ] || fail "the trashed large object lost its content disposition"
[ "$(side_body dst blobs/o/b)" = "NEW!" ] || fail "the replacement object was not copied"
[ "$(log_count '^UPLOADPARTCOPY ' dst)" = 3 ] || fail "expected three copied parts for the trash copy, log: $(cat "$T/dst.log")"
[ "$(log_count '^COMPLETE ' dst)" = 1 ] || fail "the trash multipart copy was not completed"
teardown

setup "a failed CompleteMultipartUpload aborts the upload, fails that object, and the other objects still copy"
export ACHILLES_BACKUP_MULTIPART_THRESHOLD=8388608 ACHILLES_BACKUP_MULTIPART_PART_SIZE=5242880
obj src egress/o/big.mp4 "$(big 12582912)" video/mp4
obj src blobs/o/a "AAAA" image/webp
fail_on dst COMPLETE egress/o/big.mp4
start_stubs
s3_env
run_obj; expect_nonzero
unset ACHILLES_BACKUP_MULTIPART_THRESHOLD ACHILLES_BACKUP_MULTIPART_PART_SIZE
out_has "failed=1"
out_has "copied=1"
[ "$(log_count '^UPLOADPART ' dst)" = 3 ] || fail "expected three uploaded parts before the completion, log: $(cat "$T/dst.log")"
[ "$(log_count '^COMPLETE ' dst)" = 1 ] || fail "the completion was not attempted, log: $(cat "$T/dst.log")"
[ "$(log_count '^ABORT ' dst)" = 1 ] || fail "the upload was not aborted after the failed completion, log: $(cat "$T/dst.log")"
[ -z "$(side_size dst egress/o/big.mp4)" ] || fail "the object whose completion failed is in the copy"
[ "$(side_size dst blobs/o/a)" = 4 ] || fail "the other object was not copied after the failed completion"
teardown

setup "a failed UploadPartCopy aborts the trash copy, and the replaced object keeps its old version"
export ACHILLES_BACKUP_MULTIPART_THRESHOLD=8388608 ACHILLES_BACKUP_MULTIPART_PART_SIZE=5242880
obj src blobs/o/b "NEW!" image/png
obj src blobs/o/a "AAAA" image/webp
obj dst blobs/o/b "$(big 12582912)" image/png 'inline; filename="b.png"'
fail_on dst UPLOADPARTCOPY "trash/$today/blobs/o/b"
start_stubs
s3_env
run_obj; expect_nonzero
unset ACHILLES_BACKUP_MULTIPART_THRESHOLD ACHILLES_BACKUP_MULTIPART_PART_SIZE
out_has "failed=1"
out_has "copied=1"
[ "$(log_count '^ABORT ' dst)" = 1 ] || fail "the failed trash copy was not aborted, log: $(cat "$T/dst.log")"
[ "$(log_count '^COMPLETE ' dst)" = 0 ] || fail "a failed trash copy was completed"
[ -z "$(side_size dst "trash/$today/blobs/o/b")" ] || fail "a failed trash copy left an object in trash"
[ "$(side_sha dst blobs/o/b)" = "$(big_sha 12582912)" ] || fail "the replaced object changed after its trash copy failed"
[ "$(side_size dst blobs/o/a)" = 4 ] || fail "the other object was not copied after the failed trash copy"
teardown

# --- multipart limits, in process: the copy script's functions run with their requests faked ----
# object-backup.sh's Python runs only from its heredoc, so these cases load everything above its
# final sys.exit line and call the functions. No request leaves the process.

setup "a failure that is not an HTTP one still aborts the multipart upload"
sed -n '/^import datetime$/,/^sys.exit(main())$/p' "$BIN/object-backup.sh" | sed '$d' >"$T/defs.py"
truncate -s 12582912 "$T/part-src.bin"
OB_TMP="$T" OB_DST_ENDPOINT=http://127.0.0.1:9 OB_DST_BUCKET=achilles-backup OB_DST_REGION=us-east-1 \
  OB_DST_KEY_ID=FAKEKEY OB_DST_SECRET=FAKESECRET python3 -I - "$T/defs.py" "$T/part-src.bin" <<'PYEOF' >"$T/out" 2>&1 \
  || fail "the abort check failed: $(tail -n 3 "$T/out")"
import sys
ns = {}
exec(compile(open(sys.argv[1], encoding="utf-8").read(), "object-backup", "exec"), ns)
ns["MULTIPART_PART_SIZE"] = 5 * 1024 ** 2
bucket = ns["Bucket"]("DST")
calls = []


def request(method, key=None, query=None, payload=None, out=None, upload=None, extra=(), phase="request"):
    calls.append(phase)
    if phase == "dst-mp-part" and calls.count("dst-mp-part") == 2:
        raise OSError("simulated local write error")
    return 200, {"etag": '"e%d"' % len(calls)}, bucket.empty


bucket.request = request
bucket._mp_create = lambda key, extra, phase: "UP1"
aborts = []
bucket._mp_abort = lambda key, upload_id: aborts.append(upload_id)
try:
    bucket._put_multipart("blobs/o/a", sys.argv[2], 12 * 1024 ** 2, [])
except ns["Fail"] as exc:
    if exc.phase != "dst-mp-part":
        raise SystemExit(f"the local error was reported as phase {exc.phase}")
else:
    raise SystemExit("the failed part did not raise")
if aborts != ["UP1"]:
    raise SystemExit(f"the upload was not aborted: {aborts}")
PYEOF
teardown

setup "a part is streamed to disk in reads of at most 1 MiB, and the parts add up to the object"
sed -n '/^import datetime$/,/^sys.exit(main())$/p' "$BIN/object-backup.sh" | sed '$d' >"$T/defs.py"
big 12582912 >"$T/part-src.bin"
OB_TMP="$T" OB_DST_ENDPOINT=http://127.0.0.1:9 OB_DST_BUCKET=achilles-backup OB_DST_REGION=us-east-1 \
  OB_DST_KEY_ID=FAKEKEY OB_DST_SECRET=FAKESECRET python3 -I - "$T/defs.py" "$T/part-src.bin" <<'PYEOF' >"$T/out" 2>&1 \
  || fail "parts are not streamed: $(tail -n 3 "$T/out")"
import sys
real_open = open
reads = []


class Spy:
    def __init__(self, fh):
        self.fh = fh

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.fh.close()

    def read(self, size=-1):
        reads.append(size)
        return self.fh.read(size)


def spy_open(path, mode="r", *args, **kwargs):
    fh = real_open(path, mode, *args, **kwargs)
    return Spy(fh) if path == sys.argv[2] else fh


ns = {}
exec(compile(open(sys.argv[1], encoding="utf-8").read(), "object-backup", "exec"), ns)
ns["open"] = spy_open
ns["MULTIPART_PART_SIZE"] = 5 * 1024 ** 2
bucket = ns["Bucket"]("DST")
sent = []


def request(method, key=None, query=None, payload=None, out=None, upload=None, extra=(), phase="request"):
    if phase == "dst-mp-part":
        with real_open(upload, "rb") as fh:
            sent.append(fh.read())
    return 200, {"etag": '"e%d"' % len(sent)}, bucket.empty


bucket.request = request
bucket._mp_create = lambda key, extra, phase: "UP1"
bucket._mp_complete = lambda key, upload_id, parts, phase: None
bucket._mp_abort = lambda key, upload_id: None
bucket._put_multipart("blobs/o/big", sys.argv[2], 12582912, [])
with real_open(sys.argv[2], "rb") as fh:
    source = fh.read()
if [len(part) for part in sent] != [5 * 1024 ** 2, 5 * 1024 ** 2, 2 * 1024 ** 2]:
    raise SystemExit(f"the parts are {[len(part) for part in sent]} bytes")
if b"".join(sent) != source:
    raise SystemExit("the parts do not add up to the object")
if not reads or max(reads) > 1024 ** 2:
    raise SystemExit(f"a read asked for {max(reads) if reads else 0} bytes")
PYEOF
teardown

setup "the spool free-space check counts the part as well as the object"
sed -n '/^import datetime$/,/^sys.exit(main())$/p' "$BIN/object-backup.sh" | sed '$d' >"$T/defs.py"
OB_TMP="$T" OB_DST_ENDPOINT=http://127.0.0.1:9 OB_DST_BUCKET=achilles-backup OB_DST_REGION=us-east-1 \
  OB_DST_KEY_ID=FAKEKEY OB_DST_SECRET=FAKESECRET python3 -I - "$T/defs.py" "$T" <<'PYEOF' >"$T/out" 2>&1 \
  || fail "the free-space check ignores the part: $(tail -n 3 "$T/out")"
import sys, types
MiB = 1024 ** 2
ns = {}
exec(compile(open(sys.argv[1], encoding="utf-8").read(), "object-backup", "exec"), ns)
ns["MULTIPART_THRESHOLD"] = 8 * MiB
ns["MULTIPART_PART_SIZE"] = 5 * MiB
size = 12 * MiB
free = {"bytes": size + 5 * MiB - 1}
ns["shutil"] = types.SimpleNamespace(disk_usage=lambda path: types.SimpleNamespace(free=free["bytes"]))


class Src:
    fetched = 0

    def get_to(self, key, path):
        self.fetched += 1
        with open(path, "wb") as fh:
            fh.truncate(size)
        return {}


class Dst:
    def copy_within(self, *args, **kwargs):
        raise SystemExit("a trash copy was made")

    def put_file(self, key, path, content_type, content_disposition):
        pass

    def head_size(self, key):
        return size


src = Src()
spool = sys.argv[2] + "/spool.bin"
try:
    ns["copy_one"](src, Dst(), "blobs/o/big", size, None, spool)
except ns["Fail"] as exc:
    if exc.phase != "spool":
        raise SystemExit(f"a short spool was reported as phase {exc.phase}")
else:
    raise SystemExit("a spool with no room for the part was accepted")
if src.fetched:
    raise SystemExit("the object was downloaded before the space check failed")
free["bytes"] = size + 5 * MiB
ns["copy_one"](src, Dst(), "blobs/o/big", size, None, spool)
if src.fetched != 1:
    raise SystemExit("a spool with room for the object and its part was refused")
PYEOF
teardown

setup "a local error in one part fails that object, aborts its upload, and the other objects still copy"
sed -n '/^import datetime$/,/^sys.exit(main())$/p' "$BIN/object-backup.sh" | sed '$d' >"$T/defs.py"
OB_TMP="$T" OB_DST_ENDPOINT=http://127.0.0.1:9 OB_DST_BUCKET=achilles-backup OB_DST_REGION=us-east-1 \
  OB_DST_KEY_ID=FAKEKEY OB_DST_SECRET=FAKESECRET python3 -I - "$T/defs.py" <<'PYEOF' >"$T/out" 2>&1 \
  || fail "a local error stops the run: $(tail -n 3 "$T/out")"
import os, sys
MiB = 1024 ** 2
ns = {}
exec(compile(open(sys.argv[1], encoding="utf-8").read(), "object-backup", "exec"), ns)
ns["MULTIPART_THRESHOLD"] = 8 * MiB
ns["MULTIPART_PART_SIZE"] = 5 * MiB
sizes = {"blobs/o/big": 12 * MiB, "blobs/o/small": 4}
stored, calls, aborts = {}, [], []


class Src:
    def list_prefix(self, prefix):
        return {k: v for k, v in sizes.items() if k.startswith(prefix)}

    def get_to(self, key, path):
        with open(path, "wb") as fh:
            fh.truncate(sizes[key])
        return {"content-type": "image/png"}


dst = ns["Bucket"]("DST")


def request(method, key=None, query=None, payload=None, out=None, upload=None, extra=(), phase="request"):
    calls.append(phase)
    if phase == "dst-mp-part" and calls.count("dst-mp-part") == 2:
        raise OSError("simulated local error")
    if method == "PUT" and not query:
        stored[key] = os.path.getsize(upload)
    return 200, {"etag": '"e%d"' % len(calls)}, dst.empty


dst.request = request
dst._mp_create = lambda key, extra, phase: "UP1"
dst._mp_abort = lambda key, upload_id: aborts.append(upload_id)
dst.head_size = lambda key: stored.get(key)
dst.list_prefix = lambda prefix: {}
counts = ns["run_copy"](Src(), dst)
if counts["failed"] != 1 or counts["copied"] != 1:
    raise SystemExit(f"the counts are {counts}")
if aborts != ["UP1"]:
    raise SystemExit(f"the upload was not aborted: {aborts}")
if stored != {"blobs/o/small": 4}:
    raise SystemExit(f"the copy holds {sorted(stored)}")
PYEOF
teardown

setup "a local error in one UploadPartCopy fails that copy with a Fail, and aborts it"
sed -n '/^import datetime$/,/^sys.exit(main())$/p' "$BIN/object-backup.sh" | sed '$d' >"$T/defs.py"
OB_TMP="$T" OB_DST_ENDPOINT=http://127.0.0.1:9 OB_DST_BUCKET=achilles-backup OB_DST_REGION=us-east-1 \
  OB_DST_KEY_ID=FAKEKEY OB_DST_SECRET=FAKESECRET python3 -I - "$T/defs.py" "$T" <<'PYEOF' >"$T/out" 2>&1 \
  || fail "a local error in a copy part escapes: $(tail -n 3 "$T/out")"
import os, sys
MiB = 1024 ** 2
ns = {}
exec(compile(open(sys.argv[1], encoding="utf-8").read(), "object-backup", "exec"), ns)
ns["MULTIPART_PART_SIZE"] = 5 * MiB
bucket = ns["Bucket"]("DST")
calls, aborts = [], []


def request(method, key=None, query=None, payload=None, out=None, upload=None, extra=(), phase="request"):
    if method == "HEAD":
        return 200, {"content-type": "image/png"}, bucket.empty
    calls.append(phase)
    if phase == "copy-part" and calls.count("copy-part") == 2:
        raise OSError("simulated local error")
    path = os.path.join(sys.argv[2], "copy-response.bin")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write('<CopyPartResult><ETag>"e%d"</ETag></CopyPartResult>' % len(calls))
    return 200, {}, path


bucket.request = request
bucket._mp_create = lambda key, extra, phase: "UP2"
bucket._mp_abort = lambda key, upload_id: aborts.append(upload_id)
try:
    bucket._copy_multipart("blobs/o/b", "trash/x/blobs/o/b", 12 * MiB)
except ns["Fail"] as exc:
    if exc.phase != "copy-part":
        raise SystemExit(f"the local error was reported as phase {exc.phase}")
else:
    raise SystemExit("the failed copy part did not raise")
if aborts != ["UP2"]:
    raise SystemExit(f"the copy was not aborted: {aborts}")
PYEOF
teardown

setup "the default limits: 5 GiB is the single-request cap and every part size keeps 10,000 parts up to 5 TiB"
sed -n '/^import datetime$/,/^sys.exit(main())$/p' "$BIN/object-backup.sh" | sed '$d' >"$T/defs.py"
OB_TMP="$T" OB_DST_ENDPOINT=http://127.0.0.1:9 OB_DST_BUCKET=achilles-backup OB_DST_REGION=us-east-1 \
  OB_DST_KEY_ID=FAKEKEY OB_DST_SECRET=FAKESECRET python3 -I - "$T/defs.py" "$T/sparse.bin" <<'PYEOF' >"$T/out" 2>&1 \
  || fail "the default limits are wrong: $(tail -n 3 "$T/out")"
import sys
ns = {}
exec(compile(open(sys.argv[1], encoding="utf-8").read(), "object-backup", "exec"), ns)
GiB, TiB = 1024 ** 3, 1024 ** 4
if ns["MULTIPART_THRESHOLD"] != 5 * GiB:
    raise SystemExit(f"the default threshold is {ns['MULTIPART_THRESHOLD']} bytes, not 5 GiB")
for size in (5 * GiB + 1, 6 * GiB, 100 * GiB, TiB, 5 * TiB - 1, 5 * TiB):
    part = ns["part_size_for"](size)
    count = -(-size // part)
    if not (5 * 1024 ** 2 <= part <= 5 * GiB) or count > 10000:
        raise SystemExit(f"{count} parts of {part} bytes for an object of {size} bytes")
bucket = ns["Bucket"]("DST")
seen = []


def request(method, key=None, query=None, payload=None, out=None, upload=None, extra=(), phase="request"):
    seen.append(phase)
    return 200, {}, bucket.empty


bucket.request = request
bucket._copy_multipart = lambda src, dst, size: seen.append("multipart-copy")
bucket._put_multipart = lambda key, path, size, extra: seen.append("multipart-put")
ns["sha256_file"] = lambda path: "0" * 64
for size, want in ((5 * GiB, ["copy"]), (5 * GiB + 1, ["multipart-copy"])):
    seen.clear()
    bucket.copy_within("blobs/o/a", "trash/x", size)
    if seen != want:
        raise SystemExit(f"a copy of {size} bytes took {seen}")
for size, want in ((5 * GiB, ["dst-put"]), (5 * GiB + 1, ["multipart-put"])):
    with open(sys.argv[2], "wb") as fh:
        fh.truncate(size)
    seen.clear()
    bucket.put_file("blobs/o/a", sys.argv[2], "image/png", "")
    if seen != want:
        raise SystemExit(f"an upload of {size} bytes took {seen}")
PYEOF
teardown

setup "the part size defaults to 64 MiB, and the overrides are clamped to the 5 GiB threshold and S3's part sizes"
sed -n '/^import datetime$/,/^sys.exit(main())$/p' "$BIN/object-backup.sh" | sed '$d' >"$T/defs.py"
OB_TMP="$T" OB_DST_ENDPOINT=http://127.0.0.1:9 OB_DST_BUCKET=achilles-backup OB_DST_REGION=us-east-1 \
  OB_DST_KEY_ID=FAKEKEY OB_DST_SECRET=FAKESECRET python3 -I - "$T/defs.py" <<'PYEOF' >"$T/out" 2>&1 \
  || fail "the part size limits are wrong: $(tail -n 3 "$T/out")"
import os, sys
GiB, MiB = 1024 ** 3, 1024 ** 2


def load(**env):
    # Each load reads the overrides from the environment, as the copy script does at start.
    for name in ("OB_MULTIPART_THRESHOLD", "OB_MULTIPART_PART_SIZE"):
        os.environ.pop(name, None)
    for name, value in env.items():
        os.environ[name] = value
    ns = {}
    exec(compile(open(sys.argv[1], encoding="utf-8").read(), "object-backup", "exec"), ns)
    return ns


ns = load()
for size in (1 * GiB, 50 * GiB):
    if ns["part_size_for"](size) != 64 * MiB:
        raise SystemExit(f"the default part for {size} bytes is {ns['part_size_for'](size)} bytes, not 64 MiB")
parts = -(-50 * GiB // ns["part_size_for"](50 * GiB))
if parts != 800:
    raise SystemExit(f"a 50 GiB object takes {parts} parts, not 800")
ns = load(OB_MULTIPART_THRESHOLD=str(6 * GiB), OB_MULTIPART_PART_SIZE="4")
if ns["MULTIPART_THRESHOLD"] != 5 * GiB:
    raise SystemExit(f"a 6 GiB threshold became {ns['MULTIPART_THRESHOLD']} bytes, not 5 GiB")
if ns["part_size_for"](10 * GiB) != 5 * MiB:
    raise SystemExit(f"a 4-byte part size became {ns['part_size_for'](10 * GiB)} bytes, not 5 MiB")
ns = load(OB_MULTIPART_PART_SIZE=str(6 * GiB))
if ns["part_size_for"](10 * GiB) != 5 * GiB:
    raise SystemExit(f"a 6 GiB part size became {ns['part_size_for'](10 * GiB)} bytes, not 5 GiB")
ns = load(OB_MULTIPART_PART_SIZE=str(10 * MiB + 1))
if ns["part_size_for"](10 * GiB) != 11 * MiB:
    raise SystemExit(f"a 10 MiB + 1 byte part size became {ns['part_size_for'](10 * GiB)} bytes, not 11 MiB")
PYEOF
teardown

setup "an empty source never empties the copy"
obj src egress/o/r.mp4 "MOVIE" video/mp4
obj dst blobs/o/gone "GONE" image/webp
start_stubs
s3_env
run_obj; expect_nonzero
[ -n "$(side_size dst blobs/o/gone)" ] || fail "an empty blobs/ listing removed the copy's blobs"
teardown

setup "the copy never prints a secret and passes credentials on stdin, not argv"
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
run_obj; expect_rc 0
[ -f "$T/curl-argv" ] || fail "curl was not used"
secret_nowhere "$SRC_SECRET"
secret_nowhere "$DST_SECRET"
teardown

setup "a local-mode source is read through Caddy's CA on the staging host"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/key.pem" -out "$T/caddy-root.crt" -days 2 \
  -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" >/dev/null 2>&1 || fail "openssl could not make a test CA"
obj src blobs/o/a "AAAA" image/webp
TLS_SRC=1
start_stubs
LOCAL=1; s3_env; unset LOCAL
run_obj; expect_rc 0
[ "$(side_size dst blobs/o/a)" = 4 ] || fail "local-mode source not copied"
grep -q -- '--cacert' "$T/curl-argv" || fail "local-mode source is not trusted through the Caddy CA"
teardown

# --- backup.sh wiring ------------------------------------------------------------------------

setup "backup.sh runs the copy after the dump and records an ok object backup"
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
run_bk; expect_rc 0
grep -q '^result=ok$' "$T/home/state/last-object-backup" 2>/dev/null || fail "last-object-backup is not ok"
[ "$(side_size dst blobs/o/a)" = 4 ] || fail "backup.sh did not copy the object"
teardown

setup "a failed copy fails the backup after the PostgreSQL backup is written"
obj src blobs/o/a "AAAA" image/webp
fail_on src LIST '*'
start_stubs
s3_env
run_bk; expect_nonzero
grep -q '^result=ok$' "$T/home/state/last-backup" 2>/dev/null || fail "the PostgreSQL backup did not record ok"
grep -q '^result=fail$' "$T/home/state/last-object-backup" 2>/dev/null || fail "last-object-backup does not record fail"
[ -n "$(ls "$T/backups"/achilles-*.dump 2>/dev/null)" ] || fail "the dump was not kept"
teardown

# --- restore check ---------------------------------------------------------------------------

setup "every object named in a dump from the last 14 days exists in the copy, live or in trash"
printf 'FAKEDUMP-RECENT\n' >"$T/recent.dump"
printf 'FAKEDUMP-OLD\n' >"$T/old.dump"
mkdir -p "$T/backups"
cp "$T/recent.dump" "$T/backups/achilles-20261215T023000Z.dump"
cp "$T/old.dump" "$T/backups/achilles-20261201T023000Z.dump"
touch -d '20 days ago' "$T/backups/achilles-20261201T023000Z.dump"
obj dst blobs/o/a "AAAA" image/webp
obj dst egress/o/r.mp4 "MOVIE" video/mp4
obj dst "trash/$(date -u -d '3 days ago' +%F)/blobs/o/b" "BBBBBBBB" image/png
start_stubs
s3_env
run_obj --verify; expect_rc 0
out_has "keys=3"
out_has "missing=0"
teardown

setup "a referenced object missing from the copy fails the restore check"
mkdir -p "$T/backups"
printf 'FAKEDUMP-RECENT\n' >"$T/backups/achilles-20261215T023000Z.dump"
obj dst blobs/o/a "AAAA" image/webp
obj dst blobs/o/b "BBBBBBBB" image/png
start_stubs
s3_env
run_obj --verify; expect_nonzero
out_has "missing=1"
teardown

setup "the restore check refuses to run without the copy configured"
run_obj --verify; expect_nonzero
out_has ACHILLES_BACKUP_S3_ENDPOINT
teardown

# --- lock, time cap, empty prefix, credentials -----------------------------------------------

setup "the object copy runs with the staging lock released, so a deploy is not held up by it"
obj src blobs/o/a "AAAA" image/webp
SRC_DELAY=4
start_stubs
s3_env
PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/backup.sh" >"$T/out" 2>&1 &
bk_pid=$!
for _ in $(seq 1 150); do grep -q '^GET blobs/o/a$' "$T/src.log" 2>/dev/null && break; sleep 0.1; done
flock -n "$T/lock" true || fail "the staging lock is still held while the object copy runs"
wait "$bk_pid"; echo $? >"$T/rc"
expect_rc 0
[ "$(side_size dst blobs/o/a)" = 4 ] || fail "the object copy did not finish after the lock check"
teardown

setup "a copy that runs past ACHILLES_BACKUP_OBJECT_TIMEOUT is stopped, and the PostgreSQL backup stays ok"
obj src blobs/o/a "AAAA" image/webp
SRC_DELAY=30
start_stubs
s3_env
echo 'ACHILLES_BACKUP_OBJECT_TIMEOUT=2s' >>"$T/etc/staging.env"
run_bk; expect_nonzero
out_has "time cap"
grep -q '^result=fail$' "$T/home/state/last-object-backup" 2>/dev/null || fail "last-object-backup does not record fail after the cap"
grep -q '^result=ok$' "$T/home/state/last-backup" 2>/dev/null || fail "the PostgreSQL backup did not record ok"
[ -n "$(ls "$T/backups"/achilles-*.dump 2>/dev/null)" ] || fail "the dump was not kept"
teardown

setup "an ACHILLES_BACKUP_OBJECT_TIMEOUT that is not a duration stops the copy before it starts"
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
echo 'ACHILLES_BACKUP_OBJECT_TIMEOUT=soon' >>"$T/etc/staging.env"
run_bk; expect_nonzero
out_has "ACHILLES_BACKUP_OBJECT_TIMEOUT must be"
[ -z "$(side_size dst blobs/o/a)" ] || fail "the copy ran with an invalid time cap"
teardown

setup "a second object copy exits at once while another one holds the object lock"
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
flock "$T/object-lock" sleep 3 &
holder=$!
for _ in $(seq 1 50); do flock -n "$T/object-lock" true 2>/dev/null || break; sleep 0.1; done
run_obj; expect_nonzero
out_has "another object backup is running"
[ ! -e "$T/curl-argv" ] || fail "a second copy started while the first held the lock"
wait "$holder"
teardown

setup "an empty egress/ fails the run and keeps the copy's recordings when no escape hatch is given"
obj src blobs/o/a "AAAA" image/webp
obj dst egress/o/r.mp4 "MOVIE" video/mp4
start_stubs
s3_env
run_obj; expect_nonzero
[ -n "$(side_size dst egress/o/r.mp4)" ] || fail "an empty egress/ listing removed the copy's recordings"
out_has "failed=1"
teardown

setup "--allow-empty-prefix egress moves the copy's recordings to trash, once, and the next run is clean"
obj src blobs/o/a "AAAA" image/webp
obj dst egress/o/r.mp4 "MOVIE" video/mp4
start_stubs
s3_env
run_obj --allow-empty-prefix egress; expect_rc 0
[ -z "$(side_size dst egress/o/r.mp4)" ] || fail "the recording is still in the live copy"
[ "$(side_size dst "trash/$today/egress/o/r.mp4")" = 5 ] || fail "the recording was not moved to today's trash folder"
out_has "trashed=1"
: >"$T/dst.log"
run_obj; expect_rc 0
[ "$(log_count '^(PUT|COPY|DELETE) ' dst)" = 0 ] || fail "the run after the escape hatch changed the copy"
teardown

setup "--allow-empty-prefix blobs does not let an empty egress/ move recordings"
obj src blobs/o/a "AAAA" image/webp
obj dst egress/o/r.mp4 "MOVIE" video/mp4
start_stubs
s3_env
run_obj --allow-empty-prefix blobs; expect_nonzero
[ -n "$(side_size dst egress/o/r.mp4)" ] || fail "--allow-empty-prefix blobs moved an egress object"
teardown

setup "an unknown, missing or misplaced --allow-empty-prefix is refused before anything runs"
run_obj --allow-empty-prefix uploads; expect_rc 2
run_obj --allow-empty-prefix; expect_rc 2
run_obj --verify --allow-empty-prefix egress; expect_rc 2
[ ! -e "$T/curl-argv" ] || fail "curl ran after a refused argument"
teardown

setup "a quoted empty destination is unset: with every key quoted empty the copy is switched off"
cat >"$T/etc/staging.env" <<'ENV'
ACHILLES_BACKUP_S3_ENDPOINT=""
ACHILLES_BACKUP_S3_BUCKET=''
ACHILLES_BACKUP_S3_REGION=""
ACHILLES_BACKUP_S3_ACCESS_KEY_ID=""
ACHILLES_BACKUP_S3_SECRET_ACCESS_KEY=""
ENV
run_bk; expect_rc 0
[ ! -e "$T/curl-argv" ] || fail "the copy ran with every destination key quoted empty"
teardown

setup "a quoted empty bucket among set keys fails the copy and names the bucket"
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
sed -i 's/^ACHILLES_BACKUP_S3_BUCKET=.*/ACHILLES_BACKUP_S3_BUCKET=""/' "$T/etc/staging.env"
run_obj; expect_nonzero
out_has ACHILLES_BACKUP_S3_BUCKET
teardown

setup "env_get reads a value and treats a quoted empty value as empty"
cat >"$T/etc/staging.env" <<'ENV'
QUOTED_DOUBLE=""
QUOTED_SINGLE=''
PLAIN=abc
ENV
got="$(bash -c '. "$1"; printf "[%s][%s][%s][%s]" "$(env_get QUOTED_DOUBLE)" "$(env_get QUOTED_SINGLE)" "$(env_get PLAIN)" "$(env_get MISSING)"' _ "$BIN/lib.sh")"
[ "$got" = "[][][abc][]" ] || fail "env_get returned $got, want [][][abc][]"
teardown

setup "bash -x keeps the copy's credentials out of the trace, and restores the trace afterwards"
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
run_obj_x; expect_rc 0
grep -q '^+' "$T/out" || fail "bash -x printed no trace"
grep -qxF '+ set -e' "$T/out" || fail "xtrace was not restored after the python call"
secret_nowhere "$SRC_SECRET"
secret_nowhere "$DST_SECRET"
teardown

setup "bash -x keeps the backup's credentials out of the trace"
obj src blobs/o/a "AAAA" image/webp
start_stubs
s3_env
run_bk_x; expect_rc 0
grep -q '^+' "$T/out" || fail "bash -x printed no trace"
secret_nowhere "$SRC_SECRET"
secret_nowhere "$DST_SECRET"
teardown

echo "backup_s3_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
