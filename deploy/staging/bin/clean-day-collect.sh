#!/usr/bin/env bash
# Collects one UTC day of read-only container state, reduced log signals, deploy traces and
# database counts into a folder outside the repository. Never changes anything on the host and
# never writes names, tokens, keys, addresses or titles.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

usage() {
  stg_die "usage: clean-day-collect.sh --out <dir> [--date YYYY-MM-DD] [--api-container <name>] [--pg-container <name>] [--pg-user <user>] [--pg-db <db>] [--deploy-state-dir <dir>] [--backups-dir <dir>] [--patterns <tsv>] <media-container>..."
}

out_dir=""
day=""
api_container=""
pg_container=""
pg_user="achilles"
pg_db="achilles"
deploy_state_dir="$STG_STATE"
backups_dir="$STG_BACKUPS"
patterns_file="$(dirname "$0")/clean-day-patterns.tsv"
containers=()

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage; out_dir="$2"; shift 2 ;;
    --date) [ $# -ge 2 ] || usage; day="$2"; shift 2 ;;
    --api-container) [ $# -ge 2 ] || usage; api_container="$2"; shift 2 ;;
    --pg-container) [ $# -ge 2 ] || usage; pg_container="$2"; shift 2 ;;
    --pg-user) [ $# -ge 2 ] || usage; pg_user="$2"; shift 2 ;;
    --pg-db) [ $# -ge 2 ] || usage; pg_db="$2"; shift 2 ;;
    --deploy-state-dir) [ $# -ge 2 ] || usage; deploy_state_dir="$2"; shift 2 ;;
    --backups-dir) [ $# -ge 2 ] || usage; backups_dir="$2"; shift 2 ;;
    --patterns) [ $# -ge 2 ] || usage; patterns_file="$2"; shift 2 ;;
    --) shift; while [ $# -gt 0 ]; do containers+=("$1"); shift; done ;;
    -*) usage ;;
    *) containers+=("$1"); shift ;;
  esac
done

[ -n "$out_dir" ] || usage
[ "${#containers[@]}" -gt 0 ] || usage
[ -r "$patterns_file" ] || stg_die "patterns file not readable: $patterns_file"
command -v python3 >/dev/null 2>&1 || stg_die "python3 is required for clean-day-collect.sh"
command -v docker >/dev/null 2>&1 || stg_die "docker is required for clean-day-collect.sh"

if [ -z "$day" ]; then
  day="$(date -u -d yesterday +%Y-%m-%d)"
fi
[[ "$day" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || stg_die "invalid date (want YYYY-MM-DD): $day"
date -u -d "${day}T00:00:00Z" +%Y-%m-%d >/dev/null 2>&1 || stg_die "invalid calendar date: $day"

valid_name() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; }
for c in "${containers[@]}"; do valid_name "$c" || stg_die "invalid container name: $c"; done
[ -z "$api_container" ] || valid_name "$api_container" || stg_die "invalid api container name: $api_container"
[ -z "$pg_container" ] || valid_name "$pg_container" || stg_die "invalid pg container name: $pg_container"
valid_name "$pg_user" || stg_die "invalid pg user: $pg_user"
valid_name "$pg_db" || stg_die "invalid pg db: $pg_db"

out_abs="$(python3 -I -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$out_dir")"
repo_root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || true)"
if [ -n "$repo_root" ]; then
  repo_abs="$(cd "$repo_root" && pwd -P)"
  case "$out_abs/" in
    "$repo_abs/"*) stg_die "output directory must be outside the repository: $out_abs" ;;
  esac
fi
mkdir -p "$out_abs"

day_start="${day}T00:00:00Z"
next_day="$(date -u -d "${day}T00:00:00Z +1 day" +%Y-%m-%d)"
day_end="${next_day}T00:00:00Z"
collected_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

day_dir="$out_abs/$day"
mkdir -p "$day_dir"
chmod 700 "$out_abs" "$day_dir" 2>/dev/null || true

day_tmp="$(mktemp -d)"
trap 'rm -rf "$day_tmp"' EXIT

