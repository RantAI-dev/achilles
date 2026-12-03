#!/usr/bin/env bash
# Staging rollback (docs/staging.md; plan W1-10 F1).
set -euo pipefail
. "$(dirname "$0")/lib.sh"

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

if [ ! -d "$STG_REPO/.git" ]; then
  mkdir -p "$(dirname "$STG_REPO")"
  git clone --filter=blob:none "$STG_REPO_URL" "$STG_REPO" >/dev/null 2>&1 || stg_die "failed to clone $STG_REPO_URL"
fi

if ! git -C "$STG_REPO" cat-file -e "${target_sha}^{commit}" 2>/dev/null; then
  git -C "$STG_REPO" fetch origin "$target_sha" >/dev/null 2>&1 || stg_die "git fetch $target_sha failed"
fi

pull_or_local "$STG_SERVER_IMAGE:sha-$target_sha"
pull_or_local "$STG_WEB_IMAGE:sha-$target_sha"

stg_release_set "$target_sha"
git -C "$STG_REPO" checkout --detach "$target_sha" >/dev/null 2>&1 || stg_die "failed to checkout $target_sha"
stg_compose up -d --wait --remove-orphans >/dev/null 2>&1 || stg_die "compose up failed rolling back to $target_sha"

if [ -n "$current_sha" ] && [ "$target_sha" != "$current_sha" ]; then
  stg_state_set previous-sha "$current_sha"
fi
stg_state_set current-sha "$target_sha"
stg_state_set pinned "$target_sha"

stg_log "rolled back to $target_sha (timer pinned; failed-sha kept)"
