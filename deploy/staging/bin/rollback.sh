#!/usr/bin/env bash
# Staging rollback (docs/staging.md; plan W1-10 F1).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
# shellcheck source=media.sh
. "$(dirname "$0")/media.sh"

pull_or_local() {
  local img="$1"
  if ! docker pull "$img" >/dev/null 2>&1; then
    docker image inspect "$img" >/dev/null 2>&1 || stg_die "failed to pull $img and no local image exists"
    stg_log "pull failed for $img; using local image"
  fi
}

[ $# -le 1 ] || stg_die "usage: rollback.sh [sha]"

stg_lock

current_sha="$(stg_state_get current-sha)"
previous_sha="$(stg_state_get previous-sha)"
running_sha="$(stg_release_sha)"

target_sha="${1:-}"
if [ -z "$target_sha" ]; then
  if [ -n "$current_sha" ] && [ -n "$running_sha" ] && [ "$running_sha" != "$current_sha" ]; then
    target_sha="$current_sha"
  else
    target_sha="$previous_sha"
  fi
fi

[ -n "$target_sha" ] || stg_die "no rollback target available"
[[ "$target_sha" =~ ^[0-9a-fA-F]{7,64}$ ]] || stg_die "invalid rollback sha: $target_sha"
stg_check_recorder_prereqs || exit 1

if [ ! -d "$STG_REPO/.git" ]; then
  mkdir -p "$(dirname "$STG_REPO")"
  git clone --filter=blob:none "$STG_REPO_URL" "$STG_REPO" >/dev/null 2>&1 || stg_die "failed to clone $STG_REPO_URL"
fi

if ! git -C "$STG_REPO" cat-file -e "${target_sha}^{commit}" 2>/dev/null; then
  git -C "$STG_REPO" fetch origin "$target_sha" >/dev/null 2>&1 || stg_die "git fetch $target_sha failed"
fi

pull_or_local "$STG_SERVER_IMAGE:sha-$target_sha"
pull_or_local "$STG_WEB_IMAGE:sha-$target_sha"

# While external S3 is on, a target whose compose.yaml has no seaweedfs profile predates the
# profile split: it would start SeaweedFS and point the server at the local bucket,
# silently abandoning the external objects. Refuse before touching release or checkout.
if stg_external_s3_enabled; then
  target_compose="$(git -C "$STG_REPO" show "$target_sha:deploy/staging/compose.yaml" 2>/dev/null || true)"
  if ! grep -Eq 'profiles:.*seaweedfs' <<<"$target_compose"; then
    stg_die "refusing rollback to $target_sha while external S3 is on: its compose.yaml has no seaweedfs profile, so it would run against the local SeaweedFS bucket instead of the external one; restore $STG_ENV_FILE.pre-external over $STG_ENV_FILE (docs/staging.md, Go back to SeaweedFS), run install.sh and deploy.sh --reconcile, then retry the rollback"
  fi
fi

restore_checkout_and_release() {
  local sha="$1"
  [ -n "$sha" ] || return 0
  stg_release_set "$sha"
  git -C "$STG_REPO" checkout --detach "$sha" >/dev/null 2>&1 || stg_log "could not check out $sha again"
}

# On failure, put release.env and the checkout back to the release that was running and bring it
# up again, so the state files keep describing the running stack.
revert_to_running() {
  [ -n "$running_sha" ] || return 0
  restore_checkout_and_release "$running_sha"
  stg_up -d --wait --remove-orphans || stg_log "could not bring $running_sha back up"
  stg_edge_reload || true
}

changing="$(stg_media_services_changing "$target_sha" || true)"
if [ -n "$changing" ]; then
  sessions="$(stg_live_media_sessions)"
  if [ "$sessions" = "unknown" ] || [ "$sessions" -gt 0 ]; then
    changing_line="$(printf '%s' "$changing" | tr '\n' ' ' | sed 's/ *$//')"
    stg_log "warning: rolling back to $target_sha will restart $changing_line over $sessions live media sessions"
  fi
fi

stg_release_set "$target_sha"
if ! git -C "$STG_REPO" checkout --detach "$target_sha" >/dev/null 2>&1; then
  revert_to_running
  stg_die "failed to checkout $target_sha"
fi
if stg_egress_enabled && ! grep -Eq '^  valkey:' "$STG_COMPOSE_FILE" 2>/dev/null; then
  # SeaweedFS reloads its identities file on restart in local mode only; in external mode
  # it is not running and there is nothing to restart.
  restart_targets="achilles-staging-livekit-1"
  stg_external_s3_enabled || restart_targets="$restart_targets and achilles-staging-seaweedfs-1"
  restore_checkout_and_release "${running_sha:-$current_sha}"
  stg_die "refusing rollback to $target_sha: ACHILLES_LIVEKIT_EGRESS_ENABLED=true in $STG_ENV_FILE, but $target_sha has no valkey service in $STG_COMPOSE_FILE; first set ACHILLES_LIVEKIT_EGRESS_ENABLED=false in $STG_ENV_FILE, run install.sh, restart $restart_targets, stop egress and valkey, and then retry rollback.sh"
fi
if stg_recorder_enabled && ! grep -Eq '^  recorder-capture:' "$STG_COMPOSE_FILE" 2>/dev/null; then
  restore_checkout_and_release "${running_sha:-$current_sha}"
  stg_die "refusing rollback to $target_sha: ACHILLES_RECORDER_ENABLED=true in $STG_ENV_FILE, but $target_sha has no recorder-capture service in $STG_COMPOSE_FILE; first set ACHILLES_RECORDING_BACKEND=egress, wait until no rust recording is unfinished, set ACHILLES_RECORDER_ENABLED=false in $STG_ENV_FILE, run install.sh, and then retry rollback.sh"
fi
if ! stg_up -d --wait --remove-orphans; then
  revert_to_running
  stg_die "compose up failed rolling back to $target_sha"
fi
if ! stg_edge_reload; then
  revert_to_running
  stg_die "caddy reload failed rolling back to $target_sha"
fi
stg_media_wait_clear

# Leaving a completed deploy marks that release failed, so `deploy.sh --unpin` does not deploy it
# again while it is still the staging tag. A release that failed at migrate is already marked.
if [ -n "$running_sha" ] && [ "$running_sha" = "$current_sha" ] && [ "$running_sha" != "$target_sha" ]; then
  stg_state_set failed-sha "$running_sha"
fi
if [ -n "$current_sha" ] && [ "$target_sha" != "$current_sha" ]; then
  stg_state_set previous-sha "$current_sha"
fi
stg_state_set current-sha "$target_sha"
stg_state_set pinned "$target_sha"

stg_log "rolled back to $target_sha (timer pinned; failed-sha is $(stg_state_get failed-sha))"