# Read-only SQL query over numeric counts and anonymous epoch windows only.
read_db_json() {
  local sql out_file="$day_tmp/db.json"
  if [ -z "$pg_container" ]; then
    printf '{"collected":false,"reason":"no database container given"}\n' >"$out_file"
    return 0
  fi
  sql="$(cat <<SQL
SELECT json_build_object(
  'collected', true,
  'meetingsHeld', COALESCE((
    SELECT COUNT(*) FROM meetings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
  ), 0),
  'meetingWindows', COALESCE((
    SELECT json_agg(json_build_object(
      'startEpoch', EXTRACT(EPOCH FROM started_at)::bigint,
      'endEpoch', CASE WHEN ended_at IS NULL THEN NULL ELSE EXTRACT(EPOCH FROM ended_at)::bigint END
    ) ORDER BY started_at)
    FROM meetings
    WHERE started_at IS NOT NULL
      AND started_at < '${day_end}'::timestamptz
      AND (ended_at IS NULL OR ended_at >= '${day_start}'::timestamptz)
  ), '[]'::json),
  'recordingsStarted', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
  ), 0),
  'recordingsReady', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
      AND status = 'ready'
  ), 0),
  'recordingsFailed', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
      AND status = 'failed'
  ), 0),
  'recordingsOpen', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
      AND status NOT IN ('ready', 'failed')
  ), 0),
  'recordingsOpenStale', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
      AND status NOT IN ('ready', 'failed')
      AND started_at < ('${collected_at}'::timestamptz - interval '6 hours')
  ), 0),
  'recordingsWithoutFile', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings r
    LEFT JOIN blobs b ON b.org_id = r.org_id AND b.id = r.blob_id
    WHERE r.started_at >= '${day_start}'::timestamptz AND r.started_at < '${day_end}'::timestamptz
      AND r.status = 'ready'
      AND (r.blob_id IS NULL OR b.id IS NULL OR r.size_bytes IS NULL OR r.size_bytes <= 0 OR b.status <> 'ready')
  ), 0),
  'longestDurationSeconds', COALESCE((
    SELECT MAX(duration_seconds) FROM meeting_recordings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
  ), 0),
  'byBackend', COALESCE((
    SELECT json_agg(row_to_json(t) ORDER BY t.backend) FROM (
      SELECT
        r.recorder_backend AS backend,
        COUNT(*) AS started,
        COUNT(*) FILTER (WHERE r.status = 'ready') AS ready,
        COUNT(*) FILTER (WHERE r.status = 'failed') AS failed,
        COUNT(*) FILTER (WHERE r.status NOT IN ('ready', 'failed')) AS open,
        COUNT(*) FILTER (WHERE r.status NOT IN ('ready', 'failed') AND r.started_at < ('${collected_at}'::timestamptz - interval '6 hours')) AS "openStale",
        COUNT(*) FILTER (WHERE r.status = 'ready' AND (r.blob_id IS NULL OR b.id IS NULL OR r.size_bytes IS NULL OR r.size_bytes <= 0 OR b.status <> 'ready')) AS "withoutFile",
        COALESCE(MAX(r.duration_seconds), 0) AS "longestDurationSeconds"
      FROM meeting_recordings r
      LEFT JOIN blobs b ON b.org_id = r.org_id AND b.id = r.blob_id
      WHERE r.started_at >= '${day_start}'::timestamptz AND r.started_at < '${day_end}'::timestamptz
      GROUP BY r.recorder_backend
    ) t
  ), '[]'::json)
);
SQL
)"
  if ! docker exec -i -e PGOPTIONS="-c default_transaction_read_only=on" "$pg_container" \
    psql -X -A -t -v ON_ERROR_STOP=1 -U "$pg_user" -d "$pg_db" <<<"$sql" >"$day_tmp/db.raw" 2>/dev/null; then
    printf '{"collected":false,"reason":"database read failed"}\n' >"$out_file"
    return 0
  fi
  if [ -s "$day_tmp/db.raw" ]; then
    cp "$day_tmp/db.raw" "$out_file"
  else
    printf '{"collected":false,"reason":"database returned no row"}\n' >"$out_file"
  fi
}

# Build the log reducer once in a temp script so raw lines never touch disk.
cat >"$day_tmp/reduce_logs.py" <<'PY'
import json, re, sys
from datetime import datetime, timezone

patterns_path, is_api_s, mode = sys.argv[1:4]
is_api = is_api_s == "1"

PREFIX_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s+(.*)$")
SECRET_RE = re.compile(
    r"(?i)(?:bearer\s+[A-Za-z0-9._~+/=-]+|"
    r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|"
    r"https?://\S+|"
    r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|"
    r"\b\d{1,3}(?:\.\d{1,3}){3}\b|"
    r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|"
    r"\b[A-Za-z0-9+/=_-]{24,}\b)"
)

