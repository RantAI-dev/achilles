#!/usr/bin/env bash
# The choice between LiveKit and our own media server on staging: the setting, the switch
# (media-server.sh) with everything that can go wrong in it, and deploy.sh and rollback.sh, which
# follow the setting. Runs without Docker, against a fake that remembers which containers run.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
BIN="$REPO_ROOT/deploy/staging/bin"
FAKEBIN="$REPO_ROOT/deploy/staging/tests/fakebin/fake"
ORIG_PATH="$PATH"

failures=0; passed=0; case_name=""; case_ok=1
fail() { echo "FAIL [$case_name] line ${BASH_LINENO[-2]}: $*"; failures=$((failures + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=1 ACHILLES_MEDIA_SERVER_WAIT_SECONDS=0
  ENV_FILE="$T/etc/staging.env"
  mkdir -p "$FAKE_DIR" "$T/bin" "$T/etc" "$T/home/repo/deploy/staging" "$T/home/repo/.git" "$T/home/state"
  : >"$FAKE_DIR/log"
  printf '%s\n' ACHILLES_STAGING_HOST=192.0.2.10 ACHILLES_LIVEKIT_API_KEY=APIkey \
    ACHILLES_LIVEKIT_API_SECRET=0123456789abcdef0123456789abcdef \
    ACHILLES_S3_ENDPOINT=https://s3.example ACHILLES_MEDIA_IMAGE=achilles-media:local >"$ENV_FILE"
  printf 'ACHILLES_IMAGE_TAG=sha-x\n' >"$T/home/state/release.env"
  printf 'services:\n  livekit:\n  media:\n' >"$T/home/repo/deploy/staging/compose.yaml"
  echo sha256:own >"$FAKE_DIR/image-id"
  cat >"$T/bin/curl" <<'FAKE'
#!/usr/bin/env bash
cat >/dev/null
echo "curl ${*: -1}" >>"$FAKE_DIR/log"
case "${*: -1}" in
  */ListRooms) [ ! -f "$FAKE_DIR/rooms-fail" ] || exit 22; cat "$FAKE_DIR/rooms" 2>/dev/null || echo '{}' ;;
  # Our own server answers 501 to every Egress call.
  */ListEgress) [ -f "$FAKE_DIR/state-media" ] && exit 22; echo '{}' ;;
esac
FAKE
  cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# A container is a file state-<service> with "running health restarting"; its id is cid-<service>.
a=" $* "
log() { printf '%s\n' "$*" >>"$FAKE_DIR/log"; }
flag() { [ -f "$FAKE_DIR/$1" ]; }
# A signal to the script's process group while this call is under way, as Ctrl-C sends it. Without a
# group of its own this process dies with it.
interrupt() {
  local sig
  flag "signal-$1" || return 0
  sig="$(cat "$FAKE_DIR/signal-$1")"
  rm -f "$FAKE_DIR/signal-$1"
  kill -s "${sig:-INT}" -- "-$(cat "$FAKE_DIR/pgid")"
  sleep 0.3
}
case "$1" in
  ps)
    ! flag ps-fail || exit 1
    svc="$(grep -oE 'compose\.service=[a-z-]+' <<<"$a" | cut -d= -f2)"
    if [[ "$a" == *"project=achilles-staging "* ]] && flag "state-$svc"; then
      read -r running _ <"$FAKE_DIR/state-$svc"
      [[ "$a" == *" -q "* && "$running" != true ]] || echo "cid-$svc"
    fi ;;
  inspect)
    svc="${*: -1}"; svc="${svc#cid-}"
    case "$a" in
      *State.Running*)
        interrupt "wait-$svc"
        ! flag inspect-fail || [[ "$svc" != *"$(cat "$FAKE_DIR/inspect-fail")" ]] || exit 1
        cat "$FAKE_DIR/state-$svc"
        # A server that needs a moment: healthy from the second look on.
        ! flag "slow-$svc" || echo 'true healthy false' >"$FAKE_DIR/state-$svc" ;;
      *IPAddress*) echo 10.203.71.11 ;;
      *config-hash*) cat "$FAKE_DIR/hash-$svc" ;;
      *"{{.Image}}"*) cat "$FAKE_DIR/runs-image" ;;
    esac ;;
  image) flag image-missing && exit 1; cat "$FAKE_DIR/image-id" ;;
  compose)
    profiles="$(grep -oE -- '--profile [a-z]+' <<<"$a" | cut -d' ' -f2 | tr '\n' ',')"
    svc="${*: -1}"
    case "$a" in
      *" config --services "*)
        printf 'server\ncaddy\n'
        [[ "$profiles" != *livekit,* ]] || echo livekit
        [[ "$profiles" != *media,* ]] || echo media ;;
      *" config --hash "*) echo "$svc $(cat "$FAKE_DIR/target-hash")" ;;
      *" config "*) log "config $profiles" ;;
      *" logs "*) echo "log line of $svc" ;;
      *" stop "*)
        log "stop $svc"
        interrupt "stop-$svc"
        flag "stop-fails-$svc" || echo 'false unhealthy false' >"$FAKE_DIR/state-$svc"
        log "stopped $svc" ;;
      *" rm -sf "*) log "rm $svc"; rm -f "$FAKE_DIR/state-$svc" ;;
      *" up "*)
        if [ "$svc" != livekit ] && [ "$svc" != media ]; then log "up-stack $profiles"; exit 0; fi
        [[ "$a" == *" --no-deps "* ]] || log "up with dependencies"
        log "up $svc"
        interrupt "up-$svc"
        other=media; [ "$svc" = livekit ] || other=livekit
        if flag "state-$other" && grep -q '^true' "$FAKE_DIR/state-$other"; then
          log "two media servers"; echo "Address already in use"; exit 1
        fi
        flag "up-fails-$svc" && { echo "up of $svc failed"; exit 1; }
        cat "$FAKE_DIR/becomes-$svc" >"$FAKE_DIR/state-$svc" 2>/dev/null \
          || echo 'true healthy false' >"$FAKE_DIR/state-$svc"
        log "started $svc" ;;
    esac ;;
