#!/usr/bin/env bash
# What restore.sh and recorder.sh leave running and what their last line says, when they are
# interrupted, lose their log or cannot stop what they started. Also runs the undo commands of
# docs/staging.md. Its fake docker dies with the process group unless the script isolated it.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
BIN="$REPO_ROOT/deploy/staging/bin"
ORIG_PATH="$PATH"

failures=0; passed=0; case_name=""; case_ok=1
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2 ACHILLES_RECORDER_SETTLE_SECONDS=0
  mkdir -p "$FAKE_DIR" "$T/bin" "$T/etc" "$T/home/repo/deploy/staging" "$T/home/state"
  : >"$FAKE_DIR/log"
  printf 'ACHILLES_RECORDER_IMAGE=rec:local\nACHILLES_RECORDING_LOG_KEY=%s\n' \
    'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr8=' >"$T/etc/staging.env"
  printf 'ACHILLES_IMAGE_TAG=sha-x\n' >"$T/home/state/release.env"
  : >"$T/home/repo/deploy/staging/compose.yaml"
  : >"$T/home/repo/deploy/staging/recorder.compose.yaml"
  printf 'FAKEDUMP\n' >"$T/dump"
  cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
a=" $* "
log() { printf '%s\n' "$*" >>"$FAKE_DIR/log"; }
flag() { [ -f "$FAKE_DIR/$1" ]; }
# A signal to the script's process group while this call is under way: the one named in the flag
# file, Ctrl-C when it is empty.
interrupt() {
  local sig
  flag "$1" || return 0
  sig="$(cat "$FAKE_DIR/$1")"
  rm -f "$FAKE_DIR/$1"
  kill -s "${sig:-INT}" -- "-$(cat "$FAKE_DIR/pgid")"
  sleep 0.5
}
nth() { # counts the calls made under name $1
  local n=0
  flag "n-$1" && n="$(cat "$FAKE_DIR/n-$1")"
  echo "$((n + 1))" | tee "$FAKE_DIR/n-$1"
}
case "$1" in
  compose)
    case "$a" in
      *" -p achilles-staging-recorder "*)
        case "$a" in
          *" up "*)
            log rec-up
            flag up-replaces && echo cap-2 >"$FAKE_DIR/cap-cid"
            flag up-fail && exit 1 ;;
          *" down "*) log rec-down; interrupt signal-down; flag down-fail && exit 1 ;;
          *" stop "*) log rec-stop; interrupt signal-rec-stop; log rec-stop-ended ;;
          *" start "*) log rec-start ;;
          *" ps --services "*) echo recorder-capture ;;
        esac ;;
      *" ps -q server "*) echo srv ;;
      *" stop server "*) log stop-server; interrupt signal-stop; log stop-server-ended ;;
      *" up -d --wait server "*) log up-server ;;
      *meeting_recording_consents*) echo 1 ;;
      *"FROM meeting_recordings"*) echo 0 ;;
      *"datname IN"*) cat "$FAKE_DIR/swap-dbs" 2>/dev/null ;;
      *"ALTER DATABASE"*) log swap; flag swap-fail && exit 1 ;;
      *"DROP DATABASE IF EXISTS"*) log drop-scratch ;;
      *" pg_restore "*) cat >/dev/null ;;
    esac ;;
  ps)
    case "$a" in
      *project=achilles-staging-recorder*service=recorder-capture*)
        if [ "$(nth cap-ps)" -ge 3 ] && flag cap-replaced-in-settle; then echo cap-new; exit 0; fi
        cat "$FAKE_DIR/cap-cid" 2>/dev/null ;;
      *project=achilles-staging-recorder*service=recorder-compose*)
        if [ "$(nth cmp-ps)" -ge 3 ] && flag cmp-replaced-in-settle; then echo cmp-new; exit 0; fi
        cat "$FAKE_DIR/cmp-cid" 2>/dev/null ;;
      *project=achilles-staging-recorder*) flag rec-exists && echo cid-rec ;;
      *service=postgres*) echo cid-pg ;;
    esac ;;
  inspect)
    case "$a" in
      *RestartCount*)
        cid="${@: -1}"
        line=""
        flag "state-$cid" && line="$(sed -n "$(nth "insp-$cid")p" "$FAKE_DIR/state-$cid")"
        line="${line:-true 0 false}"
        [[ "$a" == *State.Restarting* ]] || line="${line% *}"
        echo "$line" ;;
      *) echo achilles-staging-recorder ;;
    esac ;;
  image) echo sha256:1111 ;;
  volume) log volume-rm; interrupt signal-volume-rm ;;
