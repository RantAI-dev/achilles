#!/usr/bin/env bash
# Probe of S3 multipart uploads against the storage service in staging.env, in both S3 modes
# (local SeaweedFS through Caddy :8444, or the external endpoint). docs/staging.md says how to run it.
#
# It creates only its own objects, under a fresh prefix _smoke/multipart-<time>-<random>/:
#   complete.bin  a two-part upload, completed, read back and deleted
#   aborted.bin   an upload that is aborted twice
#   burst.bin     an upload that gets six parts at once and is aborted
# It lists its uploads by key: the storage may write another upload id in every answer (R2 does).
# On a failure, Ctrl-C, SIGTERM or a lost terminal it aborts its open uploads and deletes its objects.
# It prints steps, HTTP statuses and S3 error codes only: never a key, secret, signature, URL,
# endpoint, bucket or account id.
# A trace would print the secrets and the signed URLs, so tracing stays off for the whole run.
{ set +x; } 2>/dev/null
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE"
command -v python3 >/dev/null 2>&1 || stg_die "python3 is required to presign the part URLs"

host="$(env_get ACHILLES_STAGING_HOST)"
s3_port="$(env_get ACHILLES_S3_PORT)"; s3_port="${s3_port:-8444}"
bucket="$(env_get ACHILLES_S3_BUCKET)"; bucket="${bucket:-achilles-staging}"
region="$(env_get ACHILLES_S3_REGION)"; region="${region:-us-east-1}"
access_key="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"
secret_key="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"
endpoint_env="$(env_get ACHILLES_S3_ENDPOINT)"; endpoint_env="${endpoint_env%/}"
public_endpoint="$(env_get ACHILLES_S3_PUBLIC_ENDPOINT)"; public_endpoint="${public_endpoint%/}"

[ -n "$access_key" ] || stg_die "ACHILLES_S3_ACCESS_KEY_ID is unset in $STG_ENV_FILE"
[ -n "$secret_key" ] || stg_die "ACHILLES_S3_SECRET_ACCESS_KEY is unset in $STG_ENV_FILE"

mode=local
if [ -n "$endpoint_env" ] && [ "$endpoint_env" != "http://seaweedfs:8333" ]; then
  mode=external
  s3_base="${public_endpoint:-$endpoint_env}"
else
  [ -n "$host" ] || stg_die "ACHILLES_STAGING_HOST is unset in $STG_ENV_FILE"
  s3_base="https://${host}:${s3_port}"
fi

PART_BYTES=5242880
LIST_PAGES=10
# Seconds between the asks for a listing that does not show an upload, or an abort, yet.
list_waits="${SMOKE_LIST_WAITS:-1 2 4 8 15}"
prefix="_smoke/multipart-$(date -u +%Y%m%dT%H%M%SZ)-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')/"
tmpdir="$(mktemp -d)"
cert_file="$tmpdir/root.crt"
step=setup
started=0
# Upload ids by object name, for the clean-up.
declare -A open_uploads=()
declare -A objects=()
# Names whose create call was sent and has not given an upload id back.
declare -A unanswered=()
# What read_listing read last, and what failed without stopping the run.
listed_keys=()
listed_ids=()
failed=()
# Seconds one curl call may take, and the SECONDS by which the clean-up's listing must be read.
call_max=300
list_deadline=""

cacert_args=()
if [ "$mode" = local ]; then
  cacert_args=(--cacert "$cert_file")
fi

say() { printf 'multipart probe: %s\n' "$*"; }

# A value inside curl's quoted config syntax.
cfg_quote() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

# One curl call. The URL (and, when signed, the key pair) goes in on stdin, so no argv that ps can
# show holds it; curl's own messages name hosts, so they are dropped. Leaves <base>.code, .body
# and .headers.
#   call <base> signed|presigned <url> [curl args...]
call() {
  local base="$1" auth="$2" url="$3" code
  shift 3
  local extra=()
  [ "$auth" = signed ] && extra=(--aws-sigv4 "aws:amz:${region}:s3")
  : >"$base.body"; : >"$base.headers"
  code="$({
    if [ "$auth" = signed ]; then
      printf 'user = "%s:%s"\n' "$(cfg_quote "$access_key")" "$(cfg_quote "$secret_key")"
    fi
    printf 'url = "%s"\n' "$(cfg_quote "$url")"
  } | curl -sS --connect-timeout 20 --max-time "$call_max" "${cacert_args[@]}" "${extra[@]}" -K - \
    -D "$base.headers" -o "$base.body" -w '%{http_code}' "$@" 2>/dev/null)" || code="000"
  printf '%s' "${code:-000}" >"$base.code"
}

