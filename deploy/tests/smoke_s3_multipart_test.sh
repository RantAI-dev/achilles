#!/usr/bin/env bash
# Tests of deploy/staging/bin/smoke-s3-multipart.sh against a local stub S3 that checks every
# signature (headers from curl, query strings of presigned URLs), in both S3 modes. A fake docker
# stands in for Caddy's CA. No real network.
#
#   deploy/tests/smoke_s3_multipart_test.sh        exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
PROBE="$REPO_ROOT/deploy/staging/bin/smoke-s3-multipart.sh"
REAL_CURL="$(command -v curl)"
KEY_ID="FAKEMPKEY-91ac33"
SECRET="FAKEMPSECRET-7d0e5b9a4c21"
BUCKET="fake-mp-bucket-5512"
ACCOUNT="fakeacct0123456789"

failures=0; passed=0; case_name=""; case_ok=1; STUB_PID=""; PROBE_PID=""
# Seconds one probe run may take before the test ends it: a hung probe must fail by its case's name.
PROBE_LIMIT=60
# The cases count on the probe's own waits, and set others per run.
unset SMOKE_LIST_WAITS
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

CERTS="$(mktemp -d)"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=127.0.0.1 \
  -addext "subjectAltName=IP:127.0.0.1" \
  -keyout "$CERTS/key.pem" -out "$CERTS/cert.pem" >/dev/null 2>&1 || { echo "openssl failed"; exit 1; }
trap 'rm -rf "$CERTS"' EXIT

write_stub() {
  cat >"$T/stub.py" <<'PYEOF'
import hashlib, hmac, json, os, re, ssl, sys, threading, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

work, mode, cert, key_file, key_id, secret, bucket = sys.argv[1:]
lock = threading.Lock()
uploads, objects, seen = {}, {}, {}
# The other ids a listing gave for an upload, and the key of every aborted upload.
aliases, aborted = {}, {}
# The ids of other people's uploads. SeaweedFS may abort by id alone, so one must never come back.
THEIRS = ("theirs", "their+s/=")
counter = [0]


def rules():
    try:
        with open(os.path.join(work, "rules"), encoding="utf-8") as fh:
            return [line.split() for line in fh if line.strip()]
    except FileNotFoundError:
        return []


def save():
    with open(os.path.join(work, "state.tmp"), "w", encoding="utf-8") as fh:
        json.dump({"uploads": [u["key"] for u in uploads.values()], "objects": sorted(objects)}, fh)
    os.replace(os.path.join(work, "state.tmp"), os.path.join(work, "state.json"))


def mac(k, message):
    return hmac.new(k, message.encode(), hashlib.sha256).digest()


def sign(date, region, amz_date, canonical):
    k = ("AWS4" + secret).encode()
    for part in (date, region, "s3", "aws4_request"):
        k = mac(k, part)
    scope = f"{date}/{region}/s3/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope,
                         hashlib.sha256(canonical.encode()).hexdigest()])
    return mac(k, to_sign).hex()