esac
exit 0
FAKE
  chmod +x "$T/bin/docker" "$T/bin/curl"
  export PATH="$T/bin:$ORIG_PATH"
}
teardown() {
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  export PATH="$ORIG_PATH"
  rm -rf "$T"
}

setting() { sed -i '/^ACHILLES_MEDIA_SERVER=/d' "$ENV_FILE"; printf 'ACHILLES_MEDIA_SERVER=%s\n' "$1" >>"$ENV_FILE"; }
runs() { echo 'true healthy false' >"$FAKE_DIR/state-$1"; }
flag() { printf '%s' "${2:-}" >"$FAKE_DIR/$1"; }
unflag() { rm -f "$FAKE_DIR/$1"; }
# The script gets its own process group, with the signals as a terminal would leave them.
run() {
  : >"$FAKE_DIR/log"
  # shellcheck disable=SC2016 # expanded by the inner bash
  setsid bash -c 'echo $$ >"$FAKE_DIR/pgid"; exec env --default-signal=INT,PIPE bash "$@"' - "$BIN/$1" "${@:2}" \
    >"$T/out" 2>&1
  echo $? >"$T/rc"
}
lib() { : >"$FAKE_DIR/log"; bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; $1" >"$T/out" 2>&1; echo $? >"$T/rc"; }
events() { tr '\n' '|' <"$FAKE_DIR/log"; }
expect_rc() { [ "$(cat "$T/rc")" = "$1" ] || fail "exit $(cat "$T/rc"), want $1; out: $(tail -n 5 "$T/out")"; }
logged() { grep -qx -- "$1" "$FAKE_DIR/log" || fail "missing '$1' in: $(events)"; }
not_logged() { ! grep -qE -- "$1" "$FAKE_DIR/log" || fail "unexpected '$1' in: $(events)"; }
before() {
  local i j
  i="$(grep -nx -- "$1" "$FAKE_DIR/log" | head -n1 | cut -d: -f1)"
  j="$(grep -nx -- "$2" "$FAKE_DIR/log" | tail -n1 | cut -d: -f1)"
  [ -n "$i" ] && [ -n "$j" ] && [ "$i" -lt "$j" ] || fail "want '$1' before '$2' in: $(events)"
}
says() { grep -qF -- "$1" "$T/out" || fail "output lacks '$1': $(cat "$T/out")"; }
last() { grep -qF -- "$1" <<<"$(tail -n 1 "$T/out")" || fail "last line lacks '$1': $(tail -n 1 "$T/out")"; }
nothing_touched() { not_logged '^(stop|up|rm|started)'; }
env_is() { cmp -s "$1" "$ENV_FILE" || fail "staging.env changed: $(diff "$1" "$ENV_FILE" | tr '\n' '|')"; }
only_runs() { # the service that runs, or none
  local s
  for s in livekit media; do
    if [ "$s" = "$1" ]; then grep -q '^true' "$FAKE_DIR/state-$s" 2>/dev/null || fail "$s does not run: $(events)"
    else ! grep -q '^true' "$FAKE_DIR/state-$s" 2>/dev/null || fail "$s runs: $(events)"; fi
  done
}

# --- the setting --------------------------------------------------------------------------------

setup "the setting picks one profile, and never both"
lib 'stg_compose config'; logged "config livekit,"
setting livekit; lib 'stg_compose config'; logged "config livekit,"
setting achilles; lib 'stg_compose config'; logged "config media,"
printf 'ACHILLES_LIVEKIT_EGRESS_ENABLED=true\n' >>"$ENV_FILE"
lib 'stg_compose config'; logged "config media,"
setting livekit; lib 'stg_compose config'; logged "config livekit,egress,"
setting other; lib 'stg_compose config'; logged "config "
teardown

setup "an invalid setting is refused before anything is touched"
runs livekit; setting Achilles; cp "$ENV_FILE" "$T/env"
for call in "deploy.sh" "deploy.sh --reconcile" "rollback.sh aaaaaaa" "recreate-network.sh" \
  "media-server.sh use achilles" "media-server.sh use livekit"; do
  # shellcheck disable=SC2086 # the arguments are words
  run $call; expect_rc 1
  says "invalid ACHILLES_MEDIA_SERVER in $ENV_FILE: expected empty, livekit, or achilles"
  nothing_touched; only_runs livekit
done
echo FAKEDUMP >"$T/dump"
run restore.sh "$T/dump"; expect_rc 1; says "invalid ACHILLES_MEDIA_SERVER"; nothing_touched
run install.sh --dry-run; expect_rc 1; says "invalid ACHILLES_MEDIA_SERVER"
lib 'stg_up -d --wait'; expect_rc 1; nothing_touched
env_is "$T/env"
teardown

setup "our own server together with Egress is refused, with what to do"
runs livekit; printf 'ACHILLES_LIVEKIT_EGRESS_ENABLED=true\n' >>"$ENV_FILE"; cp "$ENV_FILE" "$T/env"
run media-server.sh use achilles; expect_rc 1
says "Turn Egress off"; nothing_touched; env_is "$T/env"; last "livekit runs and is healthy"
setting achilles
for call in "deploy.sh" "rollback.sh aaaaaaa" "install.sh --dry-run"; do
  # shellcheck disable=SC2086 # the arguments are words
  run $call; expect_rc 1; says "Turn Egress off"; says "media-server.sh use livekit"; nothing_touched
done
# The way out works, although our server cannot answer the question for Egress jobs.
unflag state-livekit; runs media
run media-server.sh use livekit; expect_rc 0; only_runs livekit
teardown

setup "the image has to be on the host before anything is touched"
runs livekit; cp "$ENV_FILE" "$T/env"
flag image-missing
run media-server.sh use achilles; expect_rc 1
says "media server image achilles-media:local is not loaded locally; load it with docker load"
nothing_touched; env_is "$T/env"; last "livekit runs and is healthy"
sed -i '/^ACHILLES_MEDIA_IMAGE=/d' "$ENV_FILE"
run media-server.sh use achilles; expect_rc 1; says "ACHILLES_MEDIA_IMAGE is not set in $ENV_FILE"; nothing_touched
setting achilles
for call in "deploy.sh" "deploy.sh --reconcile" "rollback.sh aaaaaaa"; do
  # shellcheck disable=SC2086 # the arguments are words
  run $call; expect_rc 1; says "ACHILLES_MEDIA_IMAGE is not set in $ENV_FILE"; nothing_touched
done
# LiveKit needs no image of ours.
setting livekit; lib 'stg_check_media_image'; expect_rc 0
teardown

# --- the switch ---------------------------------------------------------------------------------

setup "the switch there and back"
runs livekit; cp "$ENV_FILE" "$T/env"; chmod 640 "$ENV_FILE"
run media-server.sh use achilles; expect_rc 0
before "stopped livekit" "up media"; only_runs media; not_logged "two media servers|with dependencies"
last "switched to achilles; achilles runs and is healthy; staging.env chooses achilles"
{ cat "$T/env"; echo ACHILLES_MEDIA_SERVER=achilles; } >"$T/want"; env_is "$T/want"
[ "$(stat -c %a "$ENV_FILE")" = 640 ] || fail "staging.env mode is $(stat -c %a "$ENV_FILE")"
run media-server.sh use achilles; expect_rc 0; nothing_touched; last "nothing was changed; achilles runs and is healthy"
run media-server.sh use livekit; expect_rc 0
before "stopped media" "up livekit"; only_runs livekit
last "switched to livekit; livekit runs and is healthy; staging.env chooses livekit"
{ cat "$T/env"; echo ACHILLES_MEDIA_SERVER=livekit; } >"$T/want"; env_is "$T/want"
teardown

setup "a new server gets time to become healthy"
runs livekit; echo 'true starting false' >"$FAKE_DIR/becomes-media"; flag slow-media
ACHILLES_MEDIA_SERVER_WAIT_SECONDS=5 run media-server.sh use achilles; expect_rc 0; only_runs media
teardown

setup "the setting is replaced in its place, and a file without a last newline stays whole"
runs livekit
printf 'A=1\nACHILLES_MEDIA_SERVER=\nACHILLES_MEDIA_IMAGE=x\nACHILLES_LIVEKIT_API_KEY=k\nACHILLES_MEDIA_SERVER=livekit\nACHILLES_LIVEKIT_API_SECRET=s\nZ=a b\\n&' >"$ENV_FILE"
run media-server.sh use achilles; expect_rc 0
printf 'A=1\nACHILLES_MEDIA_SERVER=achilles\nACHILLES_MEDIA_IMAGE=x\nACHILLES_LIVEKIT_API_KEY=k\nACHILLES_LIVEKIT_API_SECRET=s\nZ=a b\\n&\n' >"$T/want"
env_is "$T/want"
teardown

setup "a switch is refused while people meet, or when that cannot be read"
runs livekit; cp "$ENV_FILE" "$T/env"
echo '{"rooms":[{"num_participants":2}]}' >"$FAKE_DIR/rooms"
run media-server.sh use achilles; expect_rc 1; nothing_touched; env_is "$T/env"
last "a meeting or a recording is under way (2 live media sessions); nothing was changed; livekit runs and is healthy"
flag rooms-fail
run media-server.sh use achilles; expect_rc 1; nothing_touched; env_is "$T/env"; last "could not tell whether a meeting"
unflag state-livekit; runs media; setting achilles; unflag rooms-fail
run media-server.sh use livekit; expect_rc 1; nothing_touched; last "2 live media sessions"; last "achilles runs and is healthy"
teardown

setup "the switch takes the deploy lock"
runs livekit; exec 8>"$T/lock"; flock 8
run media-server.sh use achilles; expect_rc 1; nothing_touched
says "timed out waiting for $T/lock"; last "nothing was changed; livekit runs and is healthy"
exec 8>&-
teardown

setup "a new server that does not get healthy: the old one runs again and the setting stays"
cp "$ENV_FILE" "$T/env"
for bad in 'true starting false' 'true unhealthy false' 'true starting true' 'false none true'; do
  rm -f "$FAKE_DIR"/state-*; runs livekit; echo "$bad" >"$FAKE_DIR/becomes-media"
  run media-server.sh use achilles; expect_rc 1
  says "achilles: log line of media"; before "started media" "started livekit"; only_runs livekit; env_is "$T/env"
  last "achilles did not get healthy; went back to livekit; livekit runs and is healthy; staging.env chooses livekit"
done
rm -f "$FAKE_DIR"/state-*; runs livekit; flag up-fails-media
run media-server.sh use achilles; expect_rc 1; says "up of media failed"; only_runs livekit; env_is "$T/env"
last "achilles did not start; went back to livekit; livekit runs"
teardown

setup "the last line is true when the way back fails too, or Docker does not answer"
runs livekit; flag up-fails-media; flag up-fails-livekit
run media-server.sh use achilles; expect_rc 1
last "livekit did not get healthy again; no media server runs, livekit is stopped and achilles is absent"
unflag up-fails-livekit; echo 'true starting false' >"$FAKE_DIR/becomes-livekit"; runs livekit
run media-server.sh use achilles; expect_rc 1
last "livekit did not get healthy again; livekit runs but is not healthy yet"
runs livekit; flag inspect-fail
run media-server.sh use achilles; expect_rc 1; nothing_touched; last "it is not known which media server runs, look with"
# Only the state of a stopped container of the new server cannot be read.
echo 'false none false' >"$FAKE_DIR/state-media"; flag inspect-fail media
run media-server.sh use achilles; expect_rc 1; nothing_touched; last "Docker did not say what runs; nothing was changed"
unflag inspect-fail; flag ps-fail
run media-server.sh use achilles; expect_rc 1; nothing_touched; last "it is not known which media server runs, look with"
teardown

setup "an old server that does not stop is not said to be gone"
runs livekit; flag stop-fails-livekit; cp "$ENV_FILE" "$T/env"
run media-server.sh use achilles; expect_rc 1
not_logged "up media"; env_is "$T/env"; last "could not stop livekit"; last "livekit runs and is healthy"
teardown

setup "a setting that cannot be written turns the switch back"
runs livekit; cp "$ENV_FILE" "$T/env"
cat >"$T/bin/mv" <<'FAKE'
#!/usr/bin/env bash
case "${*: -1}" in */staging.env) exit 1 ;; esac
exec /bin/mv "$@"
FAKE
chmod +x "$T/bin/mv"
run media-server.sh use achilles; expect_rc 1; only_runs livekit; env_is "$T/env"
last "could not write $ENV_FILE; went back to livekit; livekit runs and is healthy; staging.env chooses livekit"
[ ! -e "$ENV_FILE.tmp" ] || fail "a copy of the secrets was left behind"
teardown