# Every <tag> element of an answer, one per line, and the text of a tag inside one of them.
blocks() { tr -d '\r\n' <"$1" | sed "s/<$2>/\n<$2>/g" | grep "^<$2>" | sed "s/<\/$2>.*//"; }
text_of() {
  local pattern="<$2>([^<]*)</$2>"
  [[ $1 =~ $pattern ]] && printf '%s' "${BASH_REMATCH[1]}"
}

# The S3 error code of an answer, letters only so that nothing else from the body is ever printed.
s3_code() {
  local found
  found="$(sed -n 's/.*<Code>\([A-Za-z]\{1,64\}\)<\/Code>.*/\1/p' "$1.body" 2>/dev/null | head -n1)"
  printf '%s' "${found:--}"
}

die_at() {
  say "FAILED at $step: $*"
  exit 1
}

fail_answer() { die_at "HTTP $(cat "$1.code") $(s3_code "$1")"; }

expect() {
  local base="$1" code want
  code="$(cat "$base.code")"
  shift
  for want in "$@"; do
    [ "$code" = "$want" ] && return 0
  done
  fail_answer "$base"
}

url_of() { printf '%s/%s/%s%s' "$s3_base" "$bucket" "$prefix" "$1"; }

# A presigned URL; an empty name means the bucket itself:
#   presign <METHOD> <name> <signed content-length or ""> [query=value...]
presign() {
  SMOKE_S3_BASE="$s3_base" SMOKE_BUCKET="$bucket" SMOKE_KEY="${2:+$prefix$2}" SMOKE_REGION="$region" \
    SMOKE_ACCESS_KEY_ID="$access_key" SMOKE_SECRET_ACCESS_KEY="$secret_key" \
    python3 -I - "$1" "$3" "${@:4}" 2>/dev/null <<'PY'
import hashlib, hmac, os, sys, urllib.parse
from datetime import datetime, timezone

method, length, *pairs = sys.argv[1:]
env = os.environ
parts = urllib.parse.urlsplit(env["SMOKE_S3_BASE"])
now = datetime.now(timezone.utc)
amz_date = now.strftime("%Y%m%dT%H%M%SZ")
date = now.strftime("%Y%m%d")
scope = f"{date}/{env['SMOKE_REGION']}/s3/aws4_request"
path = "/".join(p for p in (env["SMOKE_BUCKET"], env["SMOKE_KEY"]) if p)
uri = "/" + urllib.parse.quote(path, safe="/")
signed = "content-length;host" if length else "host"
params = dict(pair.split("=", 1) for pair in pairs)
params.update({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": f"{env['SMOKE_ACCESS_KEY_ID']}/{scope}",
    "X-Amz-Date": amz_date,
    "X-Amz-Expires": "600",
    "X-Amz-SignedHeaders": signed,
})
query = "&".join(
    f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(params[k], safe='')}"
    for k in sorted(params)
)
headers = (f"content-length:{length}\n" if length else "") + f"host:{parts.netloc}\n"
request = "\n".join([method, uri, query, headers, signed, "UNSIGNED-PAYLOAD"])
to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope,
                     hashlib.sha256(request.encode()).hexdigest()])
key = ("AWS4" + env["SMOKE_SECRET_ACCESS_KEY"]).encode()
for message in (date, env["SMOKE_REGION"], "s3", "aws4_request"):
    key = hmac.new(key, message.encode(), hashlib.sha256).digest()
signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
print(f"{parts.scheme}://{parts.netloc}{uri}?{query}&X-Amz-Signature={signature}")
PY
}

# PUT of one part through a presigned URL, as a browser sends it.
#   put_part <base> <name> <upload id> <part number> <signed length> <file>
put_part() {
  local url
  url="$(presign PUT "$2" "$5" "partNumber=$4" "uploadId=$3")" || url=""
  [ -n "$url" ] || die_at "could not presign the part URL"
  call "$1" presigned "$url" -X PUT -H 'Content-Type:' -H 'Expect:' --data-binary "@$6"
}