esac
exit 0
FAKE
  chmod +x "$T/bin/docker"
  export PATH="$T/bin:$ORIG_PATH"
}

teardown() {
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  export PATH="$ORIG_PATH"
  rm -rf "$T"
}
# The script gets its own process group, with INT and PIPE as a terminal would leave them.
in_group() {
  : >"$FAKE_DIR/log"
  rm -f "$FAKE_DIR"/n-*
  # shellcheck disable=SC2016 # expanded by the inner bash
  setsid bash -c 'echo $$ >"$FAKE_DIR/pgid"; exec env --default-signal=INT,PIPE bash "$@"' - "$BIN/$1" "${@:2}"
}
run() { in_group "$@" >"$T/out" 2>&1; echo $? >"$T/rc"; }
# Stdout and stderr are a pipe whose reader has gone, like `| tee log` after Ctrl-C.
run_without_log() {
  : >"$T/out"
  exec 7> >(:)
  wait "$!"
  in_group "$@" >&7 2>&1
  echo $? >"$T/rc"
  exec 7>&-
}
expect_rc() { [ "$(cat "$T/rc")" = "$1" ] || fail "exit $(cat "$T/rc"), want $1; out: $(tail -n 5 "$T/out")"; }
logged() { grep -qx -- "$1" "$FAKE_DIR/log" || fail "missing '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
not_logged() { ! grep -qx -- "$1" "$FAKE_DIR/log" || fail "unexpected '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
before() {
  local a b
  a="$(grep -nx -- "$1" "$FAKE_DIR/log" | head -n1 | cut -d: -f1)"
  b="$(grep -nx -- "$2" "$FAKE_DIR/log" | head -n1 | cut -d: -f1)"
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ] || fail "want '$1' before '$2' in: $(tr '\n' '|' <"$FAKE_DIR/log")"
}
last_has() { grep -qF -- "$1" <<<"$(tail -n 1 "$T/out")" || fail "last line lacks '$1': $(tail -n 1 "$T/out")"; }
last_lacks() { ! grep -qF -- "$1" <<<"$(tail -n 1 "$T/out")" || fail "last line claims '$1': $(tail -n 1 "$T/out")"; }

# --- restore.sh -------------------------------------------------------------------------------

setup "Ctrl-C during either stop lets it end before the service is started again"
: >"$FAKE_DIR/rec-exists"
: >"$FAKE_DIR/signal-stop"
run restore.sh "$T/dump"; expect_rc 1
before stop-server-ended up-server
last_has "live database achilles is untouched"
: >"$FAKE_DIR/signal-rec-stop"
run restore.sh "$T/dump"; expect_rc 1
before rec-stop-ended rec-start
logged up-server
last_has "live database achilles is untouched"
teardown

setup "a log that cannot be written does not end restore.sh"
: >"$FAKE_DIR/rec-exists"
run_without_log restore.sh "$T/dump"; expect_rc 0
logged swap; logged up-server; logged rec-start
teardown

setup "achilles without the previous and the scratch database is unknown, not unswapped"
: >"$FAKE_DIR/swap-fail"
echo achilles >"$FAKE_DIR/swap-dbs"
run restore.sh "$T/dump"; expect_rc 1
last_has "swap outcome unknown"
last_lacks "untouched"
not_logged up-server
[ "$(grep -cx drop-scratch "$FAKE_DIR/log")" = 1 ] || fail "dropped scratch after an unknown swap"
printf 'achilles\nachilles_restore\n' >"$FAKE_DIR/swap-dbs"
run restore.sh "$T/dump"; expect_rc 1
last_has "live database achilles is untouched"
logged up-server
teardown

# --- recorder.sh ------------------------------------------------------------------------------

existing() { : >"$FAKE_DIR/rec-exists"; echo cap-1 >"$FAKE_DIR/cap-cid"; echo cmp-1 >"$FAKE_DIR/cmp-cid"; }

setup "a log that cannot be written does not end the clean-up of a failed up"
: >"$FAKE_DIR/up-fail"; : >"$FAKE_DIR/down-fail"
run_without_log recorder.sh up; expect_rc 1
[ "$(grep -cx volume-rm "$FAKE_DIR/log")" = 2 ] || fail "scratch volume not removed after down: $(tr '\n' '|' <"$FAKE_DIR/log")"
teardown

setup "an untouched existing recorder is not said to be running"
existing
: >"$FAKE_DIR/up-fail"
run recorder.sh up; expect_rc 1
not_logged rec-down
last_lacks "left running"; last_has "did not stop the existing recorder"; last_has "recorder.sh status"
rm -f "$FAKE_DIR/up-fail"
echo 'false 0 false' >"$FAKE_DIR/state-cap-1"
run recorder.sh up; expect_rc 1
not_logged rec-down
last_lacks "left running"; last_has "did not stop the existing recorder"; last_has "recorder.sh status"
teardown

setup "a failed down is not said to have stopped the recorder"
: >"$FAKE_DIR/down-fail"
# up fails without earlier containers
: >"$FAKE_DIR/up-fail"
run recorder.sh up; expect_rc 1
logged rec-down
last_lacks "was stopped again"; last_has "could not be stopped"; last_has "recorder.sh down"
# up fails after it replaced a container
existing
: >"$FAKE_DIR/up-replaces"
run recorder.sh up; expect_rc 1
logged rec-down
last_lacks "was stopped again"; last_has "could not be stopped"
# the settle check fails without earlier containers
rm -f "$FAKE_DIR/up-fail" "$FAKE_DIR/up-replaces" "$FAKE_DIR/rec-exists"
echo 'false 0 false' >"$FAKE_DIR/state-cap-2"
echo cap-2 >"$FAKE_DIR/cap-cid"
run recorder.sh up; expect_rc 1
logged rec-down
last_lacks "was stopped again"; last_has "could not be stopped"
teardown

setup "a container that Docker is about to restart is not running"
existing
echo 'true 0 true' >"$FAKE_DIR/state-cap-1"
run recorder.sh up; expect_rc 1
last_has "recorder-capture is not running after up"
printf 'true 0 false\ntrue 0 true\n' >"$FAKE_DIR/state-cap-1"
run recorder.sh up; expect_rc 1
last_has "recorder-capture did not stay up cleanly"
teardown

setup "a container replaced during the settle wait of a second up is cleaned up"
existing
: >"$FAKE_DIR/cap-replaced-in-settle"
run recorder.sh up; expect_rc 1
logged rec-down
last_has "container changed during settle; recorder was stopped again"
last_lacks "existing recorder"
# the other service fails while this one is replaced
rm -f "$FAKE_DIR/cap-replaced-in-settle"
: >"$FAKE_DIR/cmp-replaced-in-settle"
printf 'true 0 false\nfalse 0 false\n' >"$FAKE_DIR/state-cap-1"
run recorder.sh up; expect_rc 1
logged rec-down
last_has "recorder was stopped again"
teardown

setup "Ctrl-C while the old volume is removed or a failed up is cleaned up is reported"
: >"$FAKE_DIR/signal-volume-rm"
run recorder.sh up
not_logged rec-up
last_has "recorder up interrupted"; last_has "recorder.sh status"
: >"$FAKE_DIR/up-fail"; : >"$FAKE_DIR/signal-down"
run recorder.sh up
logged rec-down
last_has "recorder up interrupted"; last_has "recorder.sh status"
# A terminal that goes away sends HUP.
echo HUP >"$FAKE_DIR/signal-volume-rm"
run recorder.sh up
last_has "recorder up interrupted"; last_has "recorder.sh status"
teardown

# --- docs/staging.md, undo a restore ----------------------------------------------------------

STAMP=20270101t000000z
# Writes each bash block of the Restore section to $T/block-<n>.
doc_blocks() {
  awk -v dir="$T" '
    /^## / { inside = ($0 == "## Restore") }
    inside && /^```bash$/ { n++; take = 1; next }
    /^```$/ { take = 0 }
    take { print > (dir "/block-" n) }
  ' "$REPO_ROOT/docs/staging.md"
}
# Runs the only block that matches $1 and, when $2 is given, does not match $2.
run_block() {
  local f found=""
  for f in "$T"/block-*; do
    grep -qE -- "$1" "$f" || continue
    [ -n "${2:-}" ] && grep -qE -- "$2" "$f" && continue
    [ -z "$found" ] || { fail "two docs blocks match '$1'"; return 1; }
    found="$f"
  done
  [ -n "$found" ] || { fail "no docs block matches '$1'"; return 1; }
  sed "s/<time>/$STAMP/g" "$found" | bash -e >"$T/out" 2>&1
}
# A database server that refuses to rename under a connected server, one transaction per -c.
docs_fakes() {
  printf '#!/usr/bin/env bash\nexec "$@"\n' >"$T/bin/sudo"
  printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/systemctl"
  cat >"$T/bin/docker" <<'FAKE'
#!/usr/bin/env bash
cmd="$1"; shift
case "$cmd" in
  stop) for c; do rm -f "$FAKE_DIR/up-$c"; done ;;
  start) for c; do : >"$FAKE_DIR/up-$c"; done ;;
  exec)
    sql="${@: -1}"
    [[ "$*" != *pg_terminate_backend* ]] || rm -f "$FAKE_DIR/lingering"
    case "$sql" in
      SELECT*) cat "$FAKE_DIR/dbs" ;;
      *)
        dbs=" $(tr '\n' ' ' <"$FAKE_DIR/dbs")"
        IFS=';' read -ra statements <<<"$sql"
        for s in "${statements[@]}"; do
          read -ra w <<<"$s"
          [ "${#w[@]}" -gt 0 ] || continue
          name="${w[2]}"
          [[ "$dbs" == *" $name "* ]] || { echo "ERROR: database \"$name\" does not exist"; exit 1; }
          if [ "$name" = achilles ] \
            && { [ -f "$FAKE_DIR/up-achilles-staging-server-1" ] || [ -f "$FAKE_DIR/lingering" ]; }; then
            echo 'ERROR: database "achilles" is being accessed by other users'; exit 1
          fi
          if [ "${w[0]}" = DROP ]; then dbs="${dbs/ $name / }"; continue; fi
          [[ "$dbs" != *" ${w[5]} "* ]] || { echo "ERROR: database \"${w[5]}\" already exists"; exit 1; }
          dbs="${dbs/ $name / ${w[5]} }"
        done
        tr ' ' '\n' <<<"$dbs" | sed '/^$/d' >"$FAKE_DIR/dbs" ;;
    esac ;;