def signature_ok(method, path, raw_query, headers):
    pairs = [p for p in raw_query.split("&") if p]
    query = dict(urllib.parse.parse_qsl(raw_query, keep_blank_values=True))
    if "X-Amz-Signature" in query:
        credential = query.get("X-Amz-Credential", "").split("/")
        signed = query.get("X-Amz-SignedHeaders", "").split(";")
        amz_date, given = query.get("X-Amz-Date", ""), query["X-Amz-Signature"]
        pairs = [p for p in pairs if not p.startswith("X-Amz-Signature=")]
        payload = "UNSIGNED-PAYLOAD"
    else:
        auth = headers.get("authorization", "")
        fields = dict(part.strip().split("=", 1) for part in auth.partition(" ")[2].split(",") if "=" in part)
        credential = fields.get("Credential", "").split("/")
        signed = fields.get("SignedHeaders", "").split(";")
        amz_date, given = headers.get("x-amz-date", ""), fields.get("Signature", "")
        payload = headers.get("x-amz-content-sha256") or "UNSIGNED-PAYLOAD"
    if len(credential) != 5 or credential[0] != key_id:
        return False
    canon = "".join(f"{h}:{' '.join(headers.get(h, '').split())}\n" for h in signed)
    canonical = "\n".join([method, path, "&".join(sorted(pairs)), canon, ";".join(signed), payload])
    return hmac.compare_digest(sign(credential[1], credential[2], amz_date, canonical), given)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body=b"", headers=None):
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # The body of a refusal names what the probe must never print.
    def refuse(self, status, code):
        host = self.headers.get("Host", "")
        self.reply(status, (f"<Error><Code>{code}</Code><Message>{key_id} {secret}</Message>"
                            f"<Resource>http://{host}/{bucket}</Resource>"
                            f"<BucketName>{bucket}</BucketName></Error>").encode())

    def xml(self, root, inner):
        self.reply(200, f'<?xml version="1.0"?>\n<{root}>{inner}</{root}>'.encode())

    def handle_request(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        parts = urllib.parse.urlsplit(self.path)
        headers = {k.lower(): v for k, v in self.headers.items()}
        query = dict(urllib.parse.parse_qsl(parts.query, keep_blank_values=True))
        segments = parts.path.split("/", 2)
        key = urllib.parse.unquote(segments[2]) if len(segments) > 2 else ""
        name = key.rsplit("/", 1)[-1] or "-"
        command, upload = self.command, query.get("uploadId")
        if command == "GET" and not key:
            op = "LIST"
        elif command == "POST":
            op = "CREATE" if "uploads" in query else "COMPLETE"
        elif command == "PUT":
            op = "PART"
        elif command == "DELETE":
            op = "ABORT" if upload else "DELETE"
        elif upload:
            op = "PARTS"
        else:
            op = "OVERRIDE" if "response-content-type" in query else "GET"
        with lock:
            seen[(op, name)] = nth = seen.get((op, name), 0) + 1
            fault = next((r for r in rules() if r[0] == op and r[1] in ("*", name)
                          and r[2] in ("0", str(nth))), None)
            with open(os.path.join(work, "ops"), "a", encoding="utf-8") as fh:
                how = "" if op != "LIST" else " query" if "X-Amz-Signature" in query else " header"
                fh.write(f"{op} {name}{' theirs' if upload in THEIRS else ''}{how}\n")
        etag, self.twist = None, []
        if fault and fault[3] in ("foreign", "hide", "ghost", "paged", "loop", "endless",
                                  "garbled", "bogus", "empty", "untimed", "cut",
                                  "id-marker", "more", "noid"):
            self.twist, fault = fault[3:], None
        if fault and fault[3] == "etag":
            etag, fault = fault[4], None
        if fault and fault[3] == "stall":
            open(os.path.join(work, "stalled"), "w").close()
            time.sleep(float(fault[4]))
            fault = None
        if not signature_ok(command, parts.path, parts.query, headers) and not (
                fault and fault[3] == "accept"):
            return self.refuse(403, "SignatureDoesNotMatch")
        if fault and fault[3] != "accept":
            return self.refuse(int(fault[3]), fault[4])
        if len(segments) < 2 or urllib.parse.unquote(segments[1]) != bucket:
            return self.refuse(404, "NoSuchBucket")
        with lock:
            self.serve(op, key, upload, query, headers, body, etag)
            save()

    def listing(self, query):
        prefix, twist = query.get("prefix", ""), self.twist[0] if self.twist else ""
        if twist == "garbled":
            return self.reply(200, b"<html>no listing</html>")
        entries = [(u["key"], i) for i, u in uploads.items() if u["key"].startswith(prefix)]
        if twist == "hide":
            entries = [(k, i) for k, i in entries if not k.endswith("/" + self.twist[1])]
        if twist == "ghost":
            entries += [(k, i) for i, k in aborted.items() if k.endswith("/" + self.twist[1])]
        # As R2 does, external mode writes another id for the same upload in every answer, and
        # takes each of them.
        for n, (k, i) in enumerate(entries):
            if twist == "bogus":
                entries[n] = (k, "up+0/=")
            elif mode == "external":
                counter[0] += 1
                aliases[f"up+{counter[0]}/="] = aliases.get(i, i)
                entries[n] = (k, f"up+{counter[0]}/=")
        more, marker = False, ""
        if twist == "foreign":
            entries += [(k, THEIRS[0]) for k in ("people/report.pdf", prefix + "other.bin", "")]
        if twist == "cut":
            more = True
        if twist == "more":
            more, marker = True, (f"<NextKeyMarker>{prefix}x</NextKeyMarker>"
                                  "<NextUploadIdMarker>m1</NextUploadIdMarker>")
        if twist == "noid":
            # The upload <name>, unfinished or aborted, listed with an empty id or with none.
            suffix, blank = "/" + self.twist[1], "" if self.twist[2] == "empty" else None
            keys = [k for k, _ in entries if k.endswith(suffix)] or [
                k for k in aborted.values() if k.endswith(suffix)]
            entries = [e for e in entries if not e[0].endswith(suffix)] + [(k, blank) for k in keys]
        if twist == "id-marker":
            # As SeaweedFS may: a page names no key marker, and answers nothing when sent one.
            entries = [(prefix + "0other.bin", THEIRS[1])] + entries
            if "key-marker" in query:
                entries = []
            elif "upload-id-marker" in query:
                entries = entries[1:]
            else:
                more, entries = True, entries[:1]
                marker = f"<NextUploadIdMarker>{THEIRS[1]}</NextUploadIdMarker>"
        if twist == "paged":
            # One upload a page, with another one's ahead of the probe's own.
            entries = sorted(entries + [(prefix + "0other.bin", THEIRS[1])])
            entries = [e for e in entries if e[0] > query.get("key-marker", "")]
            more, entries = len(entries) > 1, entries[:1]
            if more:
                marker = (f"<NextKeyMarker>{entries[0][0]}</NextKeyMarker>"
                          f"<NextUploadIdMarker>{entries[0][1]}</NextUploadIdMarker>")
        if twist in ("loop", "endless"):
            counter[0] += 1
            more = True
            marker = (f"<NextKeyMarker>{prefix}x</NextKeyMarker>"
                      f"<NextUploadIdMarker>m+/={counter[0] if twist == 'endless' else ''}</NextUploadIdMarker>")
        return self.xml("ListMultipartUploadsResult",
                        f"<IsTruncated>{'true' if more else 'false'}</IsTruncated>{marker}" + "".join(
                            "<Upload>" + (f"<Key>{k}</Key>" if k else "") + ("" if i is None else f"<UploadId>{i}</UploadId>") + "</Upload>"
                            for k, i in entries))

    def serve(self, op, key, upload, query, headers, body, odd_etag):
        upload = aliases.get(upload, upload)
        pending = uploads.get(upload)
        if pending is not None and pending["key"] != key:
            pending = None
        if op == "CREATE":
            counter[0] += 1
            upload = f"up+{counter[0]}/="
            uploads[upload] = {"key": key, "parts": {}}
            return self.xml("InitiateMultipartUploadResult", f"<Key>{key}</Key><UploadId>{upload}</UploadId>")
        if op == "LIST":
            return self.listing(query)
        if upload and pending is None:
            return self.refuse(404, "NoSuchUpload")
        if op == "PART":
            etag = odd_etag or f'"{hashlib.md5(body).hexdigest()}"'
            pending["parts"][int(query["partNumber"])] = (etag, body)
            return self.reply(200, headers={"ETag": etag})
        if op == "PARTS":
            # SeaweedFS writes the quotes as &#34;.
            quote = "&#34;" if mode == "local" else "&quot;"
            when = "" if "untimed" in self.twist else "<LastModified>2026-11-11T08:30:00.000Z</LastModified>"
            return self.xml("ListPartsResult", "<IsTruncated>false</IsTruncated>" + "".join(
                f"<Part><ETag>{(odd_etag or e).replace(chr(34), quote)}</ETag>"
                f"<PartNumber>{n}</PartNumber><Size>{len(b)}</Size>{when}</Part>"
                for n, (e, b) in sorted(pending["parts"].items()) if "empty" not in self.twist))
        if op == "COMPLETE":
            named = re.findall(rb"<PartNumber>(\d+)</PartNumber><ETag>([^<]+)</ETag>", body)
            if not named or any(pending["parts"].get(int(n), ("",))[0] != e.decode() for n, e in named):
                return self.refuse(400, "InvalidPart")
            objects[key] = b"".join(pending["parts"][int(n)][1] for n, _ in named)
            del uploads[upload]
            return self.xml("CompleteMultipartUploadResult", f"<Key>{key}</Key>")
        if op == "ABORT":
            aborted[upload] = pending["key"]
            del uploads[upload]
            return self.reply(204)
        if op == "DELETE":
            objects.pop(key, None)
            return self.reply(204)
        if key not in objects:
            return self.refuse(404, "NoSuchKey")
        data, extra = objects[key], {}
        for field, header in (("response-content-type", "Content-Type"),
                              ("response-content-disposition", "Content-Disposition")):
            if field in query:
                extra[header] = query[field]
        match = re.fullmatch(r"bytes=(\d+)-(\d+)", headers.get("range", ""))
        if match:
            return self.reply(206, data[int(match[1]):int(match[2]) + 1], extra)
        self.reply(200, data, extra)

    do_GET = do_PUT = do_POST = do_DELETE = handle_request


save()
server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server.daemon_threads = True
if mode == "local":
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key_file)
    server.socket = context.wrap_socket(server.socket, server_side=True)
