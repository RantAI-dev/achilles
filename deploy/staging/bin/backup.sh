#!/usr/bin/env bash
# Daily staging PostgreSQL backup, restore verification, and retention pruning (plan W1-10 H1-H5).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

RESTORE_TEST_CONTAINER="achilles-staging-restore-test"

cleanup_restore_container() {
  # The pgvector image declares VOLUME /var/lib/postgresql/data, so -f alone leaks one anonymous
  # volume per restore test until the disk fills.
  docker rm -fv "$RESTORE_TEST_CONTAINER" >/dev/null 2>&1 || true
}

live_psql() {
  stg_compose exec -T postgres psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d achilles "$@"
}

test_psql() {
  docker exec -i "$RESTORE_TEST_CONTAINER" psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d achilles "$@"
}

assert_same_query() {
  local label="$1" sql="$2" live_out test_out
  live_out="$(live_psql -c "$sql" </dev/null)" || { stg_log "live query failed ($label)"; return 1; }
  test_out="$(test_psql -c "$sql" </dev/null)" || { stg_log "restore-test query failed ($label)"; return 1; }
  if [ "$live_out" != "$test_out" ]; then
    stg_log "restore verification mismatch for $label"
    return 1
  fi
}

check_nonempty_if_live() {
  local tbl="$1" exists live_cnt test_cnt
  # Callers use `|| return 1`, which turns off set -e in here, so every query checks its own result.
  exists="$(live_psql -c "SELECT CASE WHEN to_regclass('public.${tbl}') IS NOT NULL THEN 1 ELSE 0 END;" </dev/null)" \
    || { stg_log "live query failed ($tbl exists)"; return 1; }
  [ "$exists" = "1" ] || return 0
  live_cnt="$(live_psql -c "SELECT count(*) FROM public.\"${tbl}\";" </dev/null)" \
    || { stg_log "live query failed ($tbl count)"; return 1; }
  test_cnt="$(test_psql -c "SELECT count(*) FROM public.\"${tbl}\";" </dev/null)" \
    || { stg_log "restore-test query failed ($tbl count)"; return 1; }
  [[ "$live_cnt" =~ ^[0-9]+$ && "$test_cnt" =~ ^[0-9]+$ ]] \
    || { stg_log "restore verification failed: non-numeric count for $tbl"; return 1; }
  if [ "$live_cnt" -gt 0 ] && [ "$test_cnt" -le 0 ]; then
    stg_log "restore verification failed: $tbl has $live_cnt rows live but $test_cnt in restore"
    return 1
  fi
}

run_restore_test() {
  local dump_file="$1" deadline has_migrations row_counts=""
  cleanup_restore_container
  trap cleanup_restore_container EXIT

  stg_log "starting restore-test container for $dump_file"
  docker run -d \
    --name "$RESTORE_TEST_CONTAINER" \
    --network none \
    -e POSTGRES_USER=achilles \
    -e POSTGRES_DB=achilles \
    -e POSTGRES_HOST_AUTH_METHOD=trust \
    pgvector/pgvector:pg16 >/dev/null

  deadline=$((SECONDS + 60))
  # Wait for TCP readiness so we don't race against the entrypoint's temporary initdb socket server.
  until docker exec "$RESTORE_TEST_CONTAINER" pg_isready -h 127.0.0.1 -U achilles -d achilles >/dev/null 2>&1 \
    && docker exec "$RESTORE_TEST_CONTAINER" psql -h 127.0.0.1 -U achilles -d achilles -c "SELECT 1" >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      stg_log "restore-test postgres did not become ready"
      return 1
    fi
    sleep 1
  done

  if ! docker exec -i "$RESTORE_TEST_CONTAINER" \
    pg_restore --exit-on-error --single-transaction --no-owner -U achilles -d achilles <"$dump_file" >/dev/null; then
    stg_log "restore-test pg_restore failed for $dump_file"
    return 1
  fi

  assert_same_query "public tables" \
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;" || return 1

  has_migrations="$(live_psql -c "SELECT CASE WHEN to_regclass('public._sqlx_migrations') IS NOT NULL THEN 1 ELSE 0 END;" </dev/null)" \
    || { stg_log "live query failed (_sqlx_migrations exists)"; return 1; }
  if [ "$has_migrations" = "1" ]; then
    assert_same_query "_sqlx_migrations versions" \
      "SELECT version FROM _sqlx_migrations ORDER BY version;" || return 1
  fi

  assert_same_query "installed extensions" \
    "SELECT extname FROM pg_extension ORDER BY extname;" || return 1

  assert_same_query "index count" \
    "SELECT count(*) FROM pg_indexes WHERE schemaname = 'public';" || return 1

  assert_same_query "constraint count" \
    "SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public';" || return 1

  check_nonempty_if_live "organizations" || return 1
  check_nonempty_if_live "users" || return 1

  row_counts="$(test_psql <<'SQL'
SELECT format('SELECT %L || ''='' || count(*) FROM %I.%I', tablename, schemaname, tablename)
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename \gexec
SQL
  )" || return 1

  RESTORE_ROW_COUNTS="$row_counts"
  cleanup_restore_container
  trap - EXIT
  return 0
}

