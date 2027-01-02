# Workspace Drive, Spaces, and file storage

Users organize files in flat My Drive and Spaces, upload single or multipart files, preview and download safely, manage versions and pins, share via direct grants or share links, and trash or restore within org storage quotas.

- Where: Left rail > Workspace (`/workspace`) > Recent, My Drive, Shared with Me, Starred, Trash, or any Space; share links open at `/share/:token`
- Shortcut: `⌘K` opens global command palette
- Spec: docs/specs/drive.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `workspace` and `drive.versions` capabilities plus S3/MinIO/R2 configured (`isStorageConfigured: true`).
- At least two active users in Org A (owner/admin + member), one guest in Org A, and one user in Org B for cross-tenant isolation.

## Must be true

- Single and multipart uploads reserve quota; a single upload must match its declared SHA-256, multipart completion checks each part's size and ETag, and verification checks assembled length before recording the computed SHA-256; both attach as v1, accept thumbnails for image files, and serve `Cache-Control: no-store` presigned downloads (E1, E2, E7, E17, E22).
- HTML, SVG, and PDF downloads force `Content-Disposition: attachment` even when `disposition=inline` is requested (E8).
- File versions deduplicate identical blobs (0 new bytes), enforce the 200-pin cap and the retention rule (ranked among unpinned superseded versions only; current, pinned, and versions unpinned less than 24 h ago kept; the rest thinned at rank 101 or later or at least 30 days after supersession), and restore with `expectedCurrentVersionId` optimistic locking even at 100% quota (E3, E5, E7, E21, E27).
- Direct sharing and share links opened at `/share/:token` enforce role ceilings, 20-link cap, expiry/revocation (`share_link_expired`/`share_link_revoked`), anti-enumeration (`share_recipient_not_found`), and guest rules; the creator sees the raw token at creation and a live link can be reopened; opening a link whose creator may no longer share the asset at the link's role returns `404 share_link_revoked` (E4, E6, E10, E11, E12, E14, E15, E16, E35).
- Trash, Restore, and Empty Trash (500 attempts / 1,000 candidates per call, a 10 s budget checked between operations, resumable by cursor, with a partial outcome when a read fails after purges) hold, as do the non-empty/team-default Space guards (`space_not_empty`/`space_team_default`) and quota limits (`workspace_storage_limit_reached`) (E1, E7, E18, E20, E41).
- Concurrent attaches and restores have one winner, another user cannot attach the blob, and pinning after trash is refused (E23, E24, E25, E26).
- Access lost while a Space, member, move, or grant change waits refuses that change; unauthenticated callers, guests, and non-admins are refused where documented; a viewer can remove their own direct grant (E9, E28, E29, E30, E36, E37, E38, E39).
- Invalid parts, thumbnails, and content types are refused, a stale thumbnail changes nothing, and a star can be removed from a trashed file (E31, E32, E33, E34, E40).

## Must be fast

- No limit set for Drive listing, share dialog, or download presigning response times; `Empty Trash` stays within its per-call caps (500 attempts / 1,000 candidates, with a 10 s budget checked between operations) (E20).

## States to capture

- Empty My Drive / empty Space, storage-unconfigured banner, active single & multipart upload queue, storage-full refusal with "Open Trash" CTA, FileView previews (image/video/audio/pdf/text/download-only), Version History panel (desktop split + phone sheet), Share dialog (created link + trashed lock + revoked notice), Trash table with 30-day purge date, and blocked Space delete dialog.

## Traps

- There are no nested folders in Drive; Spaces and My Drive are flat containers.
- Share link tokens are cleared from the client mutation cache immediately after creation and stripped from the URL bar on `/share/:token` open via `history.replaceState`; the link itself stays live and can be reopened (E35).
- Opening a file via a share link always hides Version History and version upload, even for `editor` links.