esac
FAKE
  chmod +x "$T/bin/sudo" "$T/bin/systemctl" "$T/bin/docker"
}
dbs_are() { [ "$(sort "$FAKE_DIR/dbs" | tr '\n' ' ')" = "$1 " ] || fail "databases: $(tr '\n' ' ' <"$FAKE_DIR/dbs")"; }
server_up() { [ -f "$FAKE_DIR/up-achilles-staging-server-1" ] || fail "server not started again"; }

setup "the undo commands of the docs work as written"
docs_fakes
doc_blocks
printf 'achilles\nachilles_bad\nachilles_prev_%s\n' "$STAMP" >"$FAKE_DIR/dbs"
: >"$FAKE_DIR/up-achilles-staging-server-1"
# A backend that runs a query outlives the server container that opened it.
: >"$FAKE_DIR/lingering"
if run_block 'docker stop'; then
  run_block 'RENAME TO achilles_bad' && fail "undo succeeded although achilles_bad was there"
  dbs_are "achilles achilles_bad achilles_prev_$STAMP"
  run_block 'DROP DATABASE achilles_bad' || fail "drop of achilles_bad: $(cat "$T/out")"
  run_block 'RENAME TO achilles_bad' || fail "undo: $(cat "$T/out")"
  dbs_are "achilles achilles_bad"
  run_block 'docker start' || fail "start: $(cat "$T/out")"
  server_up
  printf 'achilles_prev_%s\n' "$STAMP" >"$FAKE_DIR/dbs"
  run_block 'docker stop'
  run_block 'RENAME TO achilles;' 'achilles_bad' || fail "missing achilles: $(cat "$T/out")"
  dbs_are "achilles"
  run_block 'docker start'
  server_up
fi
teardown

echo "recorder_words_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
