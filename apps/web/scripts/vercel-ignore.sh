#!/usr/bin/env bash
# Vercel's Ignored Build Step (vercel.json ignoreCommand): exit 0 skips the build, exit 1 builds.
# A build is skipped only when nothing the web build reads changed; any error builds, because a
# skipped web change is worse than a spent build. Vercel clones shallow and with no `origin`
# remote, so everything is fetched by URL (the repository is public).
set -u
repo=https://github.com/RantAI-dev/achilles.git
sha="${VERCEL_GIT_COMMIT_SHA:-}"
ref="${VERCEL_GIT_COMMIT_REF:-}"
# Without a ref a new main tip would look like a branch with no change of its own.
[ -n "$sha" ] && [ -n "$ref" ] || exit 1

if [ "$ref" = main ]; then
  # Production: compare with the last deployed commit, so merges of backend or backlog changes
  # do not spend a build. Vercel leaves VERCEL_GIT_PREVIOUS_SHA empty when there is none.
  previous="${VERCEL_GIT_PREVIOUS_SHA:-}"
  [ -n "$previous" ] || exit 1
  git fetch -q --depth=1 "$repo" "$previous" "$sha" || exit 1
  range="$previous..$sha"
else
  # Preview: compare with where the branch left main. Deepen once for a branch far behind main.
  git fetch -q --depth=100 "$repo" main:refs/vercel-ignore/main "$sha" || exit 1
  if ! git merge-base refs/vercel-ignore/main "$sha" >/dev/null 2>&1; then
    git fetch -q --deepen=1000 "$repo" main:refs/vercel-ignore/main "$sha" || exit 1
  fi
  range="refs/vercel-ignore/main...$sha"
fi

# git diff --quiet exits 0 for no change, 1 for a change and 128 for an error; only 0 skips.
# The web build reads only these two docs; keep this list equal to `files` in scripts/sync-docs.mjs.
if git diff --quiet "$range" -- . ../../docs/REQUIREMENTS.md ../../docs/ARCHITECTURE.md; then
  echo "vercel-ignore: no change under apps/web or the synced docs in $range, skipping the build"
  exit 0
fi
exit 1