setup "a signal at any moment leaves the old server running and says so"
cp "$ENV_FILE" "$T/env"
for sig in INT TERM HUP; do
  for at in stop-livekit up-media wait-media; do
    rm -f "$FAKE_DIR"/state-* "$FAKE_DIR"/signal-*; runs livekit
    echo 'true starting false' >"$FAKE_DIR/becomes-media"
    echo "$sig" >"$FAKE_DIR/signal-$at"
    run media-server.sh use achilles; expect_rc 1
    logged "stopped livekit"; only_runs livekit; not_logged "two media servers"; env_is "$T/env"
    last "interrupted; went back to livekit; livekit runs and is healthy; staging.env chooses livekit"
  done
  # Before the first change: while the state is read.
  rm -f "$FAKE_DIR"/state-*; runs livekit; echo "$sig" >"$FAKE_DIR/signal-wait-livekit"
  run media-server.sh use achilles; expect_rc 1; nothing_touched; env_is "$T/env"
  last "interrupted; nothing was changed; livekit runs and is healthy"
done
# A second one, during the way back.
rm -f "$FAKE_DIR"/state-*; runs livekit; echo INT >"$FAKE_DIR/signal-up-media"; echo INT >"$FAKE_DIR/signal-up-livekit"
run media-server.sh use achilles; expect_rc 1; only_runs livekit; last "went back to livekit; livekit runs and is healthy"
teardown