etag_of() { tr -d '\r' <"$1.headers" | awk 'tolower($1) == "etag:" { print $2; exit }'; }
header_of() {
  tr -d '\r' <"$1.headers" |
    awk -v name="$2:" 'tolower($1) == name { sub(/^[^:]*:[[:space:]]*/, ""); print; exit }'
}

# The server's later upload routes take a part's ETag only as hex, maybe with "-<count>", quoted or
# not; the probe shows whether this storage answers in that form, without printing the value.
etag_form() {
  local LC_ALL=C hex='[0-9a-fA-F]{1,120}(-[0-9]{1,5})?' pattern
  pattern="^($hex|\"$hex\")\$"
  [[ $1 =~ $pattern ]]
}
etag_shape() {
  local LC_ALL=C kinds=""
  [[ $1 == *\"* ]] && kinds+=" quotes"
  [[ $1 =~ [0-9] ]] && kinds+=" digits"
  [[ $1 =~ [a-f] ]] && kinds+=" a-f"
  [[ $1 =~ [A-F] ]] && kinds+=" A-F"
  [[ $1 =~ [g-zG-Z] ]] && kinds+=" other-letters"
  [[ $1 == *-* ]] && kinds+=" dash"
  [[ $1 =~ [^0-9a-zA-Z\"-] ]] && kinds+=" other"
  printf 'length %s, characters:%s' "${#1}" "${kinds:- none}"
}
# The ETag the part listing gives for a part number, its XML quotes turned back.
listed_etag() {
  local block value
  while IFS= read -r block; do
    [ "$(text_of "$block" PartNumber)" = "$1" ] || continue
    value="$(text_of "$block" ETag)"
    value="${value//&quot;/\"}"
    printf '%s' "${value//&#34;/\"}"
  done < <(blocks "$tmpdir/parts.body" Part)
}

# Sets upload_id and records it for the clean-up.
create_upload() {
  local base="$tmpdir/create-$1" id
  objects["$1"]=1
  unanswered["$1"]=1
  call "$base" signed "$(url_of "$1")?uploads=" -X POST \
    -H 'Content-Type: application/octet-stream' -H 'Content-Length: 0' \
    -H "Content-Disposition: attachment; filename=\"$1\""
  expect "$base" 200
  id="$(sed -n 's/.*<UploadId>\([^<]*\)<\/UploadId>.*/\1/p' "$base.body" | head -n1)"
  [ -n "$id" ] || die_at "HTTP 200 without an upload id"
  open_uploads["$1"]="$id"
  unset "unanswered[$1]"
  upload_id="$id"
}

# A call on one upload goes out as a presigned URL: curl signs a %2B in a query as a space, so a
# signed header would not match an upload id that holds a plus.
#   on_upload <base> <METHOD> <name> <upload id> [curl args...]
on_upload() {
  local base="$1" method="$2" url
  url="$(presign "$2" "$3" "" "uploadId=$4")" || url=""
  shift 4
  call "$base" presigned "$url" -X "$method" "$@"
}

abort_upload() { on_upload "$tmpdir/abort" DELETE "$1" "$2"; }

# The first page of the listing of this run's unfinished uploads. The prefix needs only its slashes
# encoded.
list_uploads() { call "$1" signed "$s3_base/$bucket?prefix=${prefix//\//%2F}&uploads=" -X GET; }

# Gives the next call of the listing its limit, or returns 1 once the time for reading it is over.
within_list_time() {
  [ -n "$list_deadline" ] || return 0
  local rest=$((list_deadline - SECONDS))
  [ "$rest" -gt 0 ] || return 1
  call_max=$((rest < 30 ? rest : 30))
}

# Every page of that listing, into listed_keys and listed_ids. Returns 1, with the reason in
# listing_fault, when the listing itself fails; the arrays then hold what was read before.
#   read_listing <base>
read_listing() {
  local base="$1" page body block url key_marker="" id_marker="" next_key next_id call_max="$call_max"
  listed_keys=()
  listed_ids=()
  for ((page = 1; page <= LIST_PAGES; page++)); do
    within_list_time || { listing_fault="the listing took too long"; return 1; }
    if [ "$page" -eq 1 ]; then
      list_uploads "$base"
    else
      # Presigned, because a marker may hold a plus (see on_upload). SeaweedFS may name no key
      # marker, so only a marker the storage gave is sent back.
      url="$(presign GET "" "" uploads= "prefix=$prefix" ${key_marker:+"key-marker=$key_marker"} \
        "upload-id-marker=$id_marker")" || url=""
      [ -n "$url" ] || { listing_fault="could not presign the URL of page $page"; return 1; }
      call "$base" presigned "$url" -X GET
    fi
    if [ "$(cat "$base.code")" != 200 ]; then
      listing_fault="HTTP $(cat "$base.code") $(s3_code "$base")"
      return 1
    fi
    body="$(tr -d '\r\n' <"$base.body")"
    if ! [[ $body == *"<ListMultipartUploadsResult"*"</ListMultipartUploadsResult>"* &&
      $body =~ \<IsTruncated\>(true|false)\</IsTruncated\> ]]; then
      listing_fault="HTTP 200 with an unreadable answer"
      return 1
    fi
    while IFS= read -r block; do
      listed_keys+=("$(text_of "$block" Key)")
      listed_ids+=("$(text_of "$block" UploadId)")
    done < <(blocks "$base.body" Upload)
    [[ $body == *"<IsTruncated>true</IsTruncated>"* ]] || return 0
    next_key="$(text_of "$body" NextKeyMarker)" || next_key=""
    next_id="$(text_of "$body" NextUploadIdMarker)" || next_id=""
    [ -n "$next_id" ] || { listing_fault="HTTP 200 cut off without a marker"; return 1; }
    if [ "$next_key $next_id" = "$key_marker $id_marker" ]; then
      listing_fault="HTTP 200 with a marker that repeats"
      return 1
    fi
    key_marker="$next_key"
    id_marker="$next_id"
  done
  listing_fault="more than $LIST_PAGES pages"
  return 1
}

# Sets found_id to the id under which the last listing shows the key of <name>, or returns 1.
find_listed() {
  local i
  for i in "${!listed_keys[@]}"; do
    if [ "${listed_keys[i]}" = "$prefix$1" ] && [ -n "${listed_ids[i]}" ]; then
      found_id="${listed_ids[i]}"
      return 0
    fi
  done
  return 1
}

# Is the key of <name> in the last listing, with any id or none?
key_listed() {
  local key
  for key in "${listed_keys[@]}"; do
    [ "$key" != "$prefix$1" ] || return 0
  done
  return 1
}

# Reads the listing until the key of <name> is there, or gone, with a wait before each further ask.
# Sets waited, the seconds of those waits. Returns 1 with what to say in listing_fault: a listing
# that fails at once, one that only stays behind after the last wait.
#   await_listing <base> <name> listed|gone
await_listing() {
  local pause
  waited=0
  # shellcheck disable=SC2086 # a list of numbers
  for pause in 0 $list_waits; do
    # In the background: a signal's trap runs at once in a wait, after a foreground command only.
    sleep "$pause" &
    wait "$!"
    waited=$((waited + pause))
    read_listing "$1" || { listing_fault="the listing itself failed: $listing_fault"; return 1; }
    # "listed" needs an id to use; "gone" needs the key gone.
    if [ "$3" = listed ]; then
      ! find_listed "$2" || return 0
    else
      key_listed "$2" || return 0
    fi
  done
  local state="not listed"
  [ "$3" = listed ] || state="still listed"
  listing_fault="$2 $state after $waited s of readable answers: a longer lag, or a fault of the storage"
  return 1
}

# A listing step that fails does not stop the run, as the later steps do not need it.
note_failure() {
  say "$step: FAILED ($1)"
  failed+=("$step: $1")
}

# The abort of <name> must reach the listing too.
expect_gone() {
  step="listing after abort"
  if await_listing "$tmpdir/after" "$1" gone; then
    say "$step ok: $1 gone after $waited s"
  else
    note_failure "$listing_fault"
  fi
}

# One line per part of a part listing: "<number> <size>". SeaweedFS lists a part once for each time
# it was sent.
parts_of() {
  blocks "$1.body" Part | while IFS= read -r block; do
    printf '%s %s\n' "$(text_of "$block" PartNumber)" "$(text_of "$block" Size)"
  done | sort -u
}

# Called by cleanup only: adds to its list what could not be aborted.
abort_or_keep() {
  abort_upload "$1" "$2"
  case "$(cat "$tmpdir/abort.code")" in
    204 | 404) ;;
    *) left+=("$1") ;;
  esac
}

# Aborts every upload and deletes every object of this run. A lost create answer leaves an upload
# whose id is unknown, so the prefix is listed too.
#   cleanup <exit status>
cleanup() {
  # A further signal must not cut the clean-up, and one hangup does arrive more than once: a
  # command substitution that gets it sends it on to the whole group. One that lands before this
  # line runs the whole clean-up from its own trap.
  trap '' INT TERM HUP QUIT PIPE
  trap - EXIT
  local status="$1" name i left=() base="$tmpdir/cleanup" children tick pause listing_ok missing
  local -A shown=()
  # Every step is tried, whatever the one before it did.
  set +e
  children="$(jobs -p)"
  # shellcheck disable=SC2086 # pids hold no spaces
  kill $children 2>/dev/null
  # No wait here: bash 5.3, in a trap that interrupted a wait, can loop in a second one for good
  # with no child left. Its job table is stale then too, so the pids themselves are asked.
  for ((tick = 0; tick < 50; tick++)); do
    # shellcheck disable=SC2086
    kill -0 $children 2>/dev/null || break
    sleep 0.1
  done
  # shellcheck disable=SC2086
  [ "$tick" -lt 50 ] || kill -KILL $children 2>/dev/null
  # The answers name the bucket and the account, so they go before the slow calls, not after.
  rm -f "$tmpdir"/*.body "$tmpdir"/*.headers
  if [ "$started" -eq 1 ]; then
    for name in "${!open_uploads[@]}"; do
      abort_or_keep "$name" "${open_uploads[$name]}"
    done
    # A lost create answer's upload may reach the listing late: such a name is asked for with the
    # waits of the steps above. One that never shows up was not made, which is no error.
    # Signals are ignored by now, so all of this has two minutes, and one call of it 30 s.
    list_deadline=$((SECONDS + 120))
    # shellcheck disable=SC2086 # a list of numbers
    for pause in 0 $list_waits; do
      sleep "$pause"
      listing_ok=1
      read_listing "$base" || listing_ok=0
      # By key, whatever id the listing writes. SeaweedFS may abort by upload id alone, so another
      # person's id must never go out, not even when the listing ignores the prefix or is cut off.
      for i in "${!listed_keys[@]}"; do
        for name in "${!objects[@]}"; do
          [ -n "${listed_ids[i]}" ] && [ "${listed_keys[i]}" = "$prefix$name" ] || continue
          abort_or_keep "$name" "${listed_ids[i]}"
          shown["$name"]=1
        done
      done
      [ "$listing_ok" -eq 1 ] || break
      missing=0
      for name in "${!unanswered[@]}"; do
        [ -n "${shown[$name]:-}" ] || missing=1
      done
      [ "$missing" -eq 1 ] || break
    done
    # Left over: unknown after a failed listing, or listed with no id to abort it by.
    for name in "${!unanswered[@]}"; do
      [ -z "${shown[$name]:-}" ] || continue
      [ "$listing_ok" -eq 1 ] && ! key_listed "$name" || left+=("$name")
    done
    for name in "${!objects[@]}"; do
      call "$base" signed "$(url_of "$name")" -X DELETE
      case "$(cat "$base.code")" in
        200 | 204 | 404) ;;
        *) left+=("$name") ;;
      esac
    done
  fi
  rm -rf "$tmpdir"
  if [ "${#left[@]}" -gt 0 ]; then
    for name in $(printf '%s\n' "${left[@]}" | sort -u); do
      say "clean-up FAILED: remove by hand $name (prefix $prefix)"
    done
    [ "$status" -ne 0 ] || status=1
  fi
  [ "$status" -ne 0 ] || say "multipart probe ok ($mode)"
  exit "$status"
}
# The signal traps call it themselves: an exit from a trap inside the EXIT trap would end the shell
# with nothing cleaned.
trap 'cleanup $?' EXIT
trap 'cleanup 130' INT
trap 'cleanup 143' TERM
trap 'cleanup 129' HUP
trap 'cleanup 131' QUIT
trap 'cleanup 141' PIPE

if [ "$mode" = local ]; then
  step="read the Caddy root certificate"
  caddy_cid="$(stg_compose ps -q caddy 2>/dev/null)" || caddy_cid=""
  [ -n "$caddy_cid" ] || die_at "caddy container is not running"
  docker cp "${caddy_cid}:${STG_CADDY_ROOT_IN_CONTAINER}" "$cert_file" >/dev/null 2>&1 ||
    die_at "docker cp failed"
fi

head -c "$PART_BYTES" /dev/zero | tr '\0' a >"$tmpdir/part1"
printf '0123456789abcdef' >"$tmpdir/part2"
printf '0123456789abcde' >"$tmpdir/short"
say "prefix $prefix"

step=create
started=1
create_upload complete.bin
complete_id="$upload_id"
say "create ok"

step="upload two parts"
put_part "$tmpdir/p1" complete.bin "$complete_id" 1 "$PART_BYTES" "$tmpdir/part1" &
first_pid=$!
put_part "$tmpdir/p2" complete.bin "$complete_id" 2 16 "$tmpdir/part2" &
second_pid=$!
wait "$first_pid" || exit 1
wait "$second_pid" || exit 1
expect "$tmpdir/p1" 200
expect "$tmpdir/p2" 200
etag1="$(etag_of "$tmpdir/p1")"
etag2="$(etag_of "$tmpdir/p2")"
[ -n "$etag1" ] && [ -n "$etag2" ] || die_at "HTTP 200 without an ETag"
say "upload two parts ok"

step="refuse a part with a wrong length"
put_part "$tmpdir/wrong" complete.bin "$complete_id" 3 16 "$tmpdir/short"
case "$(cat "$tmpdir/wrong.code")" in
  429) fail_answer "$tmpdir/wrong" ;;
  4??) ;;
  *) fail_answer "$tmpdir/wrong" ;;
esac
say "refuse a part with a wrong length ok: HTTP $(cat "$tmpdir/wrong.code")"

step="list parts"
on_upload "$tmpdir/parts" GET complete.bin "$complete_id"
expect "$tmpdir/parts" 200
two_parts="$(printf '1 %s\n2 16' "$PART_BYTES")"
listed="$(parts_of "$tmpdir/parts")" || listed=""
[ "$listed" = "$two_parts" ] || die_at "HTTP 200 with the wrong parts"
# The server refuses a listed part without a time.
blocks "$tmpdir/parts.body" Part | while IFS= read -r block; do
  [ -n "$(text_of "$block" LastModified)" ] || exit 1
done || die_at "HTTP 200 with a part without LastModified"
say "list parts ok"

# A different form does not stop the run, so one run still answers every step; it fails at the end.
etag_different=""
for number in 1 2; do
  if [ "$number" = 1 ]; then sent="$etag1"; else sent="$etag2"; fi
  stored="$(listed_etag "$number")" || stored=""
  bare_sent="${sent#\"}"
  bare_stored="${stored#\"}"
  if ! etag_form "$sent" || ! etag_form "$stored" || [ "${bare_sent%\"}" != "${bare_stored%\"}" ]; then
    etag_different="part $number: upload answer $(etag_shape "$sent"); listing $(etag_shape "$stored")"
    [ "${bare_sent%\"}" = "${bare_stored%\"}" ] || etag_different+="; the two differ"
    break
  fi
done
if [ -z "$etag_different" ]; then
  say "part ETag form: ok"
else
  say "part ETag form: DIFFERENT ($etag_different)"
fi

step="list uploads"
if await_listing "$tmpdir/uploads" complete.bin listed; then
  say "list uploads ok: after $waited s"
  # The listed id may differ from the create answer's; what counts is that it names this upload.
  on_upload "$tmpdir/named" GET complete.bin "$found_id"
  if [ "$(cat "$tmpdir/named.code")" != 200 ]; then
    note_failure "the listed id does not name this upload: HTTP $(cat "$tmpdir/named.code") $(s3_code "$tmpdir/named")"
  elif [ "$(parts_of "$tmpdir/named")" != "$two_parts" ]; then
    note_failure "the listed id names an upload with other parts"
  elif [ "$found_id" = "$complete_id" ]; then
    say "listed upload id: the same"
  else
    say "listed upload id: another one for the same upload"
  fi
else
  note_failure "$listing_fault"
fi

step=complete
printf '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>%s</ETag></Part><Part><PartNumber>2</PartNumber><ETag>%s</ETag></Part></CompleteMultipartUpload>' \
  "$etag1" "$etag2" >"$tmpdir/complete.xml"
on_upload "$tmpdir/complete" POST complete.bin "$complete_id" \
  -H 'Content-Type: application/xml' --data-binary "@$tmpdir/complete.xml"
expect "$tmpdir/complete" 200
# S3 may answer 200 and put the failure in the body.
grep -q '<CompleteMultipartUploadResult' "$tmpdir/complete.body" || fail_answer "$tmpdir/complete"
unset 'open_uploads[complete.bin]'
say "complete ok"

step="get a range"
call "$tmpdir/range" signed "$(url_of complete.bin)" -X GET -H "Range: bytes=$((PART_BYTES - 4))-$((PART_BYTES + 3))"
expect "$tmpdir/range" 206
[ "$(cat "$tmpdir/range.body")" = "aaaa0123" ] || die_at "HTTP 206 with the wrong bytes"
say "get a range ok"

step="response overrides"
disposition="attachment; filename=\"probe.bin\"; filename*=UTF-8''probe.bin"
url="$(presign GET complete.bin "" "response-content-disposition=$disposition" "response-content-type=video/mp4")" || url=""
[ -n "$url" ] || die_at "could not presign the download URL"
call "$tmpdir/override" presigned "$url" -X GET -H 'Range: bytes=0-3'
expect "$tmpdir/override" 206
[ "$(header_of "$tmpdir/override" content-disposition)" = "$disposition" ] ||
  die_at "HTTP 206 without the signed Content-Disposition"
[ "$(header_of "$tmpdir/override" content-type)" = "video/mp4" ] ||
  die_at "HTTP 206 without the signed Content-Type"
say "response overrides ok"

step=delete
call "$tmpdir/delete" signed "$(url_of complete.bin)" -X DELETE
expect "$tmpdir/delete" 204 200
unset 'objects[complete.bin]'
say "delete ok"

step="abort twice"
create_upload aborted.bin
abort_upload aborted.bin "$upload_id"
expect "$tmpdir/abort" 204
abort_upload aborted.bin "$upload_id"
# R2 answers 404 the second time, SeaweedFS 204.
expect "$tmpdir/abort" 204 404
unset 'open_uploads[aborted.bin]'
say "abort twice ok"
expect_gone aborted.bin

step="six parts at once"
create_upload burst.bin
burst_id="$upload_id"
pids=()
for number in 1 2 3 4 5 6; do
  put_part "$tmpdir/burst$number" burst.bin "$burst_id" "$number" "$PART_BYTES" "$tmpdir/part1" &
  pids+=("$!")
done
for pid in "${pids[@]}"; do
  wait "$pid" || exit 1
done
limited=0
for number in 1 2 3 4 5 6; do
  case "$(cat "$tmpdir/burst$number.code")" in
    200)
      sent="$(etag_of "$tmpdir/burst$number")"
      if [ -z "$etag_different" ] && ! etag_form "$sent"; then
        etag_different="part $number: upload answer $(etag_shape "$sent")"
        say "part ETag form: DIFFERENT ($etag_different)"
      fi
      ;;
    429) limited=$((limited + 1)) ;;
    *) fail_answer "$tmpdir/burst$number" ;;
  esac
done
abort_upload burst.bin "$burst_id"
expect "$tmpdir/abort" 204
unset 'open_uploads[burst.bin]'
say "six parts at once ok: $limited of 6 answered 429"
expect_gone burst.bin

[ -z "$etag_different" ] || failed+=("part ETag form: DIFFERENT, see above")
if [ "${#failed[@]}" -gt 0 ]; then
  for entry in "${failed[@]}"; do say "FAILED at $entry"; done
  exit 1
fi
# The last line, "multipart probe ok", comes from the clean-up once nothing is left behind.
