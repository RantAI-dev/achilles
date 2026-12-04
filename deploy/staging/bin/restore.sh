#!/usr/bin/env bash
# Restore a PostgreSQL custom dump into the staging database (docs/staging.md; plan W1-10 F2).
set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ $# -eq 1 ] || stg_die "usage: restore.sh <dump-file>"
dump_file="$1"
[ -f "$dump_file" ] && [ -r "$dump_file" ] || stg_die "dump file not found or unreadable: $dump_file"
[ -s "$dump_file" ] || stg_die "dump file is empty: $dump_file"

stg_lock

stg_compose up -d --wait postgres >/dev/null 2>&1 || stg_die "postgres failed to start"

# Validate before anything is stopped or dropped: a corrupt dump must abort with the database
# and the server untouched.
stg_log "validating dump $dump_file"
if ! stg_compose exec -T postgres pg_restore --list <"$dump_file" >/dev/null; then
  stg_die "dump validation failed; database and server untouched"
fi

has_server=0
if [ -n "$(stg_compose ps -a -q server 2>/dev/null)" ]; then
  has_server=1
  stg_log "stopping server before restore"
  stg_compose stop server >/dev/null 2>&1 || stg_die "failed to stop server"
fi

stg_log "recreating database achilles"
stg_compose exec -T postgres psql -v ON_ERROR_STOP=1 -U achilles -d postgres -c "DROP DATABASE IF EXISTS achilles WITH (FORCE);" </dev/null >/dev/null \
  || stg_die "failed to drop database achilles; server remains stopped"
stg_compose exec -T postgres psql -v ON_ERROR_STOP=1 -U achilles -d postgres -c "CREATE DATABASE achilles OWNER achilles;" </dev/null >/dev/null \
  || stg_die "failed to create database achilles; server remains stopped"

stg_log "restoring database from $dump_file"
if ! stg_compose exec -T postgres pg_restore --exit-on-error --single-transaction --no-owner -U achilles -d achilles <"$dump_file" >/dev/null; then
  stg_die "pg_restore failed; server remains stopped"
fi

if [ "$has_server" -eq 1 ]; then
  stg_log "starting server"
  stg_compose up -d --wait server >/dev/null 2>&1 || stg_die "restore succeeded, but server failed to start"
fi

stg_log "restore completed from $dump_file"