setup "a signal while the setting is written comes too late to turn the switch back"
runs livekit
cat >"$T/bin/mv" <<'FAKE'
#!/usr/bin/env bash
kill -s INT -- "-$(cat "$FAKE_DIR/pgid")"
/bin/mv "$@"
sleep 0.3
FAKE
chmod +x "$T/bin/mv"
run media-server.sh use achilles; expect_rc 0; only_runs media
last "switched to achilles; achilles runs and is healthy; staging.env chooses achilles"
teardown

setup "a log that cannot be written does not end the way back"
runs livekit; flag up-fails-media; : >"$FAKE_DIR/log"
exec 7> >(:); wait "$!"
bash "$BIN/media-server.sh" use achilles >&7 2>&1; echo $? >"$T/rc"
exec 7>&-
expect_rc 1; only_runs livekit
teardown

setup "a broken server is replaced, and a leftover one is stopped"
# Our server restarts all the time: nobody can be in a meeting on it.
setting achilles; echo 'true starting true' >"$FAKE_DIR/state-media"
run media-server.sh use livekit; expect_rc 0; only_runs livekit; last "switched to livekit"
# The machine went down after the start of ours and before the setting was written.
rm -f "$FAKE_DIR"/state-*; setting livekit; runs media
run media-server.sh use livekit; expect_rc 0; before "stopped media" "up livekit"; only_runs livekit
# The chosen server is ill and nothing else ran: it gets a fresh start, and no other one appears.
rm -f "$FAKE_DIR"/state-*; setting achilles; echo 'true unhealthy false' >"$FAKE_DIR/state-media"
run media-server.sh use achilles; expect_rc 0; before "stopped media" "started media"
echo 'true unhealthy false' | tee "$FAKE_DIR/state-media" >"$FAKE_DIR/becomes-media"
run media-server.sh use achilles; expect_rc 1; not_logged "up livekit"; last "achilles runs but is unhealthy"
teardown