with open(os.path.join(work, "port.tmp"), "w", encoding="utf-8") as fh:
    fh.write(str(server.server_address[1]))
os.replace(os.path.join(work, "port.tmp"), os.path.join(work, "port"))
server.serve_forever()
PYEOF
}

# setup <case> <local|external>: a stub, a staging.env that points at it, and argv-logging wrappers.
setup() {
  case_name="$1"; case_ok=1; MODE="$2"
  T="$(mktemp -d)"
  export ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  mkdir -p "$T/fakebin" "$T/etc" "$T/home/state" "$T/tmp"
  printf 'ACHILLES_IMAGE_TAG=sha-%040d\n' 0 >"$T/home/state/release.env"
  : >"$T/rules"; : >"$T/ops"
  write_stub
  python3 -I "$T/stub.py" "$T" "$MODE" "$CERTS/cert.pem" "$CERTS/key.pem" "$KEY_ID" "$SECRET" "$BUCKET" &
  STUB_PID=$!
  for _ in $(seq 1 100); do [ -f "$T/port" ] && break; sleep 0.1; done
  [ -f "$T/port" ] || fail "the stub did not start within 10 s"
  PORT="$(cat "$T/port")"
  {
    printf 'ACHILLES_S3_ACCESS_KEY_ID=%s\nACHILLES_S3_SECRET_ACCESS_KEY=%s\n' "$KEY_ID" "$SECRET"
    printf 'ACHILLES_S3_BUCKET=%s\n' "$BUCKET"
    if [ "$MODE" = local ]; then
      printf 'ACHILLES_STAGING_HOST=127.0.0.1\nACHILLES_S3_PORT=%s\n' "$PORT"
    else
      printf 'ACHILLES_S3_ENDPOINT=http://%s.localhost:%s\nACHILLES_S3_REGION=auto\n' "$ACCOUNT" "$PORT"
    fi
  } >"$T/etc/staging.env"
  cat >"$T/fakebin/docker" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$T/argv"
case "\$*" in
  *" ps -q caddy") echo caddy-cid ;;
  cp\ *) cp "$CERTS/cert.pem" "\${*: -1}" ;;
  *) exit 1 ;;
