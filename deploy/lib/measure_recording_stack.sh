# Local capped stack setup and backup/restore verification for deploy/measure-recording.sh.
# Sourced, never executed directly.
# shellcheck shell=bash
# shellcheck disable=SC2034

host_port() { docker port "$1" "$2" | head -n1 | sed 's/.*://'; }

wait_until() {
  local desc="$1" timeout_s="$2"; shift 2
  local deadline=$((SECONDS + timeout_s))
  while ! "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || die "timed out waiting for $desc"
    sleep 1
  done
}

# The JWT rides stdin via curl -K - so it never appears in curl's argv (visible in ps).
room_ready() {
  local rc=0
  # The JWT and the header that carries it are built with xtrace off, whatever the caller does with stderr.
  stg_xtrace_off
  room_listed "$1" || rc=$?
  stg_xtrace_restore
  return "$rc"
}

room_listed() {
  local room="$1" jwt esc out
  jwt="$(python3 -B "$HELPER_PY" jwt --room "$room" 2>/dev/null)" || return 1
  [ -n "$jwt" ] || return 1
  esc="$(printf '%s' "$jwt" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  out="$(printf 'header = "Authorization: Bearer %s"\n' "$esc" | curl -fsS "${CA_ARGS[@]}" \
    -H "Content-Type: application/json" -d '{}' -K - \
    "${LIVEKIT_URL%/}/twirp/livekit.RoomService/ListRooms" 2>/dev/null)" || return 1
  [ -n "$out" ] || return 1
  printf '%s' "$out" | jq -e --arg r "$room" \
    '.rooms[]? | select(.name == $r and (.num_participants // 0) >= 1)' >/dev/null 2>&1
}

# A blind sleep raced room creation: StartRoomCompositeEgress got HTTP 404 "requested room
# does not exist". Poll ListRooms until the room has a participant, then let tracks publish.
wait_for_room() {
  local room="$1"
  wait_until "room ${room} participants" 30 room_ready "$room"
  sleep 3
}

# Docker reports ExitCode 0 while State.Running is still true, so a wait timeout must never
# read the exit code as success: still running after the wait is 124, never 0.
collect_loadtest() {
  local container_name="$1" out_file="$2" timeout_s="${3:-60}"
  local state running="" exit_code=""
  timeout "$timeout_s" docker wait "$container_name" >/dev/null 2>&1 || true
  state="$(docker inspect -f '{{.State.Running}} {{.State.ExitCode}}' "$container_name" 2>/dev/null || echo "true 1")"
  read -r running exit_code <<<"$state"
  if [ "$running" != "false" ]; then
    exit_code=124
  else
    case "$exit_code" in ''|*[!0-9]*) exit_code=1 ;; esac
  fi
  docker logs "$container_name" >"$out_file" 2>&1 || true
  printf '%s\n' "$exit_code"
}