setup "status reads and changes nothing"
runs livekit; setting livekit
run media-server.sh status; expect_rc 0; nothing_touched
[ "$(cat "$T/out")" = "$(printf '%s\n' setting=livekit livekit=healthy achilles=absent sessions=0 \
  'livekit runs and is healthy; staging.env chooses livekit')" ] || fail "status: $(cat "$T/out")"
echo 'true healthy true' >"$FAKE_DIR/state-livekit"
run media-server.sh status; says livekit=restarting; last "no media server runs, livekit is restarting"
flag inspect-fail; run media-server.sh status; expect_rc 1; last "it is not known which media server runs"
unflag inspect-fail; setting nonsense; run media-server.sh status; expect_rc 1; says setting=invalid
for bad in "" "use" "use other" "status now" "use livekit now"; do
  # shellcheck disable=SC2086 # the arguments are words
  run media-server.sh $bad; expect_rc 2; nothing_touched
done
teardown

# --- deploy and rollback ------------------------------------------------------------------------

setup "an up of the whole stack removes the other media server first, an up of one service does not"
runs livekit; lib 'stg_up -d --wait --remove-orphans'; expect_rc 0
not_logged '^rm'; logged "up-stack livekit,"
setting achilles; lib 'stg_up -d --wait server'; not_logged '^rm'
lib 'stg_up -d --wait --remove-orphans'; expect_rc 0; before "rm livekit" "up-stack media,"
runs media; setting livekit; lib 'stg_up -d --wait'; before "rm media" "up-stack livekit,"
# Docker does not answer: no up, which could end with neither.
flag ps-fail; lib 'stg_up -d --wait'; expect_rc 1; not_logged up-stack; unflag ps-fail
# A checkout without our service would start LiveKit next to ours.
setting achilles; printf 'services:\n  livekit:\n' >"$T/home/repo/deploy/staging/compose.yaml"
lib 'stg_up -d --wait'; expect_rc 1; not_logged 'up-stack|^rm'; says "has no media service"
teardown