esac
EOF
  cat >"$T/fakebin/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$T/argv"
exec "$REAL_CURL" "\$@"
EOF
  chmod +x "$T/fakebin/docker" "$T/fakebin/curl"
}

end_stub() {
  kill "$STUB_PID" 2>/dev/null
  for _ in $(seq 1 100); do kill -0 "$STUB_PID" 2>/dev/null || break; sleep 0.1; done
  kill -KILL "$STUB_PID" 2>/dev/null && fail "the stub did not end within 10 s"
  wait "$STUB_PID" 2>/dev/null
}

teardown() {
  end_stub
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  rm -rf "$T"
}

# fault <op> <name|*> <nth, 0 for all> <action> [argument]; the first rule that fits a request counts.
#   any op: <status> <code> | accept | stall <seconds> | etag <value>
#   LIST: foreign | hide <name> | ghost <aborted name> | paged | id-marker | loop | endless | cut
#         | garbled | bogus | more | noid <name> <empty|none>
#   PARTS: untimed | empty
fault() { printf '%s\n' "$*" >>"$T/rules"; }

# Where a probe that did not end stands, for the CI log. Names, states and signal masks only: no
# argument of a process and no line but the probe's own, so no key, signature or URL.
where_it_stood() {
  local dir stat state ppid pgrp arg script
  for dir in /proc/[0-9]*; do
    { read -r stat <"$dir/stat"; } 2>/dev/null || continue
    read -r state ppid pgrp _ <<<"${stat##*) }"
    [ "$pgrp" = "$PROBE_PID" ] || continue
    script=""
    while IFS= read -r -d '' arg; do
      [[ $arg == *.sh ]] && script=" ${arg##*/}"
    done 2>/dev/null <"$dir/cmdline"
    echo "  hung: pid ${dir#/proc/} parent $ppid state $state in $(cat "$dir/wchan" 2>/dev/null):" \
      "$(cat "$dir/comm" 2>/dev/null)$script"
    echo "  hung:   $(grep -E '^(Sig(Pnd|Blk|Ign|Cgt)|ShdPnd):' "$dir/status" 2>/dev/null | tr -d '\t' | tr '\n' ' ')"
  done
  echo "  hung: last line: $(grep '^multipart probe: ' "$T/out" | tail -n1)"
  echo "  hung: last stub operations: $(tail -n6 "$T/ops" | tr '\n' ';')"
}

# The probe in its own process group, so that the limit can end all of it. CI starts this test with
# SIGINT and SIGQUIT ignored, and bash cannot trap a signal it inherits as ignored.
start_probe() {
  set -m
  PATH="$T/fakebin:$PATH" TMPDIR="$T/tmp" env --default-signal=INT,QUIT,PIPE "${ENV_FLAGS[@]}" \
    bash "${BASH_FLAGS[@]}" "$PROBE" >"$T/out" 2>&1 </dev/null &
  PROBE_PID=$!
  set +m
}
end_probe() {
  local deadline=$((SECONDS + PROBE_LIMIT))
  while kill -0 "$PROBE_PID" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      fail "did not end within $PROBE_LIMIT s"
      where_it_stood
      kill -KILL -- "-$PROBE_PID" 2>/dev/null
      break
    fi
    sleep 0.1
  done
  wait "$PROBE_PID" 2>/dev/null
  echo $? >"$T/rc"
}
run_probe() { start_probe; end_probe; }
wait_for_stall() {
  for _ in $(seq 1 300); do [ -f "$T/stalled" ] && return 0; sleep 0.1; done
  fail "$1 within 30 s"
}
BASH_FLAGS=(); ENV_FLAGS=()
# Waits until the probe itself sits in a sleep of <seconds>.
wait_for_sleep() {
  local pid
  for _ in $(seq 1 300); do
    # shellcheck disable=SC2013 # a list of pids
    for pid in $(cat "/proc/$PROBE_PID/task/$PROBE_PID/children" 2>/dev/null); do
      [ "$(tr '\0' ' ' 2>/dev/null <"/proc/$pid/cmdline")" != "sleep $1 " ] || return 0
    done
    sleep 0.1
  done
  fail "no wait of $1 s within 30 s"
}