write_local_configs() {
  local cfg="$WORKDIR/cfg"
  # The minted secrets and the files that carry them are written with xtrace off (lib.sh).
  stg_xtrace_off
  mkdir -p "$cfg"
  PG_PASS="$(rand_hex 16)"
  VK_PASS="$(rand_hex 24)"
  LIVEKIT_API_KEY="meas-$(rand_hex 8)"
  LIVEKIT_API_SECRET="$(rand_hex 24)"
  S3_ACCESS_KEY_ID="meas-ak-$(rand_hex 8)"
  S3_SECRET_ACCESS_KEY="$(rand_hex 24)"
  EGRESS_S3_AK="meas-eg-ak-$(rand_hex 8)"
  EGRESS_S3_SK="$(rand_hex 24)"
  S3_BUCKET="achilles-measure"
  export LIVEKIT_API_KEY LIVEKIT_API_SECRET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY EGRESS_S3_AK EGRESS_S3_SK

  (
    umask 077
    printf 'POSTGRES_USER=achilles\nPOSTGRES_DB=achilles\nPOSTGRES_PASSWORD=%s\nPGPASSWORD=%s\n' \
      "$PG_PASS" "$PG_PASS" >"$cfg/pg.env"
    printf 'REDISCLI_AUTH=%s\n' "$VK_PASS" >"$cfg/valkey.env"
    cat >"$cfg/seaweedfs-s3.json" <<EOF
{
  "identities": [
    {
      "name": "achilles-local",
      "credentials": [{"accessKey": "${S3_ACCESS_KEY_ID}", "secretKey": "${S3_SECRET_ACCESS_KEY}"}],
      "actions": ["Admin", "Read", "List", "Tagging", "Write"]
    },
    {
      "name": "achilles-local-egress",
      "credentials": [{"accessKey": "${EGRESS_S3_AK}", "secretKey": "${EGRESS_S3_SK}"}],
      "actions": ["Write:${S3_BUCKET}/egress/*"]
    }
  ]
}
EOF
    cat >"$cfg/valkey.conf" <<EOF
bind 0.0.0.0
port 6379
save ""
appendonly no
maxmemory 128mb
maxmemory-policy noeviction
requirepass ${VK_PASS}
EOF
    cat >"$cfg/livekit.yaml" <<EOF
port: 7880
prometheus_port: 6789
rtc:
  use_external_ip: false
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 50100
redis:
  address: valkey:6379
  password: ${VK_PASS}
keys:
  ${LIVEKIT_API_KEY}: ${LIVEKIT_API_SECRET}
webhook:
  api_key: ${LIVEKIT_API_KEY}
  urls:
    - http://api:8080/webhook
EOF
    cat >"$cfg/egress.yaml" <<EOF
api_key: ${LIVEKIT_API_KEY}
api_secret: ${LIVEKIT_API_SECRET}
ws_url: ws://livekit:7880
insecure: true
health_port: 9090
disallow_local_storage: true
video_encoder_threads: ${EGRESS_THREADS}
redis:
  address: valkey:6379
  password: ${VK_PASS}
storage:
  s3:
    access_key: ${EGRESS_S3_AK}
    secret: ${EGRESS_S3_SK}
    region: ${S3_REGION}
    endpoint: http://seaweedfs:8333
    bucket: ${S3_BUCKET}
    force_path_style: true
session_limits:
  file_output_max_duration: 4h
  file_output_max_size: 3758096384
cpu_cost:
  room_composite_cpu_cost: ${EGRESS_CPUS}
  web_cpu_cost: ${EGRESS_CPUS}
  memory_source: cgroup
  max_memory: ${EGRESS_MAX_MEM}
  memory_cost: 0
  memory_kill_grace_sec: 15
EOF
  )
  chmod 644 "$cfg/seaweedfs-s3.json" "$cfg/valkey.conf" "$cfg/livekit.yaml" "$cfg/egress.yaml"

  cat >"$cfg/api_server.pl" <<'PERL'
use strict;
use warnings;
use IO::Socket::INET;
$| = 1;
my $srv = IO::Socket::INET->new(
  LocalAddr => '0.0.0.0', LocalPort => 8080, Proto => 'tcp', Listen => 64, ReuseAddr => 1
) or die "listen failed: $!";
my $wh_file = "/tmp/webhooks.jsonl";
while (my $cli = $srv->accept()) {
  my $req = <$cli> // '';
  my $cl = 0;
  while (my $hdr = <$cli>) {
    last if $hdr =~ /^\r?\n$/;
    $cl = $1 if $hdr =~ /^Content-Length:\s*(\d+)/i;
  }
  my $body = '';
  if ($cl > 0) { read($cli, $body, $cl); }
  if ($req =~ m{^GET /ready}) {
    my $rc = system("psql -h postgres -U achilles -d achilles -tAc 'SELECT 1' >/dev/null 2>&1");
    if ($rc == 0) {
      print $cli "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"status\":\"ok\"}";
    } else {
      print $cli "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 17\r\nConnection: close\r\n\r\n{\"status\":\"fail\"}";
    }
  } elsif ($req =~ m{^POST /webhook}) {
    $body =~ s/\r?\n/ /g;
    if (open(my $fh, '>>', $wh_file)) { print $fh "$body\n"; close($fh); }
    print $cli "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
  } elsif ($req =~ m{^GET /webhooks}) {
    my $data = '';
    if (open(my $fh, '<', $wh_file)) { local $/; $data = <$fh> // ''; close($fh); }
    my $len = length($data);
    print $cli "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: $len\r\nConnection: close\r\n\r\n$data";
  } else {
    print $cli "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
  }
  close($cli);
}
PERL
  chmod 644 "$cfg/api_server.pl"
  stg_xtrace_restore
}

start_local_stack() {
  local cfg="$WORKDIR/cfg"
  # Swap stays off on purpose (--memory-swap equals --memory): exhaustion surfaces as an OOM kill, which stack_oom fails on.
  log "starting isolated local stack (${PREFIX}, cpuset=${STACK_CPUSET}, mem cap=${STACK_MEM_GB}GB)..."
  docker network create "$NET_NAME" >/dev/null

  docker run -d --name "${PREFIX}-postgres" --network "$NET_NAME" --network-alias postgres \
    --cpuset-cpus="$STACK_CPUSET" --memory="${PG_MEM_MB}m" --memory-swap="${PG_MEM_MB}m" \
    --env-file "$cfg/pg.env" "$IMG_POSTGRES" >/dev/null
  CONTAINERS_CREATED+=("${PREFIX}-postgres")

  docker run -d --name "${PREFIX}-valkey" --network "$NET_NAME" --network-alias valkey \
    --user 10004:10004 --cpuset-cpus="$STACK_CPUSET" --memory="${VK_MEM_MB}m" --memory-swap="${VK_MEM_MB}m" \
    --cap-drop ALL --security-opt no-new-privileges:true \
    -v "$cfg/valkey.conf:/etc/valkey/valkey.conf:ro" \
    "$IMG_VALKEY" valkey-server /etc/valkey/valkey.conf >/dev/null
  CONTAINERS_CREATED+=("${PREFIX}-valkey")

  docker run -d --name "${PREFIX}-seaweedfs" --network "$NET_NAME" --network-alias seaweedfs \
    --cpuset-cpus="$STACK_CPUSET" --memory="${SW_MEM_MB}m" --memory-swap="${SW_MEM_MB}m" \
    --cap-drop ALL --security-opt no-new-privileges:true \
    -p 127.0.0.1::8333 \
    -v "$cfg/seaweedfs-s3.json:/etc/seaweedfs/s3.json:ro" \
    "$IMG_SEAWEEDFS" server -s3 -s3.port=8333 -s3.config=/etc/seaweedfs/s3.json -dir=/data >/dev/null
  CONTAINERS_CREATED+=("${PREFIX}-seaweedfs")

  wait_until "postgres" 45 docker exec "${PREFIX}-postgres" pg_isready -h 127.0.0.1 -U achilles -d achilles
  docker exec "${PREFIX}-postgres" psql -U achilles -d achilles -c \
    "CREATE TABLE IF NOT EXISTS measure_probe (id serial PRIMARY KEY, created_at timestamptz DEFAULT now(), note text); INSERT INTO measure_probe (note) VALUES ('seed');" >/dev/null

  wait_until "valkey" 30 docker run --rm --network "$NET_NAME" --env-file "$cfg/valkey.env" "$IMG_VALKEY" valkey-cli -h valkey ping

  S3_PORT="$(host_port "${PREFIX}-seaweedfs" 8333/tcp)"
  S3_ENDPOINT="http://127.0.0.1:${S3_PORT}"
  wait_until "seaweedfs" 30 bash -c "code=\$(curl -sS -o /dev/null -w '%{http_code}' '${S3_ENDPOINT}/'); [ \"\$code\" = 200 ] || [ \"\$code\" = 403 ]"
  local s3_rc
  s3_rc="$(curl_s3_auth | curl -sS -o /dev/null -w '%{http_code}' -X PUT --aws-sigv4 "aws:amz:${S3_REGION}:s3" -K - "${S3_ENDPOINT}/${S3_BUCKET}")"
  [ "$s3_rc" = "200" ] || [ "$s3_rc" = "409" ] || die "failed to create S3 bucket ${S3_BUCKET} (HTTP ${s3_rc})"

  docker run -d --name "${PREFIX}-api" --network "$NET_NAME" --network-alias api \
    --cpuset-cpus="$STACK_CPUSET" --memory="${API_MEM_MB}m" --memory-swap="${API_MEM_MB}m" \
    -p 127.0.0.1::8080 --env-file "$cfg/pg.env" \
    -v "$cfg/api_server.pl:/usr/local/bin/api_server.pl:ro" \
    --entrypoint perl "$IMG_POSTGRES" /usr/local/bin/api_server.pl >/dev/null
  CONTAINERS_CREATED+=("${PREFIX}-api")
  API_PORT="$(host_port "${PREFIX}-api" 8080/tcp)"
  wait_until "api/webhook" 30 curl -fsS "http://127.0.0.1:${API_PORT}/ready"
  WEBHOOK_URL="http://127.0.0.1:${API_PORT}/webhooks"
  [ -n "$API_URL" ] || API_URL="http://127.0.0.1:${API_PORT}/ready"

  docker run -d --name "${PREFIX}-livekit" --network "$NET_NAME" --network-alias livekit \
    --cpuset-cpus="$STACK_CPUSET" --memory="${LK_MEM_MB}m" --memory-swap="${LK_MEM_MB}m" \
    --cap-drop ALL --security-opt no-new-privileges:true \
    -p 127.0.0.1::7880 -p 127.0.0.1::6789 \
    -v "$cfg/livekit.yaml:/etc/livekit/livekit.yaml:ro" \
    "$IMG_LIVEKIT" --config /etc/livekit/livekit.yaml >/dev/null
  CONTAINERS_CREATED+=("${PREFIX}-livekit")
  LK_PORT="$(host_port "${PREFIX}-livekit" 7880/tcp)"
  PROM_PORT="$(host_port "${PREFIX}-livekit" 6789/tcp)"
  LIVEKIT_URL="http://127.0.0.1:${LK_PORT}"
  PROM_URL="http://127.0.0.1:${PROM_PORT}/metrics"
  wait_until "livekit" 30 curl -fsS "${LIVEKIT_URL}/"

  local -a cap_args=()
  [ "$EGRESS_CAP_DROP" = "true" ] && cap_args=(--cap-drop ALL --security-opt no-new-privileges:true)
  docker run -d --name "${PREFIX}-egress" --network "$NET_NAME" --network-alias egress \
    --cpuset-cpus="$STACK_CPUSET" --cpus="$EGRESS_CPUS" --cpu-shares="$EGRESS_CPU_SHARES" \
    --memory="$EGRESS_MEM" --memory-swap="$EGRESS_MEM" --shm-size=512m \
    --stop-signal=SIGINT --stop-timeout 90 "${cap_args[@]}" \
    -p 127.0.0.1::9090 -e EGRESS_CONFIG_FILE=/etc/egress/egress.yaml \
    -v "$cfg/egress.yaml:/etc/egress/egress.yaml:ro" \
    "$IMG_EGRESS" >/dev/null
  CONTAINERS_CREATED+=("${PREFIX}-egress")
  EG_PORT="$(host_port "${PREFIX}-egress" 9090/tcp)"
  wait_until "egress" 45 curl -fsS "http://127.0.0.1:${EG_PORT}/"

  STACK_CONTAINERS="${PREFIX}-postgres,${PREFIX}-seaweedfs,${PREFIX}-valkey,${PREFIX}-livekit,${PREFIX}-egress,${PREFIX}-api"
  LIMITS_JSON="{\"${PREFIX}-postgres\":${PG_MEM_MB},\"${PREFIX}-seaweedfs\":${SW_MEM_MB},\"${PREFIX}-valkey\":${VK_MEM_MB},\"${PREFIX}-livekit\":${LK_MEM_MB},\"${PREFIX}-egress\":${EGRESS_MEM_MB},\"${PREFIX}-api\":${API_MEM_MB}}"
}

run_backup_check() {
  # Fail closed from the first line: only a successful pg_restore below writes "true".
  echo "false" >"$WORKDIR/backup_ok"; echo "0" >"$WORKDIR/backup_s"
  local dump_file="$WORKDIR/backup.dump" t0 t1
  t0="$(python3 -B -c 'import time; print(time.monotonic())')"
  # The rows of meeting_recording_log_keys stay out, as in the staging backup.
  if ! docker exec "${PREFIX}-postgres" pg_dump -Fc --exclude-table-data=public.meeting_recording_log_keys \
    -U achilles -d achilles >"$dump_file" 2>/dev/null; then
    echo "false" >"$WORKDIR/backup_ok"; echo "0" >"$WORKDIR/backup_s"; return 1
  fi
  docker rm -fv "${PREFIX}-restore-test" >/dev/null 2>&1 || true
  if ! docker run -d --name "${PREFIX}-restore-test" --network none \
    -e POSTGRES_USER=achilles -e POSTGRES_DB=achilles -e POSTGRES_HOST_AUTH_METHOD=trust \
    "$IMG_POSTGRES" >/dev/null; then
    echo "false" >"$WORKDIR/backup_ok"; echo "0" >"$WORKDIR/backup_s"; return 1
  fi
  local deadline=$((SECONDS + 45))
  until docker exec "${PREFIX}-restore-test" pg_isready -h 127.0.0.1 -U achilles -d achilles >/dev/null 2>&1 \
    && docker exec "${PREFIX}-restore-test" psql -h 127.0.0.1 -U achilles -d achilles -c "SELECT 1" >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      docker rm -fv "${PREFIX}-restore-test" >/dev/null 2>&1 || true
      echo "false" >"$WORKDIR/backup_ok"; echo "0" >"$WORKDIR/backup_s"; return 1
    fi
    sleep 1
  done
  if docker exec -i "${PREFIX}-restore-test" pg_restore --exit-on-error --single-transaction --no-owner -U achilles -d achilles <"$dump_file" >/dev/null 2>&1; then
    echo "true" >"$WORKDIR/backup_ok"
  else
    echo "false" >"$WORKDIR/backup_ok"
  fi
  docker rm -fv "${PREFIX}-restore-test" >/dev/null 2>&1 || true
  t1="$(python3 -B -c 'import time; print(time.monotonic())')"
  python3 -B -c "print(f'{${t1} - ${t0}:.3f}')" >"$WORKDIR/backup_s"
}

# The screen share is a Unix socket served by the host, not a file in the container: `lk room join`
# unpublishes a file track after its 20 s of video, but a stream from a socket runs until stopped.
# A join that exits non-zero while the run is live is counted in screen_sharer_errors, never swallowed.
run_screen_sharer() {
  local room="$1"; shift
  local -a net_args=("$@")
  echo "0" >"$WORKDIR/screen_sharer_errors"
  (
    while [ ! -f "$STOP_FILE" ]; do
      sharer_rc=0
      docker run --rm --name "${PREFIX}-room1-screen" "${net_args[@]}" \
        --cpuset-cpus="$LOAD_CPUSET" --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges:true \
        --env-file "$WORKDIR/lk-cli.env" -v "$WORKDIR/media:/media" "${CA_DOCKER_ARGS[@]}" \
        "$IMG_LK_CLI" room join --identity screen-sharer \
        --publish h264:///media/screen.sock --fps "$FPS" --publish /media/tone.ogg "$room" >/dev/null 2>&1 || sharer_rc=$?
      if [ "$sharer_rc" -ne 0 ] && [ ! -f "$STOP_FILE" ]; then
        prev_errors="$(cat "$WORKDIR/screen_sharer_errors" 2>/dev/null || echo 0)"
        case "$prev_errors" in ''|*[!0-9]*) prev_errors=0 ;; esac
        echo "$((prev_errors + 1))" >"$WORKDIR/screen_sharer_errors"
      fi
      [ -f "$STOP_FILE" ] && break
      sleep 1
    done
  ) &
  BG_PIDS+=("$!")
}