setup "people on our own server count, whatever staging.env says"
runs media; echo '{"rooms":[{"num_participants":3}]}' >"$FAKE_DIR/rooms"
for s in achilles livekit; do
  setting "$s"; lib stg_live_media_sessions; [ "$(cat "$T/out")" = 3 ] || fail "sessions with $s: $(cat "$T/out")"
done
flag rooms-fail; lib stg_live_media_sessions; [ "$(cat "$T/out")" = unknown ] || fail "sessions: $(cat "$T/out")"
teardown

setup "a changed media service, or a new image under the same tag, counts as changing"
git -C "$T/home/repo" init -q
git -C "$T/home/repo" add -A
git -C "$T/home/repo" -c user.name=t -c user.email=t@example.com -c core.hooksPath=/dev/null commit -qm x
runs media; setting achilles
echo h1 | tee "$FAKE_DIR/hash-media" >"$FAKE_DIR/target-hash"; echo sha256:own >"$FAKE_DIR/runs-image"
lib 'stg_media_services_changing HEAD'; [ ! -s "$T/out" ] || fail "changing: $(cat "$T/out")"
echo sha256:older >"$FAKE_DIR/runs-image"
lib 'stg_media_services_changing HEAD'; [ "$(cat "$T/out")" = media ] || fail "image: $(cat "$T/out")"
echo sha256:own >"$FAKE_DIR/runs-image"; echo h2 >"$FAKE_DIR/target-hash"
lib 'stg_media_services_changing HEAD'; [ "$(cat "$T/out")" = media ] || fail "hash: $(cat "$T/out")"
echo h1 >"$FAKE_DIR/target-hash"; setting livekit
lib 'stg_media_services_changing HEAD'; [ "$(cat "$T/out")" = media ] || fail "setting: $(cat "$T/out")"
teardown