expect_rc() { [ "$(cat "$T/rc")" = "$1" ] || fail "exit $(cat "$T/rc"), want $1: $(tail -5 "$T/out")"; }
out_has() { grep -qF -- "$1" "$T/out" || fail "output lacks '$1': $(tail -5 "$T/out")"; }
out_lacks() { ! grep -qF -- "$1" "$T/out" || fail "output contains '$1'"; }
left_nothing() {
  local state
  state="$(cat "$T/state.json")"
  [ "$state" = '{"uploads": [], "objects": []}' ] || fail "left behind: $state"
  [ -z "$(ls -A "$T/tmp")" ] || fail "temporary files left"
}
# Neither output nor any argv holds a credential, the place of the storage or a signature.
nothing_leaks() {
  local secret
  for secret in "$KEY_ID" "$SECRET" "$BUCKET" "$ACCOUNT" "127.0.0.1" "localhost" "$PORT" \
    "X-Amz-Signature" "Signature=" "http://" "https://" "up+"; do
    grep -qF -- "$secret" "$T/out" && fail "output holds '$secret'"
  done
  for secret in "$KEY_ID" "$SECRET" "$BUCKET" "$ACCOUNT" "X-Amz-Signature" "://"; do
    grep -qF -- "$secret" "$T/argv" 2>/dev/null && fail "an argv holds '$secret'"
  done
}

other_uploads_untouched() {
  local others
  others="$(grep '^ABORT ' "$T/ops" | grep -vE ' (complete|aborted|burst)\.bin$')"
  [ -z "$others" ] || fail "another upload was aborted"
}

for mode in local external; do
  setup "success-$mode" "$mode"
  run_probe
  expect_rc 0
  id_line="listed upload id: the same"
  [ "$mode" = local ] || id_line="listed upload id: another one for the same upload"
  for line in "create ok" "upload two parts ok" "refuse a part with a wrong length ok: HTTP 403" \
    "list parts ok" "part ETag form: ok" "list uploads ok: after 0 s" "$id_line" "complete ok" \
    "get a range ok" "response overrides ok" "delete ok" "abort twice ok" \
    "listing after abort ok: aborted.bin gone after 0 s" "six parts at once ok: 0 of 6 answered 429" \
    "listing after abort ok: burst.bin gone after 0 s" "multipart probe ok ($mode)"; do
    out_has "$line"
  done
  [ "$(grep -c '^PART burst.bin$' "$T/ops")" = 6 ] || fail "six parts were not sent"
  left_nothing
  nothing_leaks
  teardown
done

setup "bash -x prints no secret" external
BASH_FLAGS=(-x)
run_probe
BASH_FLAGS=()
expect_rc 0
grep -qF -- "$SECRET" "$T/out" && fail "the trace holds the secret"
grep -qF -- "X-Amz-Signature" "$T/out" && fail "the trace holds a signature"
teardown

setup "some parts limited" external
fault PART burst.bin 2 429 TooManyRequests
fault PART burst.bin 5 429 TooManyRequests
run_probe
expect_rc 0
out_has "six parts at once ok: 2 of 6 answered 429"
left_nothing
nothing_leaks
teardown

# <step>|<fault>: a failure at each step names the step and leaves nothing behind.
while IFS='|' read -r step rule; do
  for mode in local external; do
    setup "fails at $step ($mode)" "$mode"
    # shellcheck disable=SC2086 # the rule is a list of words
    fault $rule
    SMOKE_LIST_WAITS="0 1" run_probe
    expect_rc 1
    out_has "FAILED at $step"
    out_lacks "multipart probe ok"
    out_lacks "clean-up FAILED"
    left_nothing
    nothing_leaks
    teardown
  done
done <<'CASES'
create|CREATE complete.bin 1 500 InternalError
upload two parts|PART complete.bin 2 500 InternalError
refuse a part with a wrong length|PART complete.bin 3 accept
list parts|PARTS complete.bin 1 500 InternalError
list parts|PARTS complete.bin 1 untimed
list uploads|LIST - 1 500 InternalError
complete|COMPLETE complete.bin 1 500 InternalError
complete|COMPLETE complete.bin 1 200 InternalError
get a range|GET complete.bin 1 500 InternalError
response overrides|OVERRIDE complete.bin 1 500 InternalError
delete|DELETE complete.bin 1 500 InternalError
abort twice|ABORT aborted.bin 1 500 InternalError
abort twice|ABORT aborted.bin 2 500 InternalError
six parts at once|PART burst.bin 4 500 InternalError
CASES

setup "an unquoted ETag with a part count is the accepted form" external
fault PART complete.bin 1 etag 0a1B2c3d-12345
run_probe
expect_rc 0
out_has "part ETag form: ok"
out_lacks "0a1B2c3d"
teardown

