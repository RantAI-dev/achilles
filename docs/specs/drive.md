# Spec: Workspace Drive, Spaces, and file storage

Feature map: `docs/features/drive.md`

## Problem and user

Teams store, share, version, preview, download, trash, and restore files across flat `My Drive` and organization/team/private Spaces backed by S3 object storage and org storage quotas. Because Drive coordinates presigned single and multipart uploads, byte reservations, ReBAC grants, share links, version deduplication/thinning, and Trash retention, problems cause quota bypasses, leaked trashed or foreign files, or permanent data loss. This spec locks the positive, boundary, and negative rules for live Drive and Spaces.

## Scope

- Workspace settings & storage (`/v1/workspace/settings`, `/v1/workspace/storage`).
- Flat Spaces (`/v1/workspace/spaces*`): `company`, `team`, `private` Spaces, member roles (`manager`/`member`), remaining direct grants cleanup, Space recovery, and safe deletion (`space_team_default`, `space_not_empty`).
- Drive files & assets (`/v1/workspace/assets*`, `/v1/workspace/uploads*`, `/v1/workspace/files`, `/v1/blobs*`): single & multipart upload init/parts/complete/abort, attach, thumbnails, inline vs attachment downloads, rename, duplicate, move, star, AI exclusion, Trash, restore, permanent purge, and Empty Trash.
- File version history & pins (`/v1/workspace/assets/{id}/versions*`): upload, deduplication, pin/unpin (up to 200), optimistic restore (`expectedCurrentVersionId`), download, and hourly retention thinning.
- Direct sharing (`/grants`) and share links (`/share-links*`): the creator sees the raw token at creation, and a live link can be reopened by an eligible person.

## Not in scope

- Legacy Docs, Sheets, and Slides rich editors (being removed; Drive handles uploaded files and Space/Trash/Sharing lifecycle).
- Nested folders (Spaces and My Drive are flat containers; there is no folder tree).

## Decisions

- Single uploads default to `25 MiB` max (configurable up to `100 MiB`, `15 min` PUT TTL); multipart uploads default to `1 GiB` max (configurable `16 MiB..4 GiB`, fixed `8 MiB` non-final parts, `24 h` lifetime, max `20` open uploads per user -> `429 rate_limited` `Retry-After: 60`).
- Files attached in Drive count against the org quota (`ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`, default `50 GiB`, range `1 B..10 TiB`); attaching beyond the quota is refused with `409 workspace_storage_limit_reached`.
- Download MIME policy neutralizes active content: only 11 inline-safe types allow `Content-Disposition: inline`; HTML, SVG, Office, and PDF are forced to `attachment` (`application/octet-stream` for non-allowlisted types), and all download responses carry `Cache-Control: no-store`.
- File version retention ranks only unpinned superseded versions, newest first. It keeps the current version, pinned versions (max `200` pins), and versions unpinned less than `24 h` ago; the remaining candidates are thinned at rank 101 or later or at least `30 days` after supersession. Blob reclaim waits `24 h` after last reference removal.

## Design