generate_media() {
  local media_dir="$WORKDIR/media"
  mkdir -p "$media_dir"; chmod 755 "$media_dir"
  log "generating synthetic 1080p scrolling screen-share and continuous Opus tone..."
  if ! ffmpeg -nostdin -hide_banner -loglevel error -y \
    -f lavfi -i "testsrc2=size=1920x1080:rate=${FPS}:duration=20" \
    -vf "drawgrid=w=120:h=120:t=2:c=white@0.4,scroll=v=0.01,drawtext=text='FRAME %{frame_num}':x=40:y=40:fontsize=48:fontcolor=white:box=1:boxcolor=black@0.6" \
    -c:v libx264 -preset ultrafast -profile:v baseline -pix_fmt yuv420p -g "$((FPS * 2))" -keyint_min "$((FPS * 2))" -sc_threshold 0 \
    -bsf:v h264_mp4toannexb -f h264 "$media_dir/screen.h264" 2>/dev/null; then
    ffmpeg -nostdin -hide_banner -loglevel error -y \
      -f lavfi -i "testsrc2=size=1920x1080:rate=${FPS}:duration=20" \
      -vf "drawgrid=w=120:h=120:t=2:c=white@0.4,scroll=v=0.01" \
      -c:v libx264 -preset ultrafast -profile:v baseline -pix_fmt yuv420p -g "$((FPS * 2))" -keyint_min "$((FPS * 2))" -sc_threshold 0 \
      -bsf:v h264_mp4toannexb -f h264 "$media_dir/screen.h264"
  fi
  local tone_dur=$((DURATION_SEC + 60))
  [ "$tone_dur" -gt 3900 ] && tone_dur=3900
  ffmpeg -nostdin -hide_banner -loglevel error -y \
    -f lavfi -i "sine=f=440:r=48000:d=${tone_dur}" \
    -c:a libopus -b:a 64k -vbr off "$media_dir/tone.ogg"
  chmod 644 "$media_dir/screen.h264" "$media_dir/tone.ogg"
}

run_s3_verify_and_hash() {
  local obj_url="$1" mp4_out="$2" hdr_file="$WORKDIR/range_headers.txt" t0 t1
  curl_s3_auth | curl -sS -D "$hdr_file" -o /dev/null -H "Range: bytes=0-65535" "${CA_ARGS[@]}" \
    --aws-sigv4 "aws:amz:${S3_REGION}:s3" -K - "$obj_url"
  if grep -qE '^HTTP/[0-9.]+ 206 ' "$hdr_file"; then echo "true" >"$WORKDIR/range_206"; else echo "false" >"$WORKDIR/range_206"; fi
  t0="$(python3 -B -c 'import time; print(time.monotonic())')"
  curl_s3_auth | curl -fsS "${CA_ARGS[@]}" --aws-sigv4 "aws:amz:${S3_REGION}:s3" -K - "$obj_url" \
    | tee "$mp4_out" | sha256sum | awk '{print $1}' >"$WORKDIR/mp4_sha256"
  t1="$(python3 -B -c 'import time; print(time.monotonic())')"
  python3 -B -c "print(f'{${t1} - ${t0}:.3f}')" >"$WORKDIR/hash_s"
}