prune_retention() {
  local current_dump="$1" old_dump
  find "$STG_BACKUPS" -maxdepth 1 -type f -name 'achilles-*.dump' -mmin +20160 ! -path "$current_dump" -delete
  while IFS= read -r old_dump; do
    [ -n "$old_dump" ] && rm -f "$old_dump"
  done < <(find "$STG_BACKUPS" -maxdepth 1 -type f -name 'pre-deploy-*.dump' -printf '%T@ %p\n' | sort -rn | tail -n +11 | cut -d' ' -f2-)
}

write_status() {
  local file="$1" result="$2" counts="${3:-}" status
  status="$(printf 'time=%s\nfile=%s\nresult=%s' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$file" "$result")"
  if [ -n "$counts" ]; then
    status="$(printf '%s\n%s' "$status" "$counts")"
  fi
  stg_state_set last-backup "$status"
}

# The object copy's own status (W4-11). Written only when the copy is configured.
write_object_status() {
  stg_state_set last-object-backup "$(printf 'time=%s\nresult=%s' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1")"
}

# Runs object-backup.sh under a time cap. ACHILLES_BACKUP_OBJECT_TIMEOUT in staging.env (default 6h)
# takes a number with an optional s, m, h or d, as timeout(1) does. A stopped copy keeps what it moved:
# each object lands whole or not at all, and the next daily run skips what is already there.
run_object_copy() {
  local cap rc=0
  cap="$(env_get ACHILLES_BACKUP_OBJECT_TIMEOUT)"
  cap="${cap:-6h}"
  if ! [[ "$cap" =~ ^[0-9]+[smhd]?$ ]]; then
    stg_log "ACHILLES_BACKUP_OBJECT_TIMEOUT must be a number of seconds, or a number followed by s, m, h or d"
    return 1
  fi
  timeout --kill-after=60 "$cap" "$(dirname "$0")/object-backup.sh" || rc=$?
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    stg_log "object backup stopped at its time cap ($cap); the copy keeps what it moved and the next daily run continues"
  fi
  return "$rc"
}

mode="backup"
test_dump=""
if [ "${1:-}" = "--test-only" ]; then
  [ $# -eq 2 ] || stg_die "usage: backup.sh [--test-only <dump-file>]"
  mode="test-only"
  test_dump="$2"
elif [ $# -gt 0 ]; then
  stg_die "usage: backup.sh [--test-only <dump-file>]"
fi

stg_lock

RESTORE_ROW_COUNTS=""

if [ "$mode" = "test-only" ]; then
  [ -f "$test_dump" ] && [ -r "$test_dump" ] || stg_die "dump file not found or unreadable: $test_dump"
  [ -s "$test_dump" ] || stg_die "dump file is empty: $test_dump"
  run_restore_test "$test_dump" || stg_die "restore test failed for $test_dump"
  stg_log "restore test passed for $test_dump"
  exit 0
fi

mkdir -p "$STG_BACKUPS"
chmod 700 "$STG_BACKUPS"
dump_ts="$(date -u +%Y%m%dT%H%M%SZ)"
dump_file="$STG_BACKUPS/achilles-${dump_ts}.dump"

stg_log "dumping database to $dump_file"
if ! stg_pg_dump "$dump_file" </dev/null; then
  write_status "$dump_file" "fail-dump"
  stg_die "pg_dump failed"
fi

# The restore test and the prune stay under the staging lock: the test uses one fixed container name,
# and deploy.sh must not run beside it.
restore_failed=0
if ! run_restore_test "$dump_file"; then
  restore_failed=1
  write_status "$dump_file" "fail-restore-test"
  stg_log "restore test failed for $dump_file"
else
  write_status "$dump_file" "ok" "$RESTORE_ROW_COUNTS"
  prune_retention "$dump_file"
  stg_log "backup and restore test passed: $dump_file"
fi

# The object copy (W4-11, docs/staging.md, "Backups and the restore test") runs with the lock released.
# The first run can take hours, and deploy.sh waits on this lock for at most
# ACHILLES_STAGING_LOCK_WAIT_SECONDS (default 3600). The copy does not depend on the dump, so it also
# runs after a failed restore test, as it did before the lock was released.
exec 9>&-
object_failed=0
if stg_object_backup_enabled; then
  if run_object_copy; then
    write_object_status "ok"
  else
    object_failed=1
    write_object_status "fail"
  fi
fi

if [ "$restore_failed" -eq 1 ]; then
  stg_die "restore test failed for $dump_file"
fi
if [ "$object_failed" -eq 1 ]; then
  stg_die "object backup failed; the PostgreSQL backup above passed (see last-object-backup)"
fi
