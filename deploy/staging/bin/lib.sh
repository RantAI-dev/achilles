# Shared paths and helpers for the staging scripts (docs/staging.md). Sourced, never run.
# Every path can be overridden from the environment so tests and a local trial run without root.
# shellcheck shell=bash

STG_HOME="${ACHILLES_STAGING_HOME:-/opt/achilles-staging}"
STG_ETC="${ACHILLES_STAGING_ETC:-/etc/achilles-staging}"
STG_BACKUPS="${ACHILLES_STAGING_BACKUPS:-/var/backups/achilles-staging}"
STG_LOCK="${ACHILLES_STAGING_LOCK:-/run/lock/achilles-staging.lock}"
STG_REGISTRY="${ACHILLES_REGISTRY:-ghcr.io/rantai-dev}"
STG_PROJECT="${ACHILLES_COMPOSE_PROJECT:-achilles-staging}"
STG_REPO_URL="${ACHILLES_REPO_URL:-https://github.com/RantAI-dev/achilles.git}"

STG_REPO="$STG_HOME/repo"
STG_STATE="$STG_HOME/state"
STG_ENV_FILE="$STG_ETC/staging.env"
STG_RELEASE_FILE="$STG_STATE/release.env"
STG_COMPOSE_FILE="$STG_REPO/deploy/staging/compose.yaml"
STG_SERVER_IMAGE="$STG_REGISTRY/achilles-server"
STG_WEB_IMAGE="$STG_REGISTRY/achilles-web"
STG_MOVING_TAG="${ACHILLES_MOVING_TAG:-staging}"
STG_REVISION_LABEL="org.opencontainers.image.revision"
# Where Caddy keeps its local CA inside the caddy container; the probe trusts this root.
STG_CADDY_ROOT_IN_CONTAINER="/var/lib/caddy/data/caddy/pki/authorities/local/root.crt"

stg_log() { printf 'achilles-staging: %s\n' "$*" >&2; }
stg_die() { stg_log "$*"; exit 1; }

# Takes the one lock shared by deploy, rollback, restore and backup. `stg_lock` waits up to
# ACHILLES_STAGING_LOCK_WAIT_SECONDS (default 3600); `stg_lock --try` returns 1 at once when busy.
stg_lock() {
  mkdir -p "$(dirname "$STG_LOCK")"
  exec 9>"$STG_LOCK"
  if [ "${1:-}" = --try ]; then
    flock -n 9
  else
    flock -w "${ACHILLES_STAGING_LOCK_WAIT_SECONDS:-3600}" 9 || stg_die "timed out waiting for $STG_LOCK"
  fi
}

# State is one small file per key under $STG_STATE. Writes are atomic (temp file + rename).
stg_state_get() { [ -f "$STG_STATE/$1" ] && cat "$STG_STATE/$1" || true; }
stg_state_set() {
  mkdir -p "$STG_STATE"
  printf '%s\n' "$2" >"$STG_STATE/.$1.tmp" && mv -f "$STG_STATE/.$1.tmp" "$STG_STATE/$1"
}
stg_state_clear() { rm -f "$STG_STATE/$1"; }
stg_state_has() { [ -f "$STG_STATE/$1" ]; }

# The release the stack runs, as written to release.env (`ACHILLES_IMAGE_TAG=sha-<sha>`).
stg_release_sha() {
  [ -f "$STG_RELEASE_FILE" ] || return 0
  sed -n 's/^ACHILLES_IMAGE_TAG=sha-//p' "$STG_RELEASE_FILE"
}
stg_release_set() {
  mkdir -p "$STG_STATE"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$1" >"$STG_RELEASE_FILE.tmp" && mv -f "$STG_RELEASE_FILE.tmp" "$STG_RELEASE_FILE"
}

# Every Compose call goes through here, so manual commands and scripts use the same project,
# file, secrets and deployed tag.
stg_compose() {
  [ -f "$STG_RELEASE_FILE" ] || stg_die "no release yet: $STG_RELEASE_FILE is missing"
  ACHILLES_STAGING_ETC="$STG_ETC" ACHILLES_REGISTRY="$STG_REGISTRY" \
    docker compose -p "$STG_PROJECT" -f "$STG_COMPOSE_FILE" \
    --env-file "$STG_ENV_FILE" --env-file "$STG_RELEASE_FILE" "$@"
}

# Writes a custom-format dump of the live database to $1, over the postgres container's local
# socket (no password on any command line). The file appears only when the dump is complete.
stg_pg_dump() {
  local dest="$1" tmp="$1.partial"
  mkdir -p "$(dirname "$dest")"
  ( umask 077; stg_compose exec -T postgres pg_dump -Fc -U achilles -d achilles >"$tmp" ) \
    || { rm -f "$tmp"; return 1; }
  [ -s "$tmp" ] || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$dest"
}