# <case>|<fault>|<what the line says>: the run goes on, then fails, and never shows the value.
while IFS='|' read -r title rule shape; do
  for mode in local external; do
    setup "$title ($mode)" "$mode"
    # shellcheck disable=SC2086 # the rule is a list of words
    fault $rule
    run_probe
    expect_rc 1
    out_has "part ETag form: DIFFERENT ("
    out_has "$shape"
    out_has "complete ok"
    out_has "six parts at once ok"
    out_has "FAILED at part ETag form"
    out_lacks "multipart probe ok"
    out_lacks "Zq9x"
    out_lacks "abc123"
    left_nothing
    nothing_leaks
    teardown
  done
done <<'CASES'
an ETag that is not hex|PART complete.bin 1 etag "Zq9x_Zq9x"|upload answer length 11, characters: quotes digits other-letters other;
a listed ETag that differs|PARTS complete.bin 1 etag "abc123"|part 1: upload answer length 34, characters: quotes digits a-f; listing length 8, characters: quotes digits a-f; the two differ)
a burst part with another form|PART burst.bin 3 etag "Zq9x"|upload answer length 6, characters: quotes digits other-letters)
CASES

setup "a refusal shows the status and the code only" external
fault CREATE complete.bin 1 403 AccessDenied
SMOKE_LIST_WAITS="0 1" run_probe
out_has "FAILED at create: HTTP 403 AccessDenied"
nothing_leaks
teardown

# A create whose answer is lost leaves an upload that only the clean-up's listing can name.
lose_the_create_answer() {
  cat >"$T/fakebin/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$T/argv"
case " \$* " in
  *" POST "*Content-Disposition*) "$REAL_CURL" "\$@" >/dev/null; exit 52 ;;
esac
exec "$REAL_CURL" "\$@"
EOF
}

setup "a create whose answer is lost is found by its prefix" external
lose_the_create_answer
run_probe
expect_rc 1
out_has "FAILED at create: HTTP 000"
left_nothing
nothing_leaks
# The clean-up's listing has 30 s a call; every other call keeps its 300 s.
lists="$(grep -E '/cleanup\.body .*-X GET' "$T/argv")"
if [ -z "$lists" ] || grep -qvF -- '--max-time 30 ' <<<"$lists"; then fail "the listing's limit is not 30 s"; fi
others="$(grep -F -- '--max-time' "$T/argv" | grep -vE '/cleanup\.body .*-X GET')"
! grep -qvF -- '--max-time 300 ' <<<"$others" || fail "another call's limit is not 300 s"
teardown

setup "a listing with other people's uploads" external
fault LIST - 0 foreign
run_probe
expect_rc 0
other_uploads_untouched
left_nothing
nothing_leaks
teardown