- Kind: `existing pattern`: the live `/workspace` Drive views (`Recent`, `My Drive`, `Shared with Me`, `Starred`, `Trash`, Spaces) and `FileView` in `apps/web/src/modules/workspace/`; `ShareAssetDialog` and `SpaceSettingsDialog` in `apps/web/src/components/overlays/`; `ShareLinkOpener` (`/share/:token`) in `apps/web/src/modules/workspace/`; `FileVersionHistoryPanel` in `apps/web/src/components/version-history/file/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Member uploads an image file via `POST /v1/workspace/uploads` → S3 PUT → `POST /v1/blobs/{id}/complete` → `POST /v1/workspace/files`, attaches a valid `<= 256 KiB` WebP/JPEG thumbnail, shares it, downloads it, trashes it, and restores it → quota moves `reserved -> active -> trash -> active`, thumbnail renders, download returns `Cache-Control: no-store`, and restore succeeds even at 100% quota; a thumbnail for a non-image file returns `409 conflict` | verify |
| E2 | positive | Member runs a 20 MiB (3-part: 8+8+4 MiB) multipart upload via `/v1/workspace/uploads/multipart` → `/parts` → S3 PUTs → `/complete` → `POST /v1/workspace/files` → full 20 MiB reserved upfront; completion checks each part's size and ETag and returns `202` for a new accepted upload | test |
| E22 | positive | Multipart verification runs after completion is accepted → assembled length is checked before the computed SHA-256 is recorded and the blob is marked `ready` for attach | test |
| E3 | positive | Editor uploads v2 (identical bytes/content-type to v1), uploads distinct v3, pins v2, and restores v2 with `expectedCurrentVersionId: v3` → v2 dedupes onto v1's blob (0 new bytes, idempotent `200` on repeat), pinning sets `keptUntil: null`, and restore creates v4 (`restoredFromVersion: 2`, 0 new bytes) | test |
| E4 | positive | User opens `/share/:token` for a valid share link → calls `POST /v1/workspace/share-links/open`, stores opened link in session memory, replaces URL with `/workspace` (removing raw token from address bar), and downloads via `POST /v1/workspace/share-links/download` with `Cache-Control: no-store`; the successful result is kept in memory | verify |
| E35 | positive | The creator creates a share link and later opens the same live link again → the creator sees the raw token at creation, and an eligible person can reopen the same live link | verify |
| E5 | boundary | A file has 150 versions: v150 current, v1 pinned, v2 unpinned less than 24 h ago, v3 to v50 superseded at least 30 days ago → hourly thinning keeps the current version, pinned versions, and versions unpinned less than 24 h ago, ranks the rest newest first, and thins only those at rank 101 or later or superseded at least 30 days ago | test |
| E21 | boundary | File has 201 versions with 200 pinned → pinning another version returns `409 conflict` | test |
| E6 | boundary | Live share links reach 20 per asset, or open multipart uploads reach 20 per user, or single-blob `/complete` hits 16 concurrent per user (256 global) → 21st live link returns `409 conflict`; 21st open multipart returns `429 rate_limited` (`Retry-After: 60`); 17th concurrent `/complete` returns `503 unavailable` (`Retry-After: 5`); when the org quota is full and 20 multipart uploads are already open, the quota refusal (`409`) comes before the open-upload limit (`429`) | test |
| E7 | boundary | Two users concurrently reserve 8 MiB each when 10 MiB org quota remains → one succeeds and the other gets `409 workspace_storage_limit_reached` | test |
| E23 | boundary | Two requests by the uploader concurrently attach the same ready blob → one succeeds and the other gets `409 conflict` | test |
| E24 | negative | A different user tries to attach someone else's ready blob → `404 not_found` | test |
| E25 | boundary | Two restores use the same `expectedCurrentVersionId` concurrently → one succeeds and the other gets `409 conflict` | test |
| E26 | boundary | A version is pinned after the file is trashed → `409 asset_trashed`; a pin already committed before the trash does not prevent the trash | test |
| E27 | positive | The same pin is repeated on a live version → succeeds unchanged | test |
| E36 | negative | A manager removal commits while a Space update or Space member change waits for the Space row → the change is refused (`404 not_found` when no longer a viewer, `403 permission_denied` when no longer a manager) and nothing changes | test |
| E37 | negative | A move waits while the caller's editor access to the source Space is removed → the move is refused with `403 permission_denied` and nothing changes | test |
| E8 | boundary | Member uploads `evil.html` (`text/html`), `xss.svg` (`image/svg+xml`), or a PDF and requests `GET .../download?disposition=inline` → presigned URL forces `response-content-disposition=attachment` (and `application/octet-stream` for HTML/SVG) so S3 never renders active content inline | test |
| E9 | negative | Unauthenticated caller hits any Workspace, Blob, or share-link route (including `/share-links/open` with a valid token) → returns `401 unauthenticated` | test |
| E10 | negative | A member looks up another org's Space, asset, blob, multipart upload, or share link by an otherwise permitted route → `404 not_found` | test |
| E28 | negative | A non-admin member calls Space recovery → `403 permission_denied` | test |
| E11 | negative | A non-guest My Drive viewer without sharing rights calls grant listing, rename, version upload/list, or trash; a direct editor (non-owner, My Drive) calls trash or move; a non-guest without view access looks up the asset → viewer/editor get `403 permission_denied` and the non-viewer gets `404 not_found` | test |
| E29 | negative | A guest sends a valid grant list, create, update, or delete request → `403 permission_denied` | test |
| E12 | negative | Caller opens a share link whose creator may no longer share the asset at the link's role → `POST /share-links/open` returns `404 share_link_revoked` | verify |
| E14 | negative | Guest attempts My Drive upload, `GET /storage`, `GET /settings`, `POST /spaces`, `GET /grants`, duplicate in a view-only Space, or opens a `members`-only share link → returns `403 permission_denied` (or `404 not_found` for `members` link); a guest duplicating a visible Space file with both Space viewer and editor rights duplicates into that Space (`201`), missing either right gives `403 permission_denied`, and a guest opens `members_and_guests` links (`200`) | test |
| E30 | negative | A guest duplicates a visible My Drive asset they do not own → `403 permission_denied` | test |
| E15 | negative | Caller opens an expired link (`expiresAt <= now()`), a revoked link, a link by `linkId` never opened by token, or a live link to a trashed asset → returns `404 share_link_expired`, `404 share_link_revoked`, or `404 not_found` | test |
| E16 | negative | Caller submits invalid filename (`../etc/passwd`, `\`, NUL, empty, 256 chars), invalid title/search `q`, both `email` & `groupId`, past or >365-day `expiresAt`, or unknown JSON field → `400 invalid_request`; an authorized non-owner granting to themselves → `409 share_self_grant`; a grant naming the asset owner, including by the owner → `409 conflict`; an unresolved recipient → `404 share_recipient_not_found` | test |
| E38 | negative | Grant creation waits while the caller's sharing rights on the asset are lost → the grant is refused with `403 permission_denied` and nothing changes | test |
| E39 | positive | A non-guest viewer without sharing rights deletes their own direct user grant on a live file → the grant is removed | test |
| E17 | negative | Caller submits an oversize single or multipart upload declaration, or a thumbnail over `256 KiB` → `413 payload_too_large` | test |
| E31 | negative | Caller submits an invalid thumbnail type or dimensions, out-of-order multipart parts, or a malformed ETag → `400 invalid_request` | test |
| E32 | negative | A single upload's size or SHA-256 mismatches, a stored part has the wrong size, or a well-formed ETag differs from storage → `409 conflict` | test |
| E33 | negative | Caller sends non-JSON content on a JSON route → `415 unsupported_media_type` | test |
| E40 | negative | An editor submits a thumbnail drawn from a version that is no longer current → `409 conflict` and the current version's thumbnail is unchanged | test |
| E18 | negative | On a trashed file, an otherwise authorized direct download, new star, new grant, version write, or repeat trash → `409 asset_trashed`; deleting a team-default Space → `409 space_team_default` (before the nonempty check), otherwise deleting a Space holding any asset → `409 space_not_empty`; removing or demoting the last private manager → `409 conflict` | test |
| E34 | positive | A user removes their existing star from a trashed file → succeeds | test |
| E20 | boundary | Caller calls `POST /v1/workspace/trash/empty` with more work than one call examines → the walk is limited to 500 attempts or 1,000 candidates and checks a `10 s` budget between operations (one call can finish later); with more work remaining, resume using `nextCursor`; if time runs out before the first row and no cursor was supplied, `hasMore` is true and `nextCursor` is null, so restart at the top | test |
| E41 | boundary | A page read fails after Empty Trash has purged at least one file → those purges stand, the caller receives a partial outcome with `hasMore: true`, and the result is audited | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12, E14, E15, E28, E29, E38, E39 |
| Bad input: empty, too long, missing, null | E8, E16, E17, E31, E32, E33 |
| Same moment: twice, or two people at once | E3, E7, E23, E25, E26 |
| Data loss: erased, half done, not undoable | E1, E5, E18, E41 |
| Load: a tenant with 100,000 of these | E6, E20, E41 |

## Limits

- Request body limits: `16 KiB` default, `128 KiB` multipart `/complete`, `256 KiB` thumbnail (`<= 400 × 400` px WebP/JPEG).
- Single upload: `1 B`..`25 MiB` default (configurable up to `100 MiB`), PUT TTL `900 s` (`60..3600 s`), `/complete` concurrency `16`/user (`256` global).
- Multipart upload: `1 B`..`1 GiB` default (configurable `16 MiB..4 GiB`), `8 MiB` fixed non-final parts, `24 h` lifetime, max `20` open/user (`429`, `Retry-After: 60`), `1..=100` part URLs/request.
- Download presign TTL: default `300 s` (`30..3600 s`; media inline `30..900 s`), `Cache-Control: no-store`.
- Org quota: default `50 GiB` (`1 B..10 TiB`); reclaim grace `24 h` after last ref removal (`1 h` after ready-blob cancel).
- Names: filename/title `1..=255` chars, Space name `1..=120`, Space description `<= 1000`, search `q <= 200`.
- Versions: max `200` pins per file; ranked among unpinned superseded versions only, newest first — current, pinned, and versions unpinned less than `24 h` ago are kept; the rest are thinned at rank 101 or later or at least `30 days` after supersession.
- Share links: max `20` live/asset, expiry `> now()` and `<= +365 days`, 256-bit base64url token (43 chars).
- Trash: `30 days` retention; `Empty Trash` caps at `500` attempts / `1,000` scanned per call and checks a `10 s` budget between operations.
- Pagination: Spaces/Assets/Versions/Members default `50`, max `100`; Grants/Share links default `50`, max `200`.

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | negative | A blob referenced by nothing → it counts against the org quota or is removed when it expires | test |
| P2 | negative | Permanent deletion of a held asset → `409 asset_legal_hold` | test |
| P3 | negative | Deleting an otherwise deletable Space that is itself under legal hold → `409 space_legal_hold` | test |
| P4 | positive | The scheduled purge reaches a held asset → the asset is kept | test |
| P5 | negative | A person stars a file and loses view access after the access check but before the star commits → refused with `404 not_found` and no star is stored | test |
| P6 | negative | A person removed from a private Space creates or manages a share link or grant on a file in that Space → refused with `404 not_found` | test |
| P7 | negative | A non-guest viewer without sharing rights tries to delete another person's grant → `404 not_found`, whether or not the grant exists | test |
| P8 | positive | Typing in the Share dialog → org members are searched on the server without first loading every directory page | verify |
| P9 | positive | Empty Trash meets held assets → it skips them, counts them in `skippedHeldCount`, and permits resuming past them when more work remains | test |
| P10 | positive | Version thinning reaches a held file with versions past their retention → every version of that file is kept | test |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