def parse_ts(s):
    if not s or not isinstance(s, str):
        return None
    s = s.strip()
    if s.startswith("0001-01-01"):
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2}:\d{2})$", s)
    if m:
        s = m.group(1) + (m.group(2) or "")[:7] + m.group(3)
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)

def fmt_ts(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"

if mode == "first-ts":
    # Read only the timestamp of the first retained line in Docker's log file.
    first = None
    for raw in sys.stdin:
        line = raw.rstrip("\r\n")
        if not line:
            continue
        pm = PREFIX_RE.match(line)
        first = parse_ts(pm.group(1)) if pm else None
        if first is None:
            stripped = line.lstrip()
            if stripped.startswith("{") and stripped.endswith("}"):
                try:
                    first = parse_ts(json.loads(stripped).get("ts"))
                except ValueError:
                    first = None
        break
    print(fmt_ts(first) if first else "")
    raise SystemExit(0)

def sanitize_reason(text):
    if not isinstance(text, str):
        return ""
    cleaned = SECRET_RE.sub("[redacted]", text)
    cleaned = re.sub(r"[^A-Za-z0-9 :.,_/\-\[\]()]", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()[:80]

patterns = []
with open(patterns_path, "r", encoding="utf-8") as fh:
    for raw in fh:
        raw = raw.rstrip("\r\n")
        if not raw or raw.startswith("#"):
            continue
        parts = raw.split("\t")
        if len(parts) < 8:
            continue
        pid, cat, field, match_kind, pat, _kind, reason = parts[:7]
        compiled = re.compile(pat) if match_kind == "regex" else None
        patterns.append((pid, cat, field, match_kind, pat, reason, compiled))

table_refusals = {
    pat for (_, cat, field, match_kind, pat, _, _) in patterns
    if cat == "refusal" and field == "reason" and match_kind == "exact"
}

events, gaps = [], []
first_ts = last_ts = prev_ts = None
line_count = 0
http_refusals = {"401": 0, "403": 0}

for raw in sys.stdin:
    line = raw.rstrip("\r\n")
    if not line:
        continue
    line_count += 1
    docker_ts, body = None, line
    pm = PREFIX_RE.match(line)
    if pm:
        docker_ts, body = parse_ts(pm.group(1)), pm.group(2)

    obj = None
    stripped = body.lstrip()
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            parsed = json.loads(stripped)
            obj = parsed if isinstance(parsed, dict) else None
        except ValueError:
            obj = None

    ts = (parse_ts(obj.get("ts")) if obj else None) or docker_ts
    if ts is not None:
        if first_ts is None or ts < first_ts:
            first_ts = ts
        if last_ts is None or ts > last_ts:
            last_ts = ts
        if prev_ts is not None:
            gap_sec = int((ts - prev_ts).total_seconds())
            if gap_sec > 300:
                gaps.append({"fromTs": fmt_ts(prev_ts), "toTs": fmt_ts(ts), "seconds": gap_sec})
        if prev_ts is None or ts > prev_ts:
            prev_ts = ts

    msg = str(obj.get("msg", "")) if obj else ""
    reason_val = obj.get("reason") if obj else None
    error_val = obj.get("error") if obj else None

    if is_api and obj and msg == "request completed":
        st = obj.get("status")
        if st in (401, 403, "401", "403"):
            http_refusals[str(st)] += 1
        continue

    ts_out = fmt_ts(ts) if ts is not None else None
    if obj and msg in ("join refused", "API call refused"):
        raw_reason = reason_val if isinstance(reason_val, str) else ""
        # Write table text as-is; sanitize anything else. Judge classifies expected/fault/unknown.
        out_reason = raw_reason if raw_reason in table_refusals else (sanitize_reason(raw_reason) or "empty")
        events.append({"ts": ts_out, "category": "refusal", "reason": out_reason})
        continue
    if obj and msg == "join refused by the engine":
        raw_err = error_val if isinstance(error_val, str) else ""
        out_reason = raw_err if raw_err in table_refusals else (sanitize_reason(raw_err) or "engine error")
        events.append({"ts": ts_out, "category": "refusal", "reason": out_reason})
        continue

    for pid, cat, field, match_kind, pat, reason, compiled in patterns:
        if cat == "refusal":
            continue
        hay = msg if field == "msg" else (str(reason_val or "") if field == "reason" else (str(error_val or "") if field == "error" else body))
        if (hay == pat) if match_kind == "exact" else bool(compiled.search(hay)):
            events.append({"ts": ts_out, "category": cat, "patternId": pid, "reason": reason})
            break

print(json.dumps({
    "readable": True,
    "lineCount": line_count,
    "firstTs": fmt_ts(first_ts) if first_ts else None,
    "lastTs": fmt_ts(last_ts) if last_ts else None,
    "gaps": gaps,
    "events": events,
    "httpRefusals": http_refusals,
}, sort_keys=True))
PY

collect_one() {
  local name="$1" out_file="$2" is_api="${3:-0}"
  local insp_file="$day_tmp/${name}.inspect.json"
  local digest_file="$day_tmp/${name}.digests.json"
  local log_rc=0 oldest_ts=""

  if ! docker inspect "$name" >"$insp_file" 2>/dev/null; then
    CLEAN_NAME="$name" python3 -I - <<'PY' >"$out_file"
import json, os
print(json.dumps({"name": os.environ["CLEAN_NAME"], "present": False}))
PY
    return 0
  fi

  local img_id
  img_id="$(python3 -I - "$insp_file" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
item = data[0] if isinstance(data, list) and data else data
print(item.get("Image", "") if isinstance(item, dict) else "")
PY
)"
  if [ -n "$img_id" ]; then
    docker image inspect --format '{{json .RepoDigests}}' "$img_id" >"$digest_file" 2>/dev/null || printf '[]\n' >"$digest_file"
  else
    printf '[]\n' >"$digest_file"
  fi

  # Capture only the timestamp of the oldest retained line (no --since). SIGPIPE (141) is normal.
  set +e
  docker logs --timestamps "$name" 2>&1 \
    | python3 -I "$day_tmp/reduce_logs.py" "$patterns_file" "$is_api" first-ts >"$day_tmp/oldest.ts"
  local oldest_rcs=("${PIPESTATUS[@]}")
  if { [ "${oldest_rcs[0]:-1}" -eq 0 ] || [ "${oldest_rcs[0]:-1}" -eq 141 ]; } && [ "${oldest_rcs[1]:-1}" -eq 0 ]; then
    oldest_ts="$(tr -d '\r\n' <"$day_tmp/oldest.ts")"
  else
    oldest_ts=""
  fi
  docker logs --timestamps --since "$day_start" --until "$day_end" "$name" 2>&1 \
    | python3 -I "$day_tmp/reduce_logs.py" "$patterns_file" "$is_api" day >"$day_tmp/${name}.logs.json"
  local pipe_rcs=("${PIPESTATUS[@]}")
  set -e
  if [ "${pipe_rcs[0]:-1}" -ne 0 ] || [ "${pipe_rcs[1]:-1}" -ne 0 ]; then
    log_rc=1
  fi

  python3 -I - "$name" "$insp_file" "$digest_file" "$day_tmp/${name}.logs.json" "$log_rc" "$oldest_ts" <<'PY' >"$out_file"
import json, sys

name, insp_path, digest_path, logs_path, log_rc, oldest_ts = sys.argv[1:7]
data = json.load(open(insp_path, "r", encoding="utf-8"))
item = data[0] if isinstance(data, list) and data else data
state = item.get("State") or {}

try:
    repo_digests = json.load(open(digest_path, "r", encoding="utf-8"))
    if not isinstance(repo_digests, list):
        repo_digests = []
except Exception:
    repo_digests = []

digest = ""
for d in repo_digests:
    if isinstance(d, str) and "@sha256:" in d:
        digest = d.split("@", 1)[1]
        break
if not digest:
    digest = item.get("Image") or ""

if log_rc == "0":
    logs = json.load(open(logs_path, "r", encoding="utf-8"))
    logs["oldestTs"] = oldest_ts or None
else:
    logs = {
        "readable": False, "lineCount": 0, "oldestTs": None, "firstTs": None, "lastTs": None,
        "gaps": [], "events": [], "httpRefusals": {"401": 0, "403": 0},
    }

print(json.dumps({
    "name": name,
    "present": True,
    "imageDigest": digest,
    "status": state.get("Status") or "unknown",
    "running": bool(state.get("Running", False)),
    "restartCount": int(item.get("RestartCount") or 0),
    "exitCode": int(state.get("ExitCode") or 0),
    "oomKilled": bool(state.get("OOMKilled", False)),
    "createdAt": item.get("Created") or "",
    "startedAt": state.get("StartedAt") or "",
    "finishedAt": state.get("FinishedAt") or "",
    "logs": logs,
}, sort_keys=True))
PY
}

mkdir -p "$day_tmp/media"
for c in "${containers[@]}"; do collect_one "$c" "$day_tmp/media/${c}.json" 0; done
if [ -n "$api_container" ]; then
  collect_one "$api_container" "$day_tmp/api.json" 1
else
  printf 'null\n' >"$day_tmp/api.json"
fi
read_db_json

python3 -I - "$day" "$day_start" "$day_end" "$collected_at" "$day_tmp/media" "$day_tmp/api.json" "$day_tmp/db.json" "$deploy_state_dir" "$backups_dir" <<'PY' >"$day_tmp/day.json"
import json, os, re, sys
from datetime import datetime, timezone

day, day_start, day_end, collected_at, media_dir, api_path, db_path, state_dir, backups_dir = sys.argv[1:10]
SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")
DUMP_RE = re.compile(r"^pre-deploy-(\d{8}T\d{6}Z)-([0-9a-fA-F]{7,64})\.dump$")

def read_line(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.readline().strip()
    except OSError:
        return ""

media = [json.load(open(os.path.join(media_dir, fn), "r", encoding="utf-8")) for fn in sorted(os.listdir(media_dir)) if fn.endswith(".json")]
api_obj = json.load(open(api_path, "r", encoding="utf-8"))
db_obj = json.load(open(db_path, "r", encoding="utf-8"))

events = []
last_deploy_raw = read_line(os.path.join(state_dir, "last-deploy"))
if last_deploy_raw:
    parts = last_deploy_raw.split()
    if len(parts) >= 3 and SHA_RE.match(parts[1]) and parts[0].startswith(day):
        events.append({
            "source": "last-deploy",
            "ts": parts[0],
            "sha": parts[1],
            "status": parts[2],
            "mediaWaitTimeout": len(parts) >= 4 and parts[3] == "media-wait-timeout",
        })

if os.path.isdir(backups_dir):
    for fn in sorted(os.listdir(backups_dir)):
        m = DUMP_RE.match(fn)
        if not m:
            continue
        try:
            dt = datetime.strptime(m.group(1), "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        ts_s = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        if ts_s.startswith(day):
            events.append({"source": "pre-deploy-dump", "ts": ts_s, "sha": m.group(2), "status": "ok", "mediaWaitTimeout": False})

release_sha, release_mtime = "", None
release_path = os.path.join(state_dir, "release.env")
if os.path.isfile(release_path):
    try:
        for line in open(release_path, "r", encoding="utf-8"):
            line = line.strip()
            if line.startswith("ACHILLES_IMAGE_TAG=sha-"):
                cand = line[len("ACHILLES_IMAGE_TAG=sha-"):]
                release_sha = cand if SHA_RE.match(cand) else ""
                break
        release_mtime = datetime.fromtimestamp(os.stat(release_path).st_mtime, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except OSError:
        pass

cur_sha = read_line(os.path.join(state_dir, "current-sha"))
prev_sha = read_line(os.path.join(state_dir, "previous-sha"))
pinned_sha = read_line(os.path.join(state_dir, "pinned"))

print(json.dumps({
    "schemaVersion": 1,
    "date": day,
    "collectedAt": collected_at,
    "windowStart": day_start,
    "windowEnd": day_end,
    "mediaContainers": media,
    "apiContainer": api_obj,
    "database": db_obj,
    "deploys": {
        "releaseSha": release_sha,
        "releaseUpdatedAt": release_mtime,
        "currentSha": cur_sha if SHA_RE.match(cur_sha) else "",
        "previousSha": prev_sha if SHA_RE.match(prev_sha) else "",
        "pinnedSha": pinned_sha if SHA_RE.match(pinned_sha) else "",
        "events": events,
    },
}, indent=2, sort_keys=True))
PY

chmod 600 "$day_tmp/day.json"
mv -f "$day_tmp/day.json" "$day_dir/day.json"
printf 'clean-day-collect: wrote %s\n' "$day_dir/day.json"
