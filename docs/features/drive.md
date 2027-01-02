# Workspace Drive, Spaces, and file storage

Users organize files in flat My Drive and Spaces, upload single or multipart files, preview and download safely, manage versions and pins, share via direct grants or one-time links, and trash or restore within org storage quotas.

- Where: Left rail > Workspace (`/workspace`) > Recent, My Drive, Shared with Me, Starred, Trash, or any Space; share links open at `/share/:token`
- Shortcut: `⌘K` opens global command palette
- Spec: docs/specs/drive.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `workspace` and `drive.versions` capabilities plus S3/MinIO/R2 configured (`isStorageConfigured: true`).
- At least two active users in Org A (owner/admin + member), one guest in Org A, and one user in Org B for cross-tenant isolation.

## Must be true

- Single and multipart uploads reserve quota, verify SHA-256/ETag, attach as v1, accept thumbnails, and serve `Cache-Control: no-store` presigned downloads (E1, E2, E7, E17).
- HTML, SVG, and PDF downloads force `Content-Disposition: attachment` even when `disposition=inline` is requested (E8).
- File versions deduplicate identical blobs (0 new bytes), enforce the 200-pin cap and 30-day/24 h-unpin retention rules, and restore with `expectedCurrentVersionId` optimistic locking even at 100% quota (E3, E5, E7).
- Direct sharing and one-time `/share/:token` links enforce role ceilings, 20-link cap, expiry/revocation (`share_link_expired`/`share_link_revoked`), anti-enumeration (`share_recipient_not_found`), guest rules, and immediate cut-off when standing is lost (E4, E6, E10, E11, E12, E13, E14, E15, E16).
- Trash, Restore, Empty Trash pagination, legal hold (`asset_legal_hold`/`space_legal_hold`), non-empty/team-default Space guards (`space_not_empty`/`space_team_default`), and quota limits (`workspace_storage_limit_reached`) hold cleanly (E1, E7, E18, E20).
- Plain `/v1/blobs` uploads cannot permanently bypass org storage quota or create unreclaimed S3 orphans (E19).

## Must be fast

- Drive listing, share dialog, and download presigning complete within 1 s locally; `Empty Trash` stays within its 10 s / 500-attempt per-call budget (E20).

## States to capture

- Empty My Drive / empty Space, storage-unconfigured banner, active single & multipart upload queue, storage-full refusal with "Open Trash" CTA, FileView previews (image/video/audio/pdf/text/download-only), Version History panel (desktop split + phone sheet), Share dialog (one-time created link + trashed lock + revoked notice), Trash table with 30-day purge date, and blocked Space delete dialog.

## Traps

- There are no nested folders in Drive; Spaces and My Drive are flat containers.
- One-time share link tokens are cleared from client mutation cache immediately after creation and stripped from the URL bar on `/share/:token` open via `history.replaceState`.
- Opening a file via a share link always hides Version History and version upload, even for `editor` links.
- Known bugs from code audit: plain `POST /v1/blobs` bypasses workspace quota and leaves unattached ready blobs unreclaimed; an owner evicted from a Private Space currently retains `can_share` (`Editor` ceiling) and keeps prior editor share links live; `update_space`/`move_asset`/`grants` omit in-tx active-membership recheck; `delete_grant` leaks grant existence (`403` vs `404`) to non-sharers.