# The same fake commands as the tests in deploy/staging/tests, for a whole deploy and rollback.
stack_setup() {
  local n real
  setup "$1"
  for n in docker git curl id grep date sed awk cat mv jq python3; do
    real="$(PATH="$ORIG_PATH" command -v "$n")"
    export "FAKE_REAL_${n^^}=$real"
    ln -sf "$FAKEBIN" "$T/bin/$n"
  done
  # The shared fake does not know our image.
  mkdir "$T/shared"; mv "$T/bin/docker" "$T/shared/docker"
  cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
[ "$*" != "image inspect --format {{.Id}} achilles-media:local" ] || { echo sha256:own; exit; }
exec "$(dirname "$0")/../shared/docker" "$@"
FAKE
  chmod +x "$T/bin/docker"
  sed -i '/^ACHILLES_S3_ENDPOINT=/d' "$ENV_FILE"
  setting achilles
  echo aaaaaaa >"$T/home/state/current-sha"; echo 9999999 >"$T/home/state/previous-sha"
  printf 'ACHILLES_IMAGE_TAG=sha-aaaaaaa\n' >"$T/home/state/release.env"
  echo bbbbbbb >"$FAKE_DIR/revision"
  printf 'cid-media media h_old\n' >"$FAKE_DIR/media-ps"; echo "true healthy" >"$FAKE_DIR/livekit-state"
  printf 'media h_new\n' >"$FAKE_DIR/target-hashes"; printf 'server\nmedia\n' >"$FAKE_DIR/target-services"
  printf 'services:\n  livekit:\n  media:\n' >"$FAKE_DIR/show-compose.yaml"
}

stack_setup "a deploy that would restart our own server waits for the meeting"
echo '{"rooms":[{"num_participants":2}]}' >"$FAKE_DIR/twirp-rooms.json"
run deploy.sh; expect_rc 0; says "media would restart; 2 live media sessions"; not_logged '^(dump|up|rm|migrate)'
teardown

stack_setup "a release without our media service is refused while the setting names it"
printf 'services:\n  livekit:\n' >"$FAKE_DIR/show-compose.yaml"
for call in deploy.sh rollback.sh; do
  run "$call"; expect_rc 1; says "switch back first with media-server.sh use livekit"
  not_logged '^(checkout|up|rm|dump|migrate|pull .*:sha-)'
  [ "$(cat "$T/home/state/release.env")" = ACHILLES_IMAGE_TAG=sha-aaaaaaa ] || fail "release.env changed"
