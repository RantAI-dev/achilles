# Spec: Workspace Drive, Spaces, and file storage

Feature map: `docs/features/drive.md`

## Problem and user

Teams store, share, version, preview, download, trash, and restore files across flat `My Drive` and organization/team/private Spaces backed by S3 object storage and org storage quotas. Because Drive coordinates presigned single and multipart uploads, byte reservations, ReBAC grants, one-time share links, version deduplication/thinning, Trash retention, and legal holds, subtle bugs cause quota bypasses, privilege escalation after Space removal, leaked trashed or foreign files, or permanent data loss. This spec locks the positive, boundary, and negative rules for live Drive and Spaces.

## Scope

- Workspace settings & storage (`/v1/workspace/settings`, `/v1/workspace/storage`).
- Flat Spaces (`/v1/workspace/spaces*`): `company`, `team`, `private` Spaces, member roles (`manager`/`member`), remaining direct grants cleanup, Space recovery, and safe deletion (`space_team_default`, `space_not_empty`, `space_legal_hold`).
- Drive files & assets (`/v1/workspace/assets*`, `/v1/workspace/uploads*`, `/v1/workspace/files`, `/v1/blobs*`): single & multipart upload init/parts/complete/abort, attach, thumbnails, inline vs attachment downloads, rename, duplicate, move, star, AI exclusion, Trash, restore, permanent purge, and Empty Trash.
- File version history & pins (`/v1/workspace/assets/{id}/versions*`): upload, deduplication, pin/unpin (up to 200), optimistic restore (`expectedCurrentVersionId`), download, and hourly retention thinning.
- Direct sharing (`/grants`) and one-time token share links (`/share-links*`).

## Not in scope

- Legacy Docs, Sheets, and Slides rich editors (being removed; Drive handles uploaded files and Space/Trash/Sharing lifecycle).
- Nested folders (Spaces and My Drive are flat containers; there is no folder tree).

## Decisions

- Single uploads default to `25 MiB` max (configurable up to `100 MiB`, `15 min` PUT TTL); multipart uploads default to `1 GiB` max (configurable `16 MiB..4 GiB`, fixed `8 MiB` non-final parts, `24 h` lifetime, max `20` open uploads per user -> `429 rate_limited` `Retry-After: 60`).
- Every upload path that stores persistent blobs must be bounded by org quota/rate/reclaim policy so unattached ready blobs cannot bypass `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES` (default `50 GiB`, range `1 B..10 TiB`) permanently.
- Download MIME policy neutralizes active content: only 11 inline-safe types allow `Content-Disposition: inline`; HTML, SVG, Office, and PDF are forced to `attachment` (`application/octet-stream` for non-allowlisted types), and all download responses carry `Cache-Control: no-store`.
- File version retention keeps current, pinned (max `200`), and recently unpinned (`24 h` grace) versions forever, plus the newest `100` superseded versions for `30 days`; blob reclaim waits `24 h` after last reference removal.
- Legal hold permits trashing (`POST .../trash`) but blocks permanent purge (`409 asset_legal_hold`), Empty Trash (skipped via `skippedHeldCount`), hourly purge/thinning, and Space deletion (`409 space_legal_hold`).
- Evicting a user from a Private Space must not allow them to escalate back to `editor` via direct grants or share links, and all Space/asset/grant mutations must recheck active org membership under lock.

## Design

