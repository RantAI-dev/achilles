#!/usr/bin/env bash
# Regenerates the API contract files from the Rust server:
#   apps/web/src/api/openapi.json   from `achilles-server openapi` (utoipa)
#   apps/web/src/api/schema.gen.ts  from openapi.json (openapi-typescript)
# The rust part of scripts/check.sh fails when openapi.json is stale, and the web part fails when
# schema.gen.ts is stale. Run this after changing an endpoint, then commit both files.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
cargo run --quiet --locked -p achilles-server -- openapi > "$tmp"
mv "$tmp" apps/web/src/api/openapi.json
echo "gen-api: wrote apps/web/src/api/openapi.json"
(cd apps/web && bun run gen:api >/dev/null)
echo "gen-api: wrote apps/web/src/api/schema.gen.ts"