done
echo git-show >"$FAKE_DIR/fail"
run rollback.sh; expect_rc 1; says "switch back first"; not_logged '^(checkout|up)'; rm "$FAKE_DIR/fail"
setting livekit
run rollback.sh; expect_rc 0; logged "checkout 9999999"
teardown

# --- compose.yaml -------------------------------------------------------------------------------

setup "compose.yaml: one server per profile, both at the same place"
export PATH="$ORIG_PATH"
if docker compose version >/dev/null 2>&1; then
  config() {
    env ACHILLES_IMAGE_TAG=x ACHILLES_STAGING_HOST=192.0.2.10 ACHILLES_WEB_ORIGIN=https://192.0.2.10 \
      ACHILLES_S3_PUBLIC_ENDPOINT=https://192.0.2.10:8444 ACHILLES_S3_ACCESS_KEY_ID=x ACHILLES_S3_SECRET_ACCESS_KEY=x \
      POSTGRES_PASSWORD=x docker compose -f "$REPO_ROOT/deploy/staging/compose.yaml" "$@" config --format json
  }
  config >"$T/none.json" || fail "compose config failed"
  config --profile livekit >"$T/lk.json" || fail "compose config failed with profile livekit"
  config --profile media >"$T/own.json" || fail "compose config failed with profile media"
  jq -e '.services | has("livekit") or has("media") | not' "$T/none.json" >/dev/null || fail "a media server has no profile"
  jq -e '.services | has("livekit") and (has("media") | not)' "$T/lk.json" >/dev/null || fail "profile livekit"
  jq -e '.services | has("media") and (has("livekit") | not)' "$T/own.json" >/dev/null || fail "profile media"
  config --profile egress >/dev/null 2>&1 || fail "scripts without the livekit profile cannot read the file with Egress on"
  place='[.ports, .networks.achilles.ipv4_address]'
  [ "$(jq -c ".services.livekit | $place" "$T/lk.json")" = "$(jq -c ".services.media | $place" "$T/own.json")" ] \
    || fail "ports or address differ"
  jq -e '.services.media | .networks.achilles.aliases == ["livekit"] and .pull_policy == "never" and .read_only
    and .cap_drop == ["ALL"] and .security_opt == ["no-new-privileges:true"] and .stop_grace_period == "20s"
    and .healthcheck.test[-1] == "http://127.0.0.1:7880/readyz" and .cpu_shares > 256
    and .mem_limit == "1073741824" and .cpus == 2
    and .environment.ACHILLES_MEDIA_NODE_IP == "192.0.2.10"
    and .environment.ACHILLES_MEDIA_INTERNAL_IP == .networks.achilles.ipv4_address
    and .environment.ACHILLES_MEDIA_WEBHOOK_URL == "http://server:8080/internal/webhooks/livekit"
    and .environment.ACHILLES_TRUSTED_PROXIES == "10.203.71.10"' "$T/own.json" >/dev/null || fail "the media service differs"
  # The root file system is read-only: what has to outlive the container needs the volume, at the path the program is given.
  jq -e '(.services.media | .user == "10001:10001" and .environment.ACHILLES_MEDIA_STATE_DIR == "/var/lib/achilles-media"
    and ([.volumes[] | [.type, .source, .target, (.read_only // false), (.volume.nocopy // false)]]
      == [["volume", "media-state", "/var/lib/achilles-media", false, false]]))
    and .volumes["media-state"] != null and (.volumes["media-state"].external // false | not)' "$T/own.json" >/dev/null || fail "the decisions of the media server are not on a volume"
  jq -e '.services.media.environment.ACHILLES_MEDIA_METRICS_ADDR == "127.0.0.1:9464"' "$T/own.json" >/dev/null \
    || fail "the metrics of the media server are not at the loopback address that docs/staging.md names"
else
  [ "${CI:-}" != true ] || fail "docker compose is missing in CI"
fi
teardown

echo "media_server_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