- Kind: `existing pattern`: the live `/workspace` Drive views (`Recent`, `My Drive`, `Shared with Me`, `Starred`, `Trash`, Spaces), `FileView`, `FileVersionHistoryPanel`, `ShareAssetDialog`, `ShareLinkOpener` (`/share/:token`), and `SpaceSettingsDialog` in `apps/web/src/modules/workspace/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Member uploads a file via `POST /v1/workspace/uploads` → S3 PUT → `POST /v1/blobs/{id}/complete` → `POST /v1/workspace/files`, attaches a valid `<= 256 KiB` WebP/JPEG thumbnail, shares it, downloads it, trashes it, and restores it → quota moves `reserved -> active -> trash -> active`, thumbnail renders, download returns `Cache-Control: no-store`, and restore succeeds even at 100% quota | verify |
| E2 | positive | Member runs a 20 MiB (3-part: 8+8+4 MiB) multipart upload via `/v1/workspace/uploads/multipart` → `/parts` → S3 PUTs → `/complete` (`202`) → verifier marks `ready` → `POST /v1/workspace/files` → full 20 MiB reserved upfront, verified SHA-256 matches, and asset v1 attaches cleanly | test |
| E3 | positive | Editor uploads v2 (identical bytes/content-type to v1), uploads distinct v3, pins v2, and restores v2 with `expectedCurrentVersionId: v3` → v2 dedupes onto v1's blob (0 new bytes, idempotent `200` on repeat), pinning sets `keptUntil: null`, and restore creates v4 (`restoredFromVersion: 2`, 0 new bytes) | test |
| E4 | positive | User opens `/share/:token` for a valid share link → calls `POST /v1/workspace/share-links/open`, stores opened link in session memory, replaces URL with `/workspace` (removing raw token from address bar), and downloads via `POST /v1/workspace/share-links/download` with `Cache-Control: no-store` | verify |
| E5 | boundary | File has 150 versions: v1 pinned (up to 200 cap), v2 unpinned <24 h ago, v3..v50 superseded >30 days ago → hourly thinning keeps current, pinned, and 24 h-unpinned versions and deletes only unpinned versions past rank 100 or >30 days; pinning a 201st version returns `409 conflict` | test |
| E6 | boundary | Live share links reach 20 per asset, or open multipart uploads reach 20 per user, or single-blob `/complete` hits 16 concurrent per user (256 global) → 21st live link returns `409 conflict`; 21st open multipart returns `429 rate_limited` (`Retry-After: 60`); 17th concurrent `/complete` returns `503 unavailable` (`Retry-After: 5`) | test |
| E7 | boundary | Two users concurrently reserve 8 MiB each when 10 MiB org quota remains, or concurrently attach the same ready `blobId`, or concurrently restore/trash/pin the same file → `workspace_org_storage` / `workspace_assets FOR UPDATE` serializes them: loser gets `409 workspace_storage_limit_reached`, `409 conflict` (already attached / stale `expectedCurrentVersionId`), or `409 asset_trashed` | test |
| E8 | boundary | Member uploads `evil.html` (`text/html`), `xss.svg` (`image/svg+xml`), or a PDF and requests `GET .../download?disposition=inline` → presigned URL forces `response-content-disposition=attachment` (and `application/octet-stream` for HTML/SVG) so S3 never renders active content inline | test |
| E9 | negative | Unauthenticated caller hits any Workspace, Blob, or share-link route (including `/share-links/open` with a valid token) → returns `401 unauthenticated` | test |
| E10 | negative | Org B member accesses Org A's Space, asset, blob, multipart upload, or opens Org A's share link token → returns `404 not_found` on every route (never leaks existence) | test |
| E11 | negative | Viewer calls rename, version upload/list, trash, or grant list; direct editor (non-owner, My Drive) calls trash or move; non-viewer calls any asset route → viewer/editor get `403 permission_denied`, non-viewer gets `404 not_found` (and `DELETE .../grants/{grantId}` does not leak grant existence to non-sharers) | test |
| E12 | negative | Editor's Space membership or grant is revoked mid-session, or user is deactivated/demoted before `update_space`, `move_asset`, or grant mutation commits, or share-link creator loses standing → asset/Space/grant lock recheck rejects (`404`/`403`/`401`), and `POST /share-links/open` immediately returns `404 share_link_revoked` | verify |
| E13 | negative | Owner evicted from a Private Space tries to grant `editor` (directly or via a group) or create/open an `editor` share link to regain edit rights → refused (`403 permission_denied`) and prior editor share links from that evicted owner no longer stay live | test |
| E14 | negative | Guest attempts My Drive upload, `GET /storage`, `GET /settings`, `POST /spaces`, `GET /grants`, duplicate in a view-only Space/My Drive, or opens a `members`-only share link → returns `403 permission_denied` (or `404 not_found` for `members` link); guest with Space editor duplicates into that Space (`201`) and opens `members_and_guests` links (`200`) | test |
| E15 | negative | Caller opens an expired link (`expiresAt <= now()`), a revoked link, a link by `linkId` never opened by token, or a live link to a trashed asset → returns `404 share_link_expired`, `404 share_link_revoked`, or `404 not_found` | test |
| E16 | negative | Caller submits invalid filename (`../etc/passwd`, `\`, NUL, empty, 256 chars), invalid title/search `q`, self-grant (`409 share_self_grant`), owner grant (`409 conflict`), unknown/deactivated/cross-org recipient (`404 share_recipient_not_found`), both `email` & `groupId`, past or >365-day `expiresAt`, or unknown JSON field → returns `400`, `404`, or `409` cleanly | test |
| E17 | negative | Caller submits oversize upload (`> maxUploadBytes` / `> maxMultipartUploadBytes`) or thumbnail (`> 256 KiB`), HTML/SVG or 401×400 thumbnail, wrong byte size/SHA-256 on `/complete`, out-of-order parts or mismatched S3 ETag on multipart `/complete`, or non-JSON `Content-Type` → returns `413`, `400`, `409`, or `415` | test |
| E18 | negative | Caller attempts to mutate, download, version, share, star, or re-trash a trashed asset, OR purge/Empty Trash an asset under legal hold, OR delete a Space that is team-default, non-empty (even only trashed files), or under legal hold, OR demote/remove the last manager of a Private Space → returns `409 asset_trashed`, `409 asset_legal_hold`, `409 space_team_default`, `409 space_not_empty`, `409 space_legal_hold`, or `409 conflict` | test |
| E19 | negative | User or guest calls plain `POST /v1/blobs` + S3 PUT + `POST /v1/blobs/{id}/complete` without attaching to Drive → unattached ready blobs must not bypass org storage quota or persist unreclaimed indefinitely in S3 | test |
| E20 | boundary | Org with 100,000 files, thousands of grants, or 2,000 trashed files (1,200 held) paginates assets, versions, grants, and calls `POST /v1/workspace/trash/empty` → `Empty Trash` stops at 1,000 scanned / 500 attempts / 10 s with `{ hasMore: true, nextCursor }` so callers resume past held items; search/sort/shared lists and Share dialog avoid unindexed full scans and unbounded client `fetchNextPage` loops | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12, E13, E14, E15 |
| Bad input: empty, too long, missing, null | E8, E16, E17 |
| Same moment: twice, or two people at once | E3, E7, E12 |
| Data loss: erased, half done, not undoable | E1, E5, E18 |
| Load: a tenant with 100,000 of these | E6, E19, E20 |

## Limits

- Request body limits: `16 KiB` default, `128 KiB` multipart `/complete`, `256 KiB` thumbnail (`<= 400 × 400` px WebP/JPEG).
- Single upload: `1 B`..`25 MiB` default (configurable up to `100 MiB`), PUT TTL `900 s` (`60..3600 s`), `/complete` concurrency `16`/user (`256` global).
- Multipart upload: `1 B`..`1 GiB` default (configurable `16 MiB..4 GiB`), `8 MiB` fixed non-final parts, `24 h` lifetime, max `20` open/user (`429`, `Retry-After: 60`), `1..=100` part URLs/request.
- Download presign TTL: default `300 s` (`30..3600 s`; media inline `30..900 s`), `Cache-Control: no-store`.
- Org quota: default `50 GiB` (`1 B..10 TiB`); reclaim grace `24 h` after last ref removal (`1 h` after ready-blob cancel).
- Names: filename/title `1..=255` chars, Space name `1..=120`, Space description `<= 1000`, search `q <= 200`.
- Versions: max `200` pins/file, `100` unpinned superseded kept `30 days`, `24 h` unpin undo grace.
- Share links: max `20` live/asset, expiry `> now()` and `<= +365 days`, 256-bit base64url token (43 chars).
- Trash: `30 days` retention; `Empty Trash` caps at `500` attempts / `1,000` scanned / `10 s` per call.
- Pagination: Spaces/Assets/Versions/Members default `50`, max `100`; Grants/Share links default `50`, max `200`.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