setup "the answers go before the clean-up calls" external
fault COMPLETE complete.bin 1 500 InternalError
fault ABORT complete.bin 1 stall 2
start_probe
wait_for_stall "the run never reached the clean-up"
ls "$T"/tmp/*/create-*.body >/dev/null 2>&1 && fail "answers are still on disk"
end_probe
expect_rc 1
left_nothing
teardown

setup "no server to reach" external
end_stub
run_probe
expect_rc 1
out_has "FAILED at create: HTTP 000 -"
out_has "clean-up FAILED: remove by hand complete.bin (prefix _smoke/multipart-"
nothing_leaks
teardown

setup "a clean-up that fails says what to remove" external
fault COMPLETE complete.bin 1 500 InternalError
fault ABORT complete.bin 0 500 InternalError
run_probe
expect_rc 1
out_has "clean-up FAILED: remove by hand complete.bin (prefix _smoke/multipart-"
nothing_leaks
teardown

setup "no ok line when the clean-up fails" external
fault DELETE burst.bin 0 500 InternalError
run_probe
expect_rc 1
out_has "clean-up FAILED: remove by hand burst.bin (prefix _smoke/multipart-"
out_lacks "multipart probe ok"
nothing_leaks
teardown

setup "a failed clean-up listing names no upload that is known to be gone" external
fault LIST - 4 500 InternalError
run_probe
expect_rc 0
out_lacks "clean-up FAILED"
[ "$(tail -n1 "$T/out")" = "$(grep -F "multipart probe ok (external)" "$T/out")" ] || fail "the ok line is not the last"
left_nothing
teardown

# <case>|<rule>|<the line>: a listing step that fails says so at once, the later steps still run, and
# the run fails.
while IFS='|' read -r title rule line; do
  setup "$title" external
  # shellcheck disable=SC2086 # the rule is a list of words
  fault $rule
  SMOKE_LIST_WAITS="0 1" run_probe
  expect_rc 1
  out_has "$line"
  out_has "FAILED at ${line%%:*}: "
  out_has "complete ok"
  out_has "six parts at once ok"
  out_lacks "multipart probe ok"
  out_lacks "clean-up FAILED"
  other_uploads_untouched
  left_nothing
  nothing_leaks
  teardown
done <<'CASES'
a listing that never shows the upload|LIST - 0 hide complete.bin|list uploads: FAILED (complete.bin not listed after 1 s of readable answers
a listing the storage refuses|LIST - 0 403 AccessDenied|list uploads: FAILED (the listing itself failed: HTTP 403 AccessDenied)
a listing that cannot be read|LIST - 1 garbled|list uploads: FAILED (the listing itself failed: HTTP 200 with an unreadable answer)
a marker that repeats|LIST - 0 loop|list uploads: FAILED (the listing itself failed: HTTP 200 with a marker that repeats)
a page cut off without a marker|LIST - 0 cut|list uploads: FAILED (the listing itself failed: HTTP 200 cut off without a marker)
a listing without an end|LIST - 0 endless|list uploads: FAILED (the listing itself failed: more than 10 pages)
a listed id that names nothing|LIST - 1 bogus|list uploads: FAILED (the listed id does not name this upload: HTTP 404 NoSuchUpload)
a listed id with other parts|PARTS complete.bin 2 empty|list uploads: FAILED (the listed id names an upload with other parts)
an aborted upload that stays listed|LIST - 0 ghost aborted.bin|listing after abort: FAILED (aborted.bin still listed after 1 s of readable answers
the burst upload stays listed|LIST - 0 ghost burst.bin|listing after abort: FAILED (burst.bin still listed after 1 s of readable answers
an aborted upload listed again with an empty id|LIST - 0 noid aborted.bin empty|listing after abort: FAILED (aborted.bin still listed after 1 s of readable answers
an aborted upload listed again without an id|LIST - 0 noid aborted.bin none|listing after abort: FAILED (aborted.bin still listed after 1 s of readable answers
CASES

# The waits are the probe's own here: 1 s, then 2 s.
setup "a listing that shows the upload late" external
fault LIST - 1 hide complete.bin
fault LIST - 2 hide complete.bin
run_probe
expect_rc 0
out_has "list uploads ok: after 3 s"
out_has "multipart probe ok (external)"
left_nothing
nothing_leaks
teardown

setup "an abort that reaches the listing late" external
fault LIST - 2 ghost aborted.bin
run_probe
expect_rc 0
out_has "listing after abort ok: aborted.bin gone after 1 s"
left_nothing
teardown

# The second page comes with markers, which go back in a presigned URL.
for mode in local external; do
  setup "the upload on a later page ($mode)" "$mode"
  fault LIST - 0 paged
  run_probe
  expect_rc 0
  out_has "list uploads ok: after 0 s"
  out_has "multipart probe ok ($mode)"
  # The first page is signed in the header, a later one in its URL.
  [ "$(grep -m2 '^LIST ' "$T/ops" | tr '\n' ';')" = "LIST - header;LIST - query;" ] ||
    fail "the two pages are not signed as header, then URL"
  other_uploads_untouched
  left_nothing
  nothing_leaks
  teardown
done

setup "a later page named by an upload id alone" external
fault LIST - 0 id-marker
run_probe
expect_rc 0
out_has "list uploads ok: after 0 s"
other_uploads_untouched
left_nothing
nothing_leaks
teardown

setup "a failed listing and a different ETag form are both named" external
fault PART complete.bin 1 etag '"Zq9x_Zq9x"'
fault LIST - 1 500 InternalError
run_probe
expect_rc 1
out_has "FAILED at list uploads: "
out_has "FAILED at part ETag form: "
out_has "six parts at once ok"
left_nothing
nothing_leaks
teardown

setup "the clean-up finds a lost upload on a later page" external
lose_the_create_answer
fault LIST - 0 paged
run_probe
expect_rc 1
out_has "FAILED at create: HTTP 000"
other_uploads_untouched
left_nothing
nothing_leaks
teardown

setup "a clean-up whose listing is refused names the lost upload" external
lose_the_create_answer
fault LIST - 0 403 AccessDenied
run_probe
expect_rc 1
out_has "clean-up FAILED: remove by hand complete.bin (prefix _smoke/multipart-"
nothing_leaks
teardown

setup "a lost upload that is listed late is still aborted" external
lose_the_create_answer
fault LIST - 1 hide complete.bin
run_probe
expect_rc 1
out_has "FAILED at create: HTTP 000"
out_lacks "clean-up FAILED"
left_nothing
nothing_leaks
teardown

setup "an upload that was never made is asked for with every wait, and is no error" external
fault CREATE complete.bin 1 500 InternalError
SMOKE_LIST_WAITS="0 1" run_probe
expect_rc 1
[ "$(grep -c '^LIST ' "$T/ops")" = 3 ] || fail "not three asks of the listing"
out_lacks "clean-up FAILED"
left_nothing
teardown

setup "a lost upload listed without an id is named" external
lose_the_create_answer
fault LIST - 0 noid complete.bin empty
SMOKE_LIST_WAITS="0 1" run_probe
expect_rc 1
out_has "clean-up FAILED: remove by hand complete.bin (prefix _smoke/multipart-"
nothing_leaks
teardown

setup "a lost upload that was aborted is not named when a later page fails" external
lose_the_create_answer
fault LIST - 1 more
fault LIST - 2 garbled
run_probe
expect_rc 1
grep -q '^ABORT complete.bin' "$T/ops" || fail "the upload on the first page was not aborted"
out_lacks "clean-up FAILED"
left_nothing
nothing_leaks
teardown

# Each curl call costs 95 s of the probe's clock here, so of the two minutes 25 s are left for the
# second page, and none for a third. The create made nothing, so only a whole listing could say so.
setup "the clean-up stops reading the listing after two minutes" external
fault CREATE complete.bin 1 500 InternalError
fault LIST - 0 endless
cat >"$T/slow_calls" <<'EOF'
set -T
trap 'if [ "${FUNCNAME[0]:-}" = call ]; then SECONDS=$((SECONDS + 95)); fi' RETURN
EOF
BASH_ENV="$T/slow_calls" SMOKE_LIST_WAITS="0 1" run_probe
expect_rc 1
out_has "clean-up FAILED: remove by hand complete.bin (prefix _smoke/multipart-"
# The create call comes before the clean-up and takes its 95 s before the two minutes start.
limits="$(sed -nE 's/.* --max-time ([0-9]+) .*\/cleanup\.body .*-X GET.*/\1/p' "$T/argv" | tr '\n' ' ')"
[[ $limits =~ ^30\ 2[3-5]\ $ ]] || fail "limits of the listing's calls: $limits"
nothing_leaks
teardown

# sleep is a stand-in that takes no time and notes what it was asked for.
setup "without SMOKE_LIST_WAITS the waits are 1, 2, 4, 8 and 15 s" external
# shellcheck disable=SC2016 # the stand-in expands it
printf '#!/usr/bin/env bash\necho "$1" >>"%s/slept"\n' "$T" >"$T/fakebin/sleep"
chmod +x "$T/fakebin/sleep"
fault LIST - 0 hide complete.bin
run_probe
expect_rc 1
out_has "complete.bin not listed after 30 s"
[ "$(grep -vx -e 0 -e 0.1 "$T/slept" | tr '\n' ' ')" = "1 2 4 8 15 " ] || fail "waits: $(tr '\n' ' ' <"$T/slept")"
left_nothing
teardown

# Ctrl-C, Ctrl-\ and a lost terminal reach the whole process group, SIGTERM only the script.
for signal in INT TERM HUP QUIT; do
  setup "stopped by SIG$signal" external
  fault PART burst.bin 1 stall 2
  start_probe
  wait_for_stall "the run never reached the burst"
  if [ "$signal" = TERM ]; then kill -TERM "$PROBE_PID"; else kill "-$signal" -- "-$PROBE_PID"; fi
  end_probe
  [ "$(cat "$T/rc")" != 0 ] || fail "exit 0 after SIG$signal"
  # A part the stub was still holding arrives for an upload that is gone.
  sleep 3
  left_nothing
  nothing_leaks
  teardown
done

# A signal to the script alone must not sit out a wait between two asks of the listing.
setup "SIGTERM in a wait for the listing" external
fault LIST - 0 hide complete.bin
SMOKE_LIST_WAITS=30 start_probe
wait_for_sleep 30
kill -TERM "$PROBE_PID"
for _ in $(seq 1 30); do grep -q '^ABORT complete.bin' "$T/ops" && break; sleep 0.1; done
grep -q '^ABORT complete.bin' "$T/ops" || fail "the clean-up did not start within 3 s"
end_probe
expect_rc 143
if kill -0 -- "-$PROBE_PID" 2>/dev/null; then
  fail "a process was left behind"
  kill -KILL -- "-$PROBE_PID"
fi
left_nothing
nothing_leaks
teardown

# A second signal right as the clean-up starts, sent on purpose: bash passes one hangup on to the
# group again, and a lost terminal may send several. The DEBUG trap runs before the clean-up's first
# command.
for signal in INT TERM HUP QUIT PIPE; do
  setup "SIG$signal as the clean-up starts" external
  fault COMPLETE complete.bin 1 500 InternalError
  cat >"$T/at_cleanup" <<EOF
set -T
trap 'if [ "\${FUNCNAME[0]:-}" = cleanup ] && [ "\$BASHPID" = "\$\$" ] && [ ! -e "$T/sent" ]; then : >"$T/sent"; kill -$signal "\$\$"; fi' DEBUG
EOF
  BASH_ENV="$T/at_cleanup" run_probe
  [ -f "$T/sent" ] || fail "no signal was sent"
  expect_rc "$((128 + $(kill -l "$signal")))"
  out_lacks "multipart probe ok"
  left_nothing
  nothing_leaks
  teardown
done

# SIGTERM is ignored from the start, so the parts in flight outlive the clean-up's kill, and the
# hangup reaches the script alone. The clean-up must not wait for them.
setup "a child that outlives the clean-up's kill does not hold it" external
fault PART burst.bin 0 stall 40
ENV_FLAGS=(--ignore-signal=TERM)
start_probe
ENV_FLAGS=()
wait_for_stall "the run never reached the burst"
kill -HUP "$PROBE_PID"
PROBE_LIMIT=20 end_probe
expect_rc 129
left_nothing
nothing_leaks
teardown

echo "smoke_s3_multipart_test: $passed passed, $failures failures"
[ "$failures" -eq 0 ]
